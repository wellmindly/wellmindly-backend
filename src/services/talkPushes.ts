import prisma from '../lib/prisma';
import { hasBlocked } from './talkBlocks';
import { TalkStatus } from '../generated/prisma/enums';
import { isCrisisFlagged, TALK_CRISIS_APPROVE_ACTION } from './talkModeration';
import { TALK_AUTO_FLAG_ACTION, TALK_ESCALATE_ACTIONS } from './talkEscalation';
import { pushToStudent } from './sessionPushes';

/** At most one TalkMindly reply push per student per hour (BACKLOG N-04). */
export const TALK_REPLY_INTERVAL_MS = 60 * 60 * 1000;

export const talkReplyDedupeKey = (recipientId: string, now: Date) =>
  `talk_reply:${recipientId}:${Math.floor(now.getTime() / TALK_REPLY_INTERVAL_MS)}`;

const CRISIS_HISTORY_ACTIONS = [TALK_CRISIS_APPROVE_ACTION, TALK_AUTO_FLAG_ACTION, TALK_ESCALATE_ACTIONS.crisis];

/**
 * Approving a flagged post clears the signals isCrisisFlagged reads (moderationReason, isReported),
 * and the auto-flag audit row is best-effort. A crisis approval, auto-flag or crisis escalation
 * audit row on the note or any of its replies therefore also means "never push for this thread".
 * Recall wins: if the lookup fails, treat the thread as crisis.
 */
async function threadHasCrisisHistory(noteId: string, replyIds: string[]): Promise<boolean> {
  try {
    const row = await prisma.auditLog.findFirst({
      where: { action: { in: CRISIS_HISTORY_ACTIONS }, targetId: { in: [noteId, ...replyIds] } },
      select: { id: true },
    });
    return row !== null;
  } catch {
    return true;
  }
}

/**
 * Tells a note's author that someone replied: "New reply in TalkMindly" (fixed neutral text).
 * Called when a reply is published (created APPROVED, or approved by a moderator). Skipped when:
 *  - the reply or the note is not APPROVED (pending, flagged or rejected), or the note was deleted by
 *    its author;
 *  - the author replied to their own note;
 *  - the reply or the note is crisis-flagged by any signal (isCrisisFlagged), or the thread has any
 *    crisis audit history (threadHasCrisisHistory): crisis follow-up stays in-app only, so such a
 *    thread never produces a push, even after approval;
 *  - the author is not a student, or has the talkReplies switch off (sendPush);
 *  - a talk_reply notification was already recorded for the author in the last hour (BATCHED).
 * Never throws; callers do not await it.
 */
export async function pushTalkReply(replyId: string, now: Date = new Date()): Promise<string | null> {
  try {
    const reply = await prisma.talkReply.findUnique({
      where: { id: replyId },
      select: { id: true, userId: true, status: true, note: { select: { id: true, userId: true, status: true, authorDeletedAt: true, replies: { select: { id: true } } } } },
    });
    if (!reply || reply.status !== TalkStatus.APPROVED) return null;
    const note = reply.note;
    if (!note || note.status !== TalkStatus.APPROVED || note.authorDeletedAt) return null;
    if (note.userId === reply.userId) return null;
    // The note's author blocked the replier: no push (the reply is hidden for them too).
    if (await hasBlocked(note.userId, reply.userId)) return null;
    if ((await isCrisisFlagged('TalkReply', reply.id)) || (await isCrisisFlagged('TalkNote', note.id))) return null;
    if (await threadHasCrisisHistory(note.id, note.replies.map((r) => r.id))) return null;
    return await pushToStudent(note.userId, 'talk_reply', talkReplyDedupeKey(note.userId, now), now, TALK_REPLY_INTERVAL_MS);
  } catch (e: any) {
    console.error('push talk_reply failed:', e?.code || e?.name);
    return null;
  }
}
