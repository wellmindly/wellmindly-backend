import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { authenticateJWT, authorizeRoles } from '../utils/jwt';
import { generateCheckinInsight, generateQuizFeedback, generateResultInsight, getGeminiClient, isCheckinTitle, parseStoredClassification, type QuizFeedback } from '../utils/ai';
import { buildInsightInput, insightKindForTitle, consumeInsightBudget, getOrGenerateInsight, hasCachedInsight } from '../services/resultInsight';
import { bandFor } from '../lib/wellbeing';
import { deriveResult, knownQuizForTitle, type KnownQuiz } from '../lib/quizScoring';
import { detectCrisis } from '../lib/crisisDetection';
import { z } from 'zod';

const router = Router();

/** Largest body POST /api/quizzes/submit reads (the real payloads are well under 4 KB). */
export const SUBMIT_BODY_LIMIT = '64kb';

const shortText = z.string().max(200);
// Shape and size only: what the answers mean is decided by lib/quizScoring.ts.
const SubmitBody = z
  .object({
    quizId: shortText.optional(),
    quizTitle: shortText.optional(),
    classification: shortText.optional(),
    answers: z
      .object({
        responses: z.array(z.union([z.number(), shortText, z.null()])).max(40).optional(),
        scores: z.record(shortText, z.number()).refine((r) => Object.keys(r).length <= 40).optional(),
        tone: z.number().optional(),
        label: shortText.optional(),
        summary: shortText.optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/** Every string anywhere in a value (bounded), keys included. */
function collectStrings(value: unknown, out: string[] = [], depth = 0): string[] {
  if (out.length > 500 || depth > 6) return out;
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out, depth + 1));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      collectStrings(v, out, depth + 1);
    }
  }
  return out;
}

/** Longest the submit path waits for the AI (the app gives up at 15 s). */
export const SUBMIT_AI_BUDGET_MS = 5000;
/** A repeat of the same submit within this window is the same submit. */
export const SUBMIT_DEDUPE_WINDOW_MS = 2 * 60 * 1000;

