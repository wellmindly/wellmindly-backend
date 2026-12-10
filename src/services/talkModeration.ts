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

export const AUTHOR_DELETED_APPROVE_ERROR =
  'The student deleted this note. It is kept for the team only and cannot be approved.';

export type TalkEntity = 'TalkNote' | 'TalkReply';

/** The admin's outreach note, trimmed, or null when missing, too short or too long. */
export function parseOutreachNote(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const note = raw.trim();
  if (note.length < OUTREACH_NOTE_MIN_CHARS || note.length > OUTREACH_NOTE_MAX_CHARS) return null;
  return note;
}

export interface CrisisCheckPost {
  id: string;
  content: string;
  status: TalkStatus | string;
  moderationReason: string | null;
  /** Notes only. */
  isReported?: boolean;
}

/**
 * Which of these TalkMindly posts were flagged for crisis language, by any
 * route: the deterministic detector on the text, status FLAGGED with a safety
 * moderation reason, an automatic crisis-flag or admin crisis-escalation audit
 * row, a student report with a safety reason, or a note marked reported with
 * no student report behind it (only automated crisis moderation does that, on
 * the note or on one of its replies, so it holds even when the AI's free-text
 * reason never says "crisis" and the audit row was not written). Recall wins: any one signal
 * is enough. Two queries however many posts (audit rows and reports, batched).
 */
export async function crisisFlaggedIds(entity: TalkEntity, posts: CrisisCheckPost[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const p of posts) {
    if (detectCrisis(p.content).isCrisis) out.add(p.id);
    else if (p.status === TalkStatus.FLAGGED && isSafetyReason(p.moderationReason)) out.add(p.id);
  }
  const rest = posts.map((p) => p.id).filter((id) => !out.has(id));
  if (rest.length === 0) return out;

  const [audits, reports] = await Promise.all([
    prisma.auditLog.findMany({
      where: { targetId: { in: rest }, action: { in: [TALK_AUTO_FLAG_ACTION, TALK_ESCALATE_ACTIONS.crisis] } },
      select: { targetId: true },
    }),
    prisma.talkReport.findMany({
      where: entity === 'TalkNote' ? { noteId: { in: rest } } : { replyId: { in: rest } },
      select: { noteId: true, replyId: true, reason: true },
    }),
  ]);
  for (const a of audits) if (a.targetId) out.add(a.targetId);
  const reported = new Set<string>();
  for (const r of reports) {
    const id = entity === 'TalkNote' ? r.noteId : r.replyId;
    if (!id) continue;
    reported.add(id);
    if (isSafetyReason(r.reason)) out.add(id);
  }
  if (entity === 'TalkNote') {
    for (const p of posts) if (p.isReported && !reported.has(p.id)) out.add(p.id);
  }
  return out;
}

/** Single-post form of crisisFlaggedIds. */
export async function isCrisisFlagged(entity: TalkEntity, id: string): Promise<boolean> {
  const post = entity === 'TalkNote'
    ? await prisma.talkNote.findUnique({ where: { id }, select: { id: true, content: true, status: true, moderationReason: true, isReported: true } })
    : await prisma.talkReply.findUnique({ where: { id }, select: { id: true, content: true, status: true, moderationReason: true } });
  if (!post) return false;
  return (await crisisFlaggedIds(entity, [post])).has(id);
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
