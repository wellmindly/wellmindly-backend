import prisma from '../lib/prisma';
import { detectCrisis } from '../lib/crisisDetection';
import { knownQuizForTitle } from '../lib/quizScoring';
import { bandFor } from '../lib/wellbeing';
import { inQuietHours, MAX_PUSHES_PER_DAY, pushesToday, pushTimeZone } from './pushSender';
import { pushToStudent } from './sessionPushes';

/**
 * Quiz reminder (BACKLOG N-04b, wave 2): one opt-in push 14 days after a student completes the
 * Wellbeing check-in (the app's two-week "stress check"; the only quiz framed around the last two
 * weeks). Group `quizNudges`, off by default (NotificationPreference), so only students who turned
 * it on are ever considered.
 *
 * Not sent when the student has taken the check-in again since, when that result was in the
 * heaviest band or holds text the crisis detector matches, or when the account is deleted.
 *
 * Normal priority. Quiet hours and the daily cap defer it instead of using it up: while either
 * applies the result is left unclaimed and picked up on a later tick, up to CATCH_UP_MS after day 14.
 * Claim: the Notification row with dedupeKey `quiz_nudge:<resultId>` (unique per user, written under
 * sendPush's per-user lock), so several instances or overlapping ticks never send it twice.
 */
export const QUIZ_NUDGE_DELAY_MS = 14 * 24 * 60 * 60 * 1000;
/** How long after day 14 a deferred reminder can still go out. Covers quiet hours and a capped day. */
export const QUIZ_NUDGE_CATCH_UP_MS = 48 * 60 * 60 * 1000;

export const quizNudgeDedupeKey = (resultId: string) => `quiz_nudge:${resultId}`;

const BATCH = 200;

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

/** Stored classification is JSON ({ classification, aiFeedback, answers }) or, for old rows, plain text. */
function storedTextIsCrisis(classification: string): boolean {
  let parsed: unknown = classification;
  try {
    parsed = JSON.parse(classification);
  } catch {
    /* plain text */
  }
  return collectStrings(parsed).some((t) => detectCrisis(t).isCrisis);
}

/** Quiz rows that are the Wellbeing check-in (canonical title or an older alias). */
async function wellbeingQuizIds(): Promise<string[]> {
  const quizzes = await prisma.quiz.findMany({ select: { id: true, title: true } });
  return quizzes.filter((q) => knownQuizForTitle(q.title)?.kind === 'wellbeing').map((q) => q.id);
}

export type QuizNudgeOutcome = { resultId: string; status: string };

/** One scheduler pass. Never throws. Returns what happened to each candidate (for tests and logs). */
export async function runQuizNudges(now: Date = new Date()): Promise<QuizNudgeOutcome[]> {
  const outcomes: QuizNudgeOutcome[] = [];
  try {
    const quizIds = await wellbeingQuizIds();
    if (quizIds.length === 0) return outcomes;

    const due = now.getTime() - QUIZ_NUDGE_DELAY_MS;
    const candidates = await prisma.quizResult.findMany({
      where: {
        quizId: { in: quizIds },
        completedAt: { gt: new Date(due - QUIZ_NUDGE_CATCH_UP_MS), lte: new Date(due) },
        user: { role: 'STUDENT', deletedAt: null, notificationPreference: { is: { quizNudges: true } } },
      },
      select: {
        id: true,
        userId: true,
        completedAt: true,
        overallScore: true,
        classification: true,
        user: { select: { timezone: true, notificationPreference: true } },
      },
      orderBy: { completedAt: 'asc' },
      take: BATCH,
    });

    for (const r of candidates) {
      const status = await consider(r, quizIds, now);
      outcomes.push({ resultId: r.id, status });
    }
  } catch (e: any) {
    console.error('[QuizNudge Error]:', e?.code || e?.name);
  }
  return outcomes;
}

async function consider(
  r: {
    id: string;
    userId: string;
    completedAt: Date;
    overallScore: number;
    classification: string;
    user: { timezone: string; notificationPreference: { timezone: string | null; quietHoursStart: string; quietHoursEnd: string; quizNudges: boolean } | null };
  },
  quizIds: string[],
  now: Date
): Promise<string> {
  try {
    const pref = r.user.notificationPreference;
    if (!pref?.quizNudges) return 'OPTED_OUT';
    const key = quizNudgeDedupeKey(r.id);
    if (await prisma.notification.findUnique({ where: { userId_dedupeKey: { userId: r.userId, dedupeKey: key } }, select: { id: true } })) {
      return 'ALREADY_DONE';
    }
    const retaken = await prisma.quizResult.findFirst({
      where: { userId: r.userId, quizId: { in: quizIds }, completedAt: { gt: r.completedAt } },
      select: { id: true },
    });
    if (retaken) return 'RETAKEN';
    if (bandFor(r.overallScore).id === 'heavy' || storedTextIsCrisis(r.classification)) return 'EXCLUDED_SUPPORT';

    // Defer (leave unclaimed) during quiet hours or once the day's cap is used.
    const tz = pushTimeZone(pref.timezone, r.user.timezone);
    if (inQuietHours(now, tz, pref.quietHoursStart, pref.quietHoursEnd)) return 'DEFERRED_QUIET_HOURS';
    if ((await pushesToday(r.userId, tz, now)) >= MAX_PUSHES_PER_DAY) return 'DEFERRED_DAILY_CAP';

    return (await pushToStudent(r.userId, 'quiz_nudge', key, now)) ?? 'FAILED';
  } catch (e: any) {
    console.error('[QuizNudge Error]:', e?.code || e?.name);
    return 'FAILED';
  }
}
