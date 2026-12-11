import prisma from '../lib/prisma';
import { TalkStatus } from '../generated/prisma/enums';
import { isCrisisFlagged } from './talkModeration';
import { pushToStudent } from './sessionPushes';

/** At most one TalkMindly reply push per student per hour (BACKLOG N-04). */
export const TALK_REPLY_INTERVAL_MS = 60 * 60 * 1000;

export const talkReplyDedupeKey = (recipientId: string, now: Date) =>
  `talk_reply:${recipientId}:${Math.floor(now.getTime() / TALK_REPLY_INTERVAL_MS)}`;

/**
 * Tells a note's author that someone replied: "New reply in TalkMindly" (fixed neutral text).
 * Called when a reply is published (created APPROVED, or approved by a moderator). Skipped when:
 *  - the reply or the note is not APPROVED (pending, flagged or rejected), or the note was deleted by
 *    its author;
 *  - the author replied to their own note;
 *  - the reply or the note is crisis-flagged by any signal (isCrisisFlagged): crisis follow-up stays
 *    in-app only, so such a thread never produces a push, even after approval;
 *  - the author is not a student, or has the talkReplies switch off (sendPush);
 *  - a talk_reply notification was already recorded for the author in the last hour (BATCHED).
 * Never throws; callers do not await it.
 */
export async function pushTalkReply(replyId: string, now: Date = new Date()): Promise<string | null> {
  try {
    const reply = await prisma.talkReply.findUnique({
      where: { id: replyId },
      select: { id: true, userId: true, status: true, note: { select: { id: true, userId: true, status: true, authorDeletedAt: true } } },
    });
    if (!reply || reply.status !== TalkStatus.APPROVED) return null;
    const note = reply.note;
    if (!note || note.status !== TalkStatus.APPROVED || note.authorDeletedAt) return null;
    if (note.userId === reply.userId) return null;
    if ((await isCrisisFlagged('TalkReply', reply.id)) || (await isCrisisFlagged('TalkNote', note.id))) return null;
    return await pushToStudent(note.userId, 'talk_reply', talkReplyDedupeKey(note.userId, now), now, TALK_REPLY_INTERVAL_MS);
  } catch (e: any) {
    console.error('push talk_reply failed:', e?.code || e?.name);
    return null;
  }
}