/** Resolves with the promise's value, or null if it takes longer than `ms` or fails. */
function withDeadline<T>(p: Promise<T | null>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  const safe = p.catch((err: any) => {
    console.error('Failed to generate AI feedback:', err?.name || 'error');
    return null;
  });
  return Promise.race([safe, timeout]).finally(() => clearTimeout(timer));
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/**
 * The same student's saved result for the same quiz, score, label and answers
 * in the last couple of minutes, if any. No schema change: compares the
 * stored answers.
 */
async function findRecentDuplicate(
  userId: string,
  quizId: string,
  overallScore: number,
  label: string,
  answers: unknown
) {
  const recent = await prisma.quizResult.findMany({
    where: { userId, quizId, completedAt: { gte: new Date(Date.now() - SUBMIT_DEDUPE_WINDOW_MS) } },
    orderBy: { completedAt: 'desc' },
    take: 10,
    include: { quiz: { select: { title: true, category: true } } },
  });
  const want = stableStringify(answers ?? null);
  return (
    recent.find((r) => {
      if (r.overallScore !== overallScore) return false;
      const p = parseStoredClassification(r.classification);
      return p.classification === label && stableStringify(p.answers ?? null) === want;
    }) ?? null
  );
}

/**
 * AI text for a fresh submit. Check-ins get one band-safe line (the app shows
 * fixed copy per band: frontend-student/src/lib/checkinCopy.ts). Other known
 * quizzes get feedback written from whitelisted dimension levels only
 * (buildInsightInput); unknown quizzes, heavier bands and anything that trips
 * the crisis detector get none. Nothing the client typed reaches a prompt.
 */
async function generateSubmitFeedback(a: {
  title: string;
  maxScore: number;
  overallScore: number;
  answers: unknown;
  /** The raw answers held text that reads as a crisis: no AI text. */
  rawCrisis?: boolean;
  deadlineAt: number;
}): Promise<QuizFeedback | null> {
  if (isCheckinTitle(a.title)) {
    // The app shows fixed copy for the band. The AI may add one line, but only
    // for a known check-in in a lighter band, from whitelisted dimensions, with
    // a label the server derives from the score (never the client's).
    const empty: QuizFeedback = { headline: '', narrative: '', tip: '', insights: [], bandSafe: true };
    if (!getGeminiClient() || a.rawCrisis) return empty;
    const kind = insightKindForTitle(a.title);
    if (kind !== 'wellbeing' && kind !== 'emotional') return empty;
    const gate = buildInsightInput({ title: a.title, maxScore: a.maxScore }, a.overallScore, a.answers);
    if (!gate.ok) return empty; // support-first band, crisis text, or unusable answers
    const band = bandFor(a.overallScore);
    const bandLabel = kind === 'wellbeing' ? band.label : 'Middle or better';
    const lowBand = kind === 'wellbeing' ? band.id !== 'steady' : true;
    const line = await generateCheckinInsight(gate.input, bandLabel, lowBand, a.deadlineAt);
    return { ...empty, insights: line ? [line] : [] };
  }
  if (!getGeminiClient() || a.rawCrisis) return null;
  const gate = buildInsightInput({ title: a.title, maxScore: a.maxScore }, a.overallScore, a.answers);
  if (!gate.ok) return null;
  return generateQuizFeedback(gate.input, a.deadlineAt);
}

/**
 * GET /api/quizzes/:id/questions
 *
 * Fetches all questions for a specific quiz ID.
 * Serves a clean JSON schema listing structural metadata fields, 
 * question strings, indexing numbers, and lookup parameters (options) 
 * for rendering on client views.
 */
router.get('/:id/questions', async (req: Request, res: Response) => {
  const id = req.params.id as string;

  try {
    // Verify the quiz exists
    const quiz = await prisma.quiz.findUnique({
      where: { id },
    });

    if (!quiz) {
      res.status(404).json({ error: 'Quiz not found' });
      return;
    }

    // Fetch the questions and joined options, ordered by index
    const questions = await prisma.question.findMany({
      where: { quizId: id },
      include: {
        options: {
          select: {
            id: true,
            label: true,
            points: true,
          },
          orderBy: { points: 'asc' }, // Order options logically by point value
        },
      },
      orderBy: {
        index: 'asc',
      },
    });

    // Format the response into a clean schema structure for client views
    const schema = {
      quizId: quiz.id,
      title: quiz.title,
      category: quiz.category,
      totalQuestions: questions.length,
      questions: questions.map((q) => ({
        id: q.id,
        index: q.index,
        type: q.type,
        text: q.text,
        options: q.options,
      })),
    };

    res.status(200).json(schema);
  } catch (error) {
    console.error('Error fetching questions:', error);
    res.status(500).json({ error: 'Failed to fetch quiz questions' });
  }
});

/**
 * POST /api/quizzes/submit
 *
 * Accepts only the quizzes the student app offers (src/lib/quizScoring.ts).
 * The score and the non-diagnostic band label are worked out here from the
 * student's answers; the title's score, label, category and max the client
 * sends are ignored. Stores a QuizResult and responds with it.
 */
router.post(
  '/submit',
  authenticateJWT,
  authorizeRoles('STUDENT', 'ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user?.sub;
      if (!userId) {
        res.status(401).json({ error: 'User ID missing from token' });
        return;
      }

      const parsedBody = SubmitBody.safeParse(req.body);
      if (!parsedBody.success) {
        res.status(400).json({ error: 'Invalid quiz submission' });
        return;
      }
      const body = parsedBody.data as Record<string, unknown>;

      // Only the quizzes the app offers. A title or id the server does not know
      // is refused: it no longer creates a Quiz row from what a client typed.
      let known: KnownQuiz | null = null;
      let quiz: { id: string; title: string; category: string; maxScore: number } | null = null;
      if (typeof body.quizId === 'string' && body.quizId) {
        const byId = await prisma.quiz.findUnique({ where: { id: body.quizId } });
        const k = knownQuizForTitle(byId?.title);
        if (byId && k) {
          known = k;
          quiz = byId;
        }
      }
      if (!quiz && typeof body.quizTitle === 'string') {
        known = knownQuizForTitle(body.quizTitle);
        if (known) {
          // The row the title names (an older title keeps its own row), else the canonical one.
          const candidates = Array.from(new Set([body.quizTitle.trim(), known.title]));
          for (const title of candidates) {
            quiz = await prisma.quiz.findFirst({ where: { title }, orderBy: { createdAt: 'asc' } });
            if (quiz) break;
          }
          if (!quiz) {
            // Created from the server's own table, never from the request.
            quiz = await prisma.quiz.create({
              data: {
                title: known.title,
                category: known.category,
                totalQuestions: known.totalQuestions,
                maxScore: known.maxScore,
                description: known.description,
              },
            });
          }
        }
      }
      if (!quiz || !known) {
        res.status(400).json({ error: 'Unknown quiz' });
        return;
      }
      const quizId = quiz.id;

      // Score, label and stored answers come from the student's answers alone.
      const derived = deriveResult(known, body);
      if (!derived.ok) {
        res.status(400).json({ error: derived.error });
        return;
      }
      const { overallScore, classification, answers: submittedAnswers } = derived;

      // Recall wins: free text anywhere in the raw answers that reads as a crisis
      // means no AI text for this result (the stored answers hold none of it).
      const rawCrisis = [...collectStrings(body.answers), ...(typeof body.classification === 'string' ? [body.classification] : [])].some(
        (t) => detectCrisis(t).isCrisis
      );

      // A retried identical submit (the app times out at 15 s and the student
      // taps again) returns the row that was already saved instead of a copy.
      const duplicate = await findRecentDuplicate(userId, quizId, overallScore, classification, submittedAnswers);
      if (duplicate) {
        const dup = parseStoredClassification(duplicate.classification);
        res.status(200).json({
          ...duplicate,
          classification: dup.classification,
          aiFeedback: dup.aiFeedback || null,
        });
        return;
      }

      // The AI is a nice-to-have: wait for it for a short budget only, then
      // save and answer with aiFeedback null (the app shows its fixed copy).
      const deadlineAt = Date.now() + SUBMIT_AI_BUDGET_MS;
      const aiFeedbackResult: QuizFeedback | null = await withDeadline(
        generateSubmitFeedback({
          title: known.title,
          maxScore: known.maxScore,
          overallScore,
          answers: submittedAnswers,
          rawCrisis,
          deadlineAt,
        }),
        SUBMIT_AI_BUDGET_MS
      );

      // Always serialize to JSON string to record detailed answers
      const storedClassification = JSON.stringify({
        classification,
        aiFeedback: aiFeedbackResult,
        answers: submittedAnswers,
      });

      // Store values to the QuizResult database table using Prisma
      const quizResult = await prisma.quizResult.create({
        data: {
          userId,
          quizId,
          overallScore,
          classification: storedClassification,
        },
        include: {
          quiz: {
            select: {
              title: true,
              category: true,
            },
          },
        },
      });

      const parsed = parseStoredClassification(quizResult.classification);
      res.status(201).json({
        ...quizResult,
        classification: parsed.classification,
        aiFeedback: parsed.aiFeedback || null,
      });
    } catch (error) {
      console.error('Error submitting quiz:', error);
      res.status(500).json({ error: 'Failed to process quiz submission' });
    }
  }
);

