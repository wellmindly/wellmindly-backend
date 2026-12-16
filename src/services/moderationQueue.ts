import prisma from '../lib/prisma';
import { TalkStatus } from '../generated/prisma/enums';
import { crisisFlaggedIds } from './talkModeration';

/**
 * The admin moderation queue: every TalkMindly post that still needs an admin decision.
 *  - FLAGGED (crisis match, AI flag, reported reply) and PENDING (held because the AI review
 *    did not run) notes and replies;
 *  - notes still up after a user report (isReported, APPROVED): one non-safety report only hides
 *    a note for its reporter, so admins must see it before a second report;
 *  - REJECTED posts no admin has rejected yet. Automatic rejections stay listed so an admin can
 *    restore a false positive; an admin's REJECT (in the moderation log) takes the post off.
 * GET /admin/talk/flagged (the list) and GET /admin/talk/metrics (the counter) both use this.
 */

/** Most posts of each kind the list returns. Crisis posts are always returned, beyond the cap. */
export const MODERATION_QUEUE_CAP = 500;

/**
 * REJECTED posts with no admin REJECT in the moderation log, found in the database (anti-join),
 * so the result grows only with rejections nobody has reviewed, not with every rejection ever made.
 */
async function unreviewedRejectedIds(): Promise<{ notes: string[]; replies: string[] }> {
  const [notes, replies] = await Promise.all([
    prisma.$queryRaw<{ id: string }[]>`
      SELECT n."id" FROM "TalkNote" n
      WHERE n."status" = 'REJECTED'
        AND NOT EXISTS (SELECT 1 FROM "AdminModerationLog" l WHERE l."itemId" = n."id" AND l."action" = 'REJECT')`,
    prisma.$queryRaw<{ id: string }[]>`
      SELECT r."id" FROM "TalkReply" r
      WHERE r."status" = 'REJECTED'
        AND NOT EXISTS (SELECT 1 FROM "AdminModerationLog" l WHERE l."itemId" = r."id" AND l."action" = 'REJECT')`,
  ]);
  return { notes: notes.map((r) => r.id), replies: replies.map((r) => r.id) };
}

/** Prisma filters for the queue, for counting and for listing. */
export async function moderationQueueWhere() {
  const rejected = await unreviewedRejectedIds();
  const open = { status: { in: [TalkStatus.FLAGGED, TalkStatus.PENDING] } };
  return {
    notes: {
      OR: [
        open,
        { id: { in: rejected.notes } },
        { isReported: true, status: TalkStatus.APPROVED },
      ],
    },
    replies: { OR: [open, { id: { in: rejected.replies } }] },
  };
}

type Candidate = {
  id: string;
  content: string;
  status: TalkStatus;
  moderationReason: string | null;
  isReported?: boolean;
  createdAt: Date;
};

// Triage order: crisis, then flagged, then reported, then held, then automatic rejections;
// within a group the longest waiting first.
function rank(p: Candidate, crisis: Set<string>): number {
  if (crisis.has(p.id)) return 0;
  if (p.status === TalkStatus.FLAGGED) return 1;
  if (p.isReported && p.status === TalkStatus.APPROVED) return 2;
  if (p.status === TalkStatus.PENDING) return 3;
  return 4;
}

/** Ids to return, in triage order: every crisis post, then the rest up to the cap. */
function pick(candidates: Candidate[], crisis: Set<string>, cap: number): string[] {
  const sorted = [...candidates].sort(
    (a, b) => rank(a, crisis) - rank(b, crisis) || a.createdAt.getTime() - b.createdAt.getTime()
  );
  const crisisIds = sorted.filter((p) => crisis.has(p.id)).map((p) => p.id);
  const rest = sorted.filter((p) => !crisis.has(p.id)).slice(0, Math.max(0, cap - crisisIds.length)).map((p) => p.id);
  return [...crisisIds, ...rest];
}

const byOrder = <T extends { id: string }>(rows: T[], ids: string[]) => {
  const at = new Map(ids.map((id, i) => [id, i]));
  return [...rows].sort((a, b) => at.get(a.id)! - at.get(b.id)!);
};

/**
 * The queue as the console shows it: notes and replies in triage order with isCrisis, each list
 * capped (crisis posts never cut), and the true totals so the console can say "showing N of M".
 */
export async function loadModerationQueue(cap = MODERATION_QUEUE_CAP) {
  const where = await moderationQueueWhere();
  // Light columns only: what the crisis check and the ordering need.
  const candidateSelect = { id: true, content: true, status: true, moderationReason: true, createdAt: true } as const;
  const [noteCandidates, replyCandidates] = await Promise.all([
    prisma.talkNote.findMany({ where: where.notes, select: { ...candidateSelect, isReported: true } }),
    prisma.talkReply.findMany({ where: where.replies, select: candidateSelect }),
  ]);
  const [crisisNotes, crisisReplies] = await Promise.all([
    crisisFlaggedIds('TalkNote', noteCandidates),
    crisisFlaggedIds('TalkReply', replyCandidates),
  ]);
  const noteIds = pick(noteCandidates, crisisNotes, cap);
  const replyIds = pick(replyCandidates, crisisReplies, cap);

  const [notes, replies] = await Promise.all([
    noteIds.length ? prisma.talkNote.findMany({ where: { id: { in: noteIds } }, include: { room: true } }) : [],
    replyIds.length ? prisma.talkReply.findMany({ where: { id: { in: replyIds } }, include: { note: { include: { room: true } } } }) : [],
  ]);
  return {
    notes: byOrder(notes, noteIds).map((n) => ({ ...n, isCrisis: crisisNotes.has(n.id) })),
    replies: byOrder(replies, replyIds).map((r) => ({ ...r, isCrisis: crisisReplies.has(r.id) })),
    totals: { notes: noteCandidates.length, replies: replyCandidates.length },
  };
}
