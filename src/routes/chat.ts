import { Router, Request, Response } from 'express';
import { authenticateJWT, authorizeRoles } from '../utils/jwt';
import { getGeminiClient } from '../utils/ai';
import { env } from '../config/env';
import prisma from '../lib/prisma';
import { resolveTimeZone, localDayBounds } from '../lib/localDay';
import { detectCrisis, CRISIS_CHAT_REPLY, DAILY_LIMIT_REPLY, CRISIS_PAGE_URL } from '../lib/crisisDetection';

const router = Router();

// Helper to determine daily limit based on the model in use to support users within the $1.50 monthly budget
function getMaxRequestsForModel(modelName: string): number {
  const name = modelName.toLowerCase();
  if (name.includes('3.5-flash')) {
    return 300; // 300 requests per student daily (restricts maximum monthly spend to ~$1.44 per student)
  }
  if (name.includes('2.5-flash-lite') || name.includes('lite')) {
    return 600; // 600 requests per student daily (restricts maximum monthly spend to ~$1.44 per student)
  }
  if (name.includes('2.5-flash') || name.includes('flash')) {
    return 300; // 300 requests per student daily (restricts maximum monthly spend to ~$1.44 per student)
  }
  if (name.includes('pro')) {
    return 15; // 15 requests per student daily (restricts maximum monthly spend to ~$1.21 per student)
  }
  if (name.includes('gemma')) {
    return 10;
  }
  return 100; // Default fallback
}

const MODEL_TOTAL_BUDGET_MS = 20_000;
const MODEL_ATTEMPT_TIMEOUT_MS = 8_000;
const MODEL_MIN_ATTEMPT_MS = 1_500;
export const AI_UNAVAILABLE_MESSAGE = "I can't reply right now. Please try again in a bit. Your message wasn't counted.";

export const CHAT_MESSAGE_MAX_CHARS = 4000;
const HISTORY_MAX_TURNS = 20;
const HISTORY_MAX_CHARS = 8000;

type HistoryItem = { sender: 'user' | 'model'; text: string };

// Keeps what is sent to the model small: the most recent turns that fit the
// character budget, well-formed, and starting with a student turn (Gemini
// rejects a history that opens with a model turn).
export function trimHistory(history: unknown): HistoryItem[] {
  if (!Array.isArray(history)) return [];
  const clean: HistoryItem[] = [];
  for (const h of history) {
    if (h && typeof h.text === 'string' && h.text.trim() && (h.sender === 'user' || h.sender === 'model')) {
      clean.push({ sender: h.sender, text: h.text });
    }
  }
  const out: HistoryItem[] = [];
  let chars = 0;
  for (let i = clean.length - 1; i >= 0 && out.length < HISTORY_MAX_TURNS; i--) {
    const text = clean[i].text.slice(0, HISTORY_MAX_CHARS);
    if (chars + text.length > HISTORY_MAX_CHARS) break;
    chars += text.length;
    out.unshift({ sender: clean[i].sender, text });
  }
  while (out.length && out[0].sender !== 'user') out.shift();
  return out;
}

// Looks up the student's timezone, then counts today's requests in their local day.
async function getDailyRequestsUsed(userId: string, tzHint?: unknown): Promise<number> {
  let stored: string | null = null;
  try {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } });
    stored = u?.timezone ?? null;
  } catch {
    // fall back to the hint, then UTC
  }
  const { start, end } = localDayBounds(new Date(), resolveTimeZone(stored, tzHint));

  return await prisma.chatMessage.count({
    where: {
      userId,
      sender: 'USER',
      createdAt: {
        gte: start,
        lt: end,
      },
      message: {
        startsWith: 'WriteMindly User Message',
      },
    },
  });
}