/**
 * POST /api/quizzes/:resultId/feedback
 *
 * Submits user rating and comments feedback for a completed quiz result.
 * Protected by JWT authentication.
 */
router.post(
  '/:resultId/feedback',
  authenticateJWT,
  authorizeRoles('STUDENT', 'ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const resultId = req.params.resultId;
      if (typeof resultId !== 'string') {
        res.status(400).json({ error: 'Invalid result ID' });
        return;
      }
      const { rating, comments } = req.body as { rating?: number; comments?: string };

      if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) {
        res.status(400).json({ error: 'Rating must be an integer between 1 and 5' });
        return;
      }

      // Verify the quiz result exists and belongs to the current user
      const userId = req.user?.sub;
      const result = await prisma.quizResult.findFirst({
        where: { id: resultId, userId },
      });

      if (!result) {
        res.status(404).json({ error: 'Quiz result not found or access denied' });
        return;
      }

      // Upsert feedback
      const feedback = await prisma.quizFeedback.upsert({
        where: { resultId },
        update: { rating, comments },
        create: { resultId, rating, comments },
      });

      res.status(201).json({ message: 'Feedback submitted successfully', feedback });
    } catch (error) {
      console.error('Error submitting quiz feedback:', error);
      res.status(500).json({ error: 'Failed to submit feedback' });
    }
  }
);


/**
 * POST /api/quizzes/:resultId/insight
 *
 * "Your summary": a short AI-written paragraph and two "worth noticing" lines
 * for a quiz result the student owns. Non-clinical; see
 * src/services/resultInsight.ts for which results qualify.
 *
 *  200 { available: true, summary, noticing: string[] }
 *  200 { available: false, reason: 'support' | 'unsupported' }  no AI text; for
 *      'support' (heavier check-in band, or a crisis phrase) the page shows its
 *      support block instead
 *  404 not found or not the student's own result
 *  429 more than 20 uncached generations in an hour (cached views are free)
 *  503 { unavailable: true }  AI off, slow or its reply was rejected; the page
 *      simply hides the section
 *
 * Nothing about the answers or the AI text is logged.
 */
router.post(
  '/:resultId/insight',
  authenticateJWT,
  authorizeRoles('STUDENT', 'ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const resultId = req.params.resultId;
      const userId = req.user?.sub;
      if (typeof resultId !== 'string' || !resultId || resultId.length > 64 || !userId) {
        res.status(400).json({ error: 'Invalid result ID' });
        return;
      }

      const result = await prisma.quizResult.findFirst({
        where: { id: resultId, userId },
        include: { quiz: { select: { title: true, maxScore: true } } },
      });
      if (!result) {
        res.status(404).json({ error: 'Quiz result not found or access denied' });
        return;
      }

      const stored = parseStoredClassification(result.classification);
      const gate = buildInsightInput(result.quiz, result.overallScore, stored.answers);
      if (!gate.ok) {
        res.status(200).json({ available: false, reason: gate.reason });
        return;
      }

      if (!getGeminiClient()) {
        res.status(503).json({ unavailable: true });
        return;
      }

      const key = `${userId}:${resultId}`;
      // Only a real model call counts against the hourly limit.
      if (!hasCachedInsight(key) && !consumeInsightBudget(userId)) {
        res.status(429).json({ error: 'Too many summary requests, please try again later' });
        return;
      }
      const insight = await getOrGenerateInsight(key, () => generateResultInsight(gate.input));
      if (!insight) {
        res.status(503).json({ unavailable: true });
        return;
      }
      res.status(200).json({ available: true, summary: insight.summary, noticing: insight.noticing });
    } catch {
      // No error object in the log: it can carry request content.
      console.error('Error generating result insight');
      res.status(503).json({ unavailable: true });
    }
  }
);

export default router;

