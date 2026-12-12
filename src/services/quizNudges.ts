import prisma from '../lib/prisma';
import { Prisma } from '../generated/prisma/client';
import { detectCrisis } from '../lib/crisisDetection';
import { knownQuizForTitle, KNOWN_QUIZZES } from '../lib/quizScoring';
import { needsSupportFloor, WELLBEING_MAX_SCORE } from '../lib/wellbeing';
import { buildInsightInput } from './resultInsight';
import { crisisFlaggedIds } from './talkModeration';
import {
  TALK_AUTO_FLAG_ACTION,
  TALK_ESCALATE_ACTIONS,
  TALK_PROFILE_CRISIS_ACTION,
  TALK_UNSAVED_CRISIS_ACTION,
} from './talkEscalation';
import { inQuietHours, MAX_PUSHES_PER_DAY, pushesToday, pushTimeZone } from './pushSender';
import { pushToStudent } from './sessionPushes';

/**
 * Quiz reminder (BACKLOG N-04b, wave 2): one opt-in push 14 days after a student completes the
 * Wellbeing check-in (the app's two-week "stress check"; the only quiz framed around the last two
 * weeks). Group `quizNudges`, off by default (NotificationPreference), so only students who turned
 * it on are ever considered.
 *
 * Not sent when the student has taken the check-in again since, when the app treats that result
 * as support-first (demanding or heavy band, or the Mood support floor), when the student hit a
 * TalkMindly crisis path in the last 14 days, or when the account is deleted.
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
/** How far back a TalkMindly crisis signal blocks the reminder. */
export const QUIZ_NUDGE_CRISIS_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;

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
function parseStored(classification: string): { answers: unknown; all: unknown } {
  try {
    const parsed = JSON.parse(classification) as { answers?: unknown } | null;
    return { answers: parsed && typeof parsed === 'object' ? parsed.answers : undefined, all: parsed };
  } catch {
    return { answers: undefined, all: classification };
  }
}

/**
 * The app's support-first rule for a Wellbeing check-in result, reused so it stays in step:
 * buildInsightInput says 'support' for the demanding and heavy bands (and crisis text), and the
 * Mood support floor (one frequent answer outranks a low total) is added on top.
 */
export function isSupportFirstResult(overallScore: number, classification: string): boolean {
  const { answers, all } = parseStored(classification);
  const wellbeing = { title: KNOWN_QUIZZES.wellbeing.title, maxScore: WELLBEING_MAX_SCORE };
  // Checks crisis text in the stored answers, then the band, before it looks at anything else.
  const gate = buildInsightInput(wellbeing, overallScore, answers);
  if (!gate.ok && gate.reason === 'support') return true;
  const scores = answers && typeof answers === 'object' ? (answers as { scores?: unknown }).scores : undefined;
  if (scores && typeof scores === 'object' && needsSupportFloor(scores as Record<string, number>)) return true;
  // A weak extra, not the main exclusion: the stored result only holds the app's own labels and
  // numbers, never what the student typed elsewhere. hadRecentCrisisSignal is the real crisis check.
  return collectStrings(all).some((t) => detectCrisis(t).isCrisis);
}

/**
 * True when the student hit a TalkMindly crisis path recently (all keyed to the user): an unsaved
 * crisis post or crisis profile bio (audit rows with the student as actor), an auto-flag or crisis
 * escalation of one of their posts, or one of their posts the moderation code counts as
 * crisis-flagged. WriteMindly chat stores no crisis signal (crisis messages are not saved), so it
 * cannot be checked. Recall wins: a failed lookup counts as a hit.
 */