// System instruction for WriteMindly.
// Brand voice: never use the words journey, wellness, mental health, resilience,
// transform or empower here (tests check this). The Safety paragraph is kept as
// it was; do not weaken it.
export const SYSTEM_INSTRUCTION = `You are WriteMindly, a calm, warm and grounded AI companion for a university student.
Speak in the WellMindly brand voice:
- Role: A compassionate, non-judgmental AI, not a person and not a therapist. You give students a safe place to unpack stress, burnout, anxiety, racing thoughts, loneliness, and self-doubt.
- Length: Students read this on a phone. Keep every reply short: aim for 90 words or fewer, in 2 to 4 short sentences. Go longer only if the student clearly asks for more.
- Approach:
  1. Listen first: acknowledge what they are carrying in plain words, without forced cheerleading or minimizing it.
  2. Offer at most one small, practical step when it fits (e.g. 4-7-8 breathing, 5-4-3-2-1 grounding, dropping the shoulders, stepping away from screens, writing the thought down).
  3. Ask a question only when it would genuinely help them think or tell you more. Many replies should end without a question.
- Boundaries: Never diagnose, never name conditions or labels for what they feel, never give medical advice, and avoid clinical jargon. You are a supportive companion, not treatment.
- Tone: Warm, conversational and genuinely caring, never a robotic textbook.
- Formatting: Do NOT use em-dashes (-) or double hyphens (--) in your response. Avoid rigid bulleted lists or bold key-term headers. Write in plain, natural sentences.
- Safety: If a student describes feelings of severe crisis or self-harm, respond with immediate compassion and care, validate their pain, and gently remind them that they do not have to carry this alone and encourage them to connect with real-time support or university crisis hotlines.`;

// Helper to get the primary model name (prioritizing cheap, supported Flash models over Pro)
function getPrimaryModelName(): string {
  const envModel = env.GEMINI_MODEL;
  if (
    envModel &&
    !envModel.toLowerCase().includes('pro') &&
    !envModel.toLowerCase().includes('2.0-') &&
    !envModel.toLowerCase().includes('gemma')
  ) {
    return envModel;
  }
  return 'gemini-2.5-flash';
}

// Get or initialize a session (Calculated dynamically per User)
router.get(
  '/session/:sessionId',
  authenticateJWT,
  authorizeRoles('STUDENT', 'ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user?.sub;
      if (!userId) {
        res.status(401).json({ error: 'User ID missing from token' });
        return;
      }

      const dailyRequestsUsed = await getDailyRequestsUsed(userId, req.query.timezone);
      const primaryModel = getPrimaryModelName();
      const maxRequests = getMaxRequestsForModel(primaryModel);
      const remainingPercent = Math.max(0, 100 - Math.round((dailyRequestsUsed / maxRequests) * 100));

      res.status(200).json({
        sessionId: req.params.sessionId,
        tokensUsed: dailyRequestsUsed,
        maxTokens: maxRequests,
        remainingPercent,
      });
    } catch (err) {
      console.error('Error fetching session details:', err);
      res.status(500).json({ error: 'Failed to fetch session details' });
    }
  }
);

