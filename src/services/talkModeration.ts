import prisma from '../lib/prisma';
import { detectCrisis } from '../lib/crisisDetection';
import { TalkStatus } from '../generated/prisma/enums';
import { TALK_AUTO_FLAG_ACTION, TALK_ESCALATE_ACTIONS } from './talkEscalation';

export const SAFETY_REASON_RE = /\b(crisis|self[\s_-]?harm|suicid\w*|safety|danger\w*|threat\w*)\b/i;
export const isSafetyReason = (reason: string | null | undefined): boolean =>
  !!reason && (SAFETY_REASON_RE.test(reason) || detectCrisis(reason).isCrisis);

/** Audit action for approving a crisis-flagged TalkMindly post; details carry the outreach note. */
export const TALK_CRISIS_APPROVE_ACTION = 'TALK_CRISIS_APPROVED';

export const OUTREACH_NOTE_MIN_CHARS = 10;
export const OUTREACH_NOTE_MAX_CHARS = 1000;
export const OUTREACH_NOTE_REQUIRED_ERROR =
  `This post was flagged for crisis language. Before approving it, add a short note of the outreach done (${OUTREACH_NOTE_MIN_CHARS}-${OUTREACH_NOTE_MAX_CHARS} characters).`;

export type TalkEntity = 'TalkNote' | 'TalkReply';

/** The admin's outreach note, trimmed, or null when missing, too short or too long. */
export function parseOutreachNote(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const note = raw.trim();
  if (note.length < OUTREACH_NOTE_MIN_CHARS || note.length > OUTREACH_NOTE_MAX_CHARS) return null;
  return note;
}

/**
 * Whether a TalkMindly post was flagged for crisis language, by any route: the
 * deterministic detector on its text, the automatic crisis-flag audit row, an
 * admin "crisis" escalation, a safety moderation reason, or a student report
 * with a safety reason. Recall wins: any one signal is enough.
 */
export async function isCrisisFlagged(entity: TalkEntity, id: string): Promise<boolean> {
  const post = entity === 'TalkNote'
    ? await prisma.talkNote.findUnique({ where: { id }, select: { content: true, status: true, moderationReason: true } })
    : await prisma.talkReply.findUnique({ where: { id }, select: { content: true, status: true, moderationReason: true } });
  if (!post) return false;
  if (detectCrisis(post.content).isCrisis) return true;
  if (post.status === TalkStatus.FLAGGED && isSafetyReason(post.moderationReason)) return true;

  const audit = await prisma.auditLog.findFirst({
    where: { targetId: id, action: { in: [TALK_AUTO_FLAG_ACTION, TALK_ESCALATE_ACTIONS.crisis] } },
    select: { id: true },
  });
  if (audit) return true;

  const reports = await prisma.talkReport.findMany({
    where: entity === 'TalkNote' ? { noteId: id } : { replyId: id },
    select: { reason: true },
  });
  return reports.some((r) => isSafetyReason(r.reason));
}

/** Audit row for approving a crisis-flagged post; written in the same transaction as the status change. */
export function crisisApprovalAudit(opts: {
  actorId: string;
  entity: TalkEntity;
  id: string;
  outreachNote: string;
  ipAddress?: string | null;
  via: string;
}) {
  return prisma.auditLog.create({
    data: {
      actorId: opts.actorId,
      action: TALK_CRISIS_APPROVE_ACTION,
      targetEntity: opts.entity,
      targetId: opts.id,
      ipAddress: opts.ipAddress || null,
      details: { outreachNote: opts.outreachNote, via: opts.via },
    },
  });
}