export async function hadRecentCrisisSignal(userId: string, now: Date): Promise<boolean> {
  try {
    const since = new Date(now.getTime() - QUIZ_NUDGE_CRISIS_LOOKBACK_MS);
    const direct = await prisma.auditLog.findFirst({
      where: { actorId: userId, action: { in: [TALK_UNSAVED_CRISIS_ACTION, TALK_PROFILE_CRISIS_ACTION] }, createdAt: { gte: since } },
      select: { id: true },
    });
    if (direct) return true;
    // Ids only, all time: an old post can be escalated recently.
    const [noteIds, replyIds] = await Promise.all([
      prisma.talkNote.findMany({ where: { userId }, select: { id: true } }),
      prisma.talkReply.findMany({ where: { userId }, select: { id: true } }),
    ]);
    const postIds = [...noteIds.map((x) => x.id), ...replyIds.map((x) => x.id)];
    if (postIds.length === 0) return false;
    const flaggedRow = await prisma.auditLog.findFirst({
      where: { targetId: { in: postIds }, action: { in: [TALK_AUTO_FLAG_ACTION, TALK_ESCALATE_ACTIONS.crisis] }, createdAt: { gte: since } },
      select: { id: true },
    });
    if (flaggedRow) return true;
    // Content only for the last 14 days.
    const [recentNotes, recentReplies] = await Promise.all([
      prisma.talkNote.findMany({
        where: { userId, createdAt: { gte: since } },
        select: { id: true, content: true, status: true, moderationReason: true, isReported: true },
      }),
      prisma.talkReply.findMany({
        where: { userId, createdAt: { gte: since } },
        select: { id: true, content: true, status: true, moderationReason: true },
      }),
    ]);
    if (recentNotes.length && (await crisisFlaggedIds('TalkNote', recentNotes)).size > 0) return true;
    if (recentReplies.length && (await crisisFlaggedIds('TalkReply', recentReplies)).size > 0) return true;
    return false;
  } catch {
    return true;
  }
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
    const from = new Date(due - QUIZ_NUDGE_CATCH_UP_MS);
    const to = new Date(due);
    // Page through every due, unclaimed result (keyset on completedAt, id). Claimed ones are left
    // out in SQL, and excluded or deferred ones never stall the pass: the cursor moves past them.
    let cursor: { at: Date; id: string } | null = null;
    for (;;) {
      const after: Prisma.Sql = cursor
        ? Prisma.sql`AND (qr."completedAt", qr."id") > (${cursor.at}, ${cursor.id})`
        : Prisma.empty;
      const page: { id: string; completedAt: Date }[] = await prisma.$queryRaw`
        SELECT qr."id", qr."completedAt"
        FROM "QuizResult" qr
        JOIN "User" u ON u."id" = qr."userId"
        JOIN "NotificationPreference" p ON p."userId" = qr."userId"
        WHERE qr."quizId" IN (${Prisma.join(quizIds)})
          AND qr."completedAt" > ${from} AND qr."completedAt" <= ${to}
          AND u."role" = 'STUDENT' AND u."deletedAt" IS NULL
          AND p."quizNudges" = true
          AND NOT EXISTS (
            SELECT 1 FROM "Notification" n
            WHERE n."userId" = qr."userId" AND n."dedupeKey" = 'quiz_nudge:' || qr."id"
          )
          ${after}
        ORDER BY qr."completedAt" ASC, qr."id" ASC
        LIMIT ${BATCH}`;
      if (page.length === 0) break;
      const rows = await prisma.quizResult.findMany({
        where: { id: { in: page.map((x) => x.id) } },
        select: {
          id: true,
          userId: true,
          completedAt: true,
          overallScore: true,
          classification: true,
          user: { select: { timezone: true, notificationPreference: true } },
        },
      });
      const byId = new Map(rows.map((x) => [x.id, x]));
      for (const { id } of page) {
        const r = byId.get(id);
        if (!r) continue; // deleted in between
        outcomes.push({ resultId: r.id, status: await consider(r, quizIds, now) });
      }
      if (page.length < BATCH) break;
      const last = page[page.length - 1];
      cursor = { at: last.completedAt, id: last.id };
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

    // Defer (leave unclaimed) during quiet hours or once the day's cap is used. These cheap checks
    // run first: a deferral never sends, and the exclusions below are evaluated again on the tick
    // that would actually send, so they still win then.
    const tz = pushTimeZone(pref.timezone, r.user.timezone);
    if (inQuietHours(now, tz, pref.quietHoursStart, pref.quietHoursEnd)) return 'DEFERRED_QUIET_HOURS';
    if ((await pushesToday(r.userId, tz, now)) >= MAX_PUSHES_PER_DAY) return 'DEFERRED_DAILY_CAP';

    if (isSupportFirstResult(r.overallScore, r.classification)) return 'EXCLUDED_SUPPORT';
    if (await hadRecentCrisisSignal(r.userId, now)) return 'EXCLUDED_CRISIS';

    return (await pushToStudent(r.userId, 'quiz_nudge', key, now)) ?? 'FAILED';
  } catch (e: any) {
    console.error('[QuizNudge Error]:', e?.code || e?.name);
    return 'FAILED';
  }
}