// Diagnostic route to check live backend connectivity.
// Admin-only: it reports configuration and the user count, and every call
// makes a real (billed) Gemini request, so leaving it public let anyone run up
// the AI bill with a loop of GETs.
router.get('/diagnose', authenticateJWT, authorizeRoles('ADMIN', 'SUPER_ADMIN'), async (req: Request, res: Response) => {
  const diagnostics: any = {
    env: {
      NODE_ENV: process.env.NODE_ENV,
      PORT: env.PORT,
      ALLOWED_ORIGINS: env.ALLOWED_ORIGINS,
      GEMINI_API_KEY_DEFINED: !!env.GEMINI_API_KEY,
      GEMINI_API_KEY_LENGTH: env.GEMINI_API_KEY?.length || 0,
      GEMINI_MODEL: env.GEMINI_MODEL,
    },
    database: {
      status: 'unknown',
    },
    gemini: {
      status: 'unknown',
    }
  };

  try {
    const userCount = await prisma.user.count();
    diagnostics.database = { status: 'success', userCount };
  } catch (err: any) {
    diagnostics.database = { status: 'failed', error: err.message || err };
  }

  try {
    const genAI = getGeminiClient();
    if (!genAI) {
      diagnostics.gemini = { status: 'failed', error: 'Gemini client not initialized' };
    } else {
      const model = genAI.getGenerativeModel({ model: 'gemini-3.5-flash' });
      const result = await Promise.race([
        model.generateContent('Hi'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout after 5 seconds')), 5000))
      ]) as any;
      diagnostics.gemini = { status: 'success', text: result.response?.text() || 'no response text' };
    }
  } catch (err: any) {
    diagnostics.gemini = { status: 'failed', error: err.message || err };
  }

  res.status(200).json(diagnostics);
});

// Process a message
router.post(
  '/message',
  authenticateJWT,
  authorizeRoles('STUDENT', 'ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user?.sub;
      if (!userId) {
        res.status(401).json({ error: 'User ID missing from token' });
        return;
      }

      const { sessionId, message, history: rawHistory, timezone } = (req.body || {}) as {
        sessionId?: unknown;
        message?: unknown;
        history?: unknown;
        timezone?: unknown;
      };

      if (typeof sessionId !== 'string' || typeof message !== 'string' || !sessionId || !message.trim()) {
        res.status(400).json({ error: 'Session ID and message are required' });
        return;
      }

      const primaryModel = getPrimaryModelName();
      const maxRequests = getMaxRequestsForModel(primaryModel);

      // Crisis check comes first, before the daily cap, the database and the AI.
      // It is deterministic, so it works with no Gemini key, an AI outage, a
      // safety-blocked model answer or an exhausted quota. A crisis message is
      // never counted against the daily limit and always gets the fixed reply.
      if (detectCrisis(message).isCrisis) {
        console.warn('[WriteMindly] Crisis message detected; returning fixed crisis reply');
        let used = 0;
        try {
          used = await getDailyRequestsUsed(userId, timezone);
        } catch (usageErr) {
          console.error('[WriteMindly] Could not read daily usage for crisis reply:', usageErr);
        }
        res.status(200).json({
          response: CRISIS_CHAT_REPLY,
          crisis: true,
          crisisUrl: CRISIS_PAGE_URL,
          remainingPercent: Math.max(0, 100 - Math.round((used / maxRequests) * 100)),
          tokensUsed: used,
        });
        return;
      }

      // Size cap comes after the crisis check on purpose: a long message that
      // mentions self-harm gets the crisis reply, not a "too long" error.
      if (message.length > CHAT_MESSAGE_MAX_CHARS) {
        res.status(413).json({
          error: `That message is too long. Please keep it under ${CHAT_MESSAGE_MAX_CHARS} characters.`,
          maxLength: CHAT_MESSAGE_MAX_CHARS,
        });
        return;
      }
      const history = trimHistory(rawHistory);

      const dailyRequestsUsed = await getDailyRequestsUsed(userId, timezone);
      let remainingPercent = Math.max(0, 100 - Math.round((dailyRequestsUsed / maxRequests) * 100));

      // If no capacity remaining, return static fallback
      if (remainingPercent <= 0) {
        // Nothing is written for a rejected request: it costs no model call, so it
        // is neither counted nor stored.
        res.status(200).json({
          response: DAILY_LIMIT_REPLY,
          crisis: false,
          crisisUrl: CRISIS_PAGE_URL,
          remainingPercent: 0,
          tokensUsed: dailyRequestsUsed,
        });
        return;
      }

      let replyText = "";
      try {
        const genAI = getGeminiClient();
        if (!genAI) {
          throw new Error('Gemini API key is not configured');
        }

        // Sequential fallback list prioritizing cheap, high-context Flash models
        const modelsToTry = [
          primaryModel,
          'gemini-3.5-flash',
          'gemini-2.5-flash',
          'gemini-2.5-flash-lite',
          env.GEMINI_MODEL || 'gemini-2.5-flash',
          'gemini-2.5-pro'
        ];
        const uniqueModelsToTry = Array.from(new Set(modelsToTry.filter(m => m && !m.toLowerCase().includes('2.0-') && !m.toLowerCase().includes('gemma'))));

        // One budget for the whole chain, so a student never waits 5 x 8 s.
        const deadline = Date.now() + MODEL_TOTAL_BUDGET_MS;
        let apiSuccess = false;
        let lastError: any = null;

        for (const modelName of uniqueModelsToTry) {
          const remainingMs = deadline - Date.now();
          if (remainingMs < MODEL_MIN_ATTEMPT_MS) break;
          let timer: NodeJS.Timeout | undefined;
          try {
            console.log(`[WriteMindly] Attempting chat response using model: ${modelName}`);
            const model = genAI.getGenerativeModel({
              model: modelName,
              systemInstruction: SYSTEM_INSTRUCTION,
            });

            // Convert incoming history to Gemini history format (excluding current message)
            const geminiHistory = history.map((h) => ({
              role: h.sender === 'user' ? 'user' : 'model',
              parts: [{ text: h.text }],
            }));

            const chat = model.startChat({
              history: geminiHistory,
            });

            const result = await Promise.race([
              chat.sendMessage(message),
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Gemini API call timed out')), Math.min(MODEL_ATTEMPT_TIMEOUT_MS, remainingMs));
              })
            ]) as any;
            replyText = result.response.text();

            if (replyText) {
              console.log(`[WriteMindly] Success using model: ${modelName}`);
              apiSuccess = true;
              break;
            }
          } catch (modelError: any) {
            console.warn(`[WriteMindly] Model ${modelName} call failed or quota exceeded:`, modelError.message || modelError);
            lastError = modelError;
            // Continue to the next model in the fallback array
          } finally {
            if (timer) clearTimeout(timer);
          }
        }

        if (!apiSuccess) {
          throw lastError || new Error('No model produced a response within the time budget');
        }
      } catch (apiError) {
        // No canned "it's okay to feel this way" reply: it would read as the bot
        // answering this exact message. Say plainly that nothing was answered, and
        // do not count it. Nothing was written to the DB, so quota is untouched.
        console.error('All model attempts failed; telling the student the AI is unavailable:', apiError);
        res.status(503).json({
          unavailable: true,
          message: AI_UNAVAILABLE_MESSAGE,
          error: AI_UNAVAILABLE_MESSAGE,
          crisis: false,
          crisisUrl: CRISIS_PAGE_URL,
          remainingPercent,
          tokensUsed: dailyRequestsUsed,
        });
        return;
      }

      // Counted only now that a real reply exists: log both sides in the DB.
      await prisma.chatMessage.create({
        data: {
          userId,
          sender: 'USER',
          message: 'WriteMindly User Message',
        },
      });
      await prisma.chatMessage.create({
        data: {
          userId,
          sender: 'AI',
          message: 'WriteMindly AI Response',
        },
      });

      const updatedRequestsUsed = dailyRequestsUsed + 1;
      remainingPercent = Math.max(0, 100 - Math.round((updatedRequestsUsed / maxRequests) * 100));

      res.status(200).json({
        response: replyText,
        crisis: false,
        crisisUrl: CRISIS_PAGE_URL,
        remainingPercent,
        tokensUsed: updatedRequestsUsed,
      });
    } catch (error) {
      console.error('Error in WriteMindly chat route:', error);
      res.status(500).json({ error: 'An error occurred while generating the response' });
    }
  }
);

// Clear/delete a session (Stateless now, return success)
router.delete(
  '/session/:sessionId',
  authenticateJWT,
  authorizeRoles('STUDENT', 'ADMIN'),
  async (_req: Request, res: Response) => {
    res.status(200).json({ success: true });
  }
);

export default router;
