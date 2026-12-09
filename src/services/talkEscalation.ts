import prisma from '../lib/prisma';
import { env } from '../config/env';
import { retrySafetyEmail } from '../utils/emailRetry';
import { sendEmail } from '../utils/mailer';
import { escapeHtml } from '../utils/escapeHtml';

export const TALK_ESCALATE_ACTIONS = {
  crisis: 'TALK_ESCALATE_CRISIS',
  counselor: 'TALK_ESCALATE_COUNSELOR',
} as const;
export const TALK_AUTO_FLAG_ACTION = 'TALK_CRISIS_AUTO_FLAGGED';

export type EscalationKind = keyof typeof TALK_ESCALATE_ACTIONS;

const consoleUrl = () => env.ADMIN_PORTAL_URL.replace(/\/+$/, '');

const wrap = (heading: string, rows: string[]) => `
  <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b;">
    <h2 style="color: #b91c1c;">${escapeHtml(heading)}</h2>
    ${rows.map((r) => `<p>${r}</p>`).join('\n    ')}
    <p>Open the admin console to read the post and act: <a href="${escapeHtml(consoleUrl())}">${escapeHtml(consoleUrl())}</a></p>
  </div>
`;

/**
 * Emails an admin escalation. The body carries the TalkMindly post id, the
 * kind and the admin's own note, never the post text or who wrote it: the
 * inbox is not where that should travel, and admins can open the console.
 */
export async function sendEscalationEmail(opts: {
  postId: string;
  kind: EscalationKind;
  note?: string | null;
}): Promise<boolean> {
  const label = opts.kind === 'crisis' ? 'Crisis' : 'Counselor';
  return sendEmail({
    to: env.CONTACT_NOTIFY_TO,
    subject: `[TalkMindly ${label} escalation] post ${opts.postId}`,
    html: wrap(`TalkMindly ${label.toLowerCase()} escalation`, [
      `<strong>Post id:</strong> ${escapeHtml(opts.postId)}`,
      `<strong>Kind:</strong> ${escapeHtml(opts.kind)}`,
      `<strong>Admin note:</strong> ${escapeHtml(opts.note || '(none)')}`,
    ]),
  });
}

/**
 * Called when the automated crisis detector flags a TalkMindly post. Emails
 * the team once per post (an existing audit row for the post means it was
 * already sent) so nobody has to be watching the console. Never throws and
 * never blocks the student's request; call it without awaiting.
 */
export async function notifyAutoCrisisFlag(opts: {
  entity: 'TalkNote' | 'TalkReply';
  postId: string;
  flaggedAt?: Date;
}): Promise<void> {
  try {
    const existing = await prisma.auditLog.findFirst({
      where: { action: TALK_AUTO_FLAG_ACTION, targetId: opts.postId },
      select: { id: true },
    });
    if (existing) return;

    const flaggedAt = opts.flaggedAt ?? new Date();
    await prisma.auditLog.create({
      data: {
        actorId: null,
        action: TALK_AUTO_FLAG_ACTION,
        targetEntity: opts.entity,
        targetId: opts.postId,
        details: { source: 'automated crisis detection' },
      },
    });

    const email = {
      to: env.CONTACT_NOTIFY_TO,
      subject: `[TalkMindly crisis flag] post ${opts.postId}`,
      html: wrap('TalkMindly post flagged', [
        `<strong>Post id:</strong> ${escapeHtml(opts.postId)}`,
        `<strong>Time:</strong> ${escapeHtml(flaggedAt.toISOString())} (UTC)`,
        'Flagged by automated crisis detection.',
      ]),
    };
    let sent = false;
    try {
      sent = await sendEmail(email);
    } catch {
      sent = false;
    }
    if (!sent) {
      // The audit row above stops any later attempt, so retry here instead of
      // letting one failed send be final.
      console.warn(`[talkEscalation] crisis flag email for post ${opts.postId} was not delivered; retrying`);
      retrySafetyEmail(email, `TalkMindly crisis flag ${opts.postId}`);
    }
  } catch (err) {
    console.error('[talkEscalation] auto crisis notification failed:', err instanceof Error ? err.message : 'unknown error');
  }
}

export const TALK_UNSAVED_CRISIS_ACTION = 'TALK_CRISIS_UNSAVED';
const UNSAVED_DEDUPE_MS = 60 * 60 * 1000;

/**
 * Called when a TalkMindly submission that the detector reads as a crisis could
 * not be saved (invalid body, no peer profile, missing room or note, database
 * error), so there is no post id to flag. Emails the team once per student per
 * hour; the email carries no text and no identity beyond the user id. Never
 * throws and never blocks the request; call it without awaiting.
 */
export async function notifyUnsavedCrisis(opts: { userId: string }): Promise<void> {
  try {
    // Fail open: the likely cause of an unsaved crisis is a database fault, so
    // a failing dedupe lookup or audit write must not stop the team email.
    // A duplicate email is better than none.
    const since = new Date(Date.now() - UNSAVED_DEDUPE_MS);
    try {
      const existing = await prisma.auditLog.findFirst({
        where: { action: TALK_UNSAVED_CRISIS_ACTION, actorId: opts.userId, createdAt: { gte: since } },
        select: { id: true },
      });
      if (existing) return;
    } catch (err) {
      console.error('[talkEscalation] unsaved crisis dedupe lookup failed:', err instanceof Error ? err.message : 'unknown error');
    }
    try {
      await prisma.auditLog.create({
        data: {
          actorId: opts.userId,
          action: TALK_UNSAVED_CRISIS_ACTION,
          targetEntity: 'User',
          targetId: opts.userId,
          details: { source: 'automated crisis detection', saved: false },
        },
      });
    } catch (err) {
      console.error('[talkEscalation] unsaved crisis audit write failed:', err instanceof Error ? err.message : 'unknown error');
    }

    const sent = await sendEmail({
      to: env.CONTACT_NOTIFY_TO,
      subject: `[TalkMindly crisis flag] unsaved submission by user ${opts.userId}`,
      html: wrap('TalkMindly crisis submission not saved', [
        `<strong>User id:</strong> ${escapeHtml(opts.userId)}`,
        `<strong>Time:</strong> ${escapeHtml(new Date().toISOString())} (UTC)`,
        'A submission flagged by automated crisis detection could not be saved (invalid or failed request). The student was shown the helplines. There is no post to read; check the user in the admin console.',
      ]),
    });
    if (!sent) console.warn(`[talkEscalation] unsaved crisis email for user ${opts.userId} was not delivered`);
  } catch (err) {
    console.error('[talkEscalation] unsaved crisis notification failed:', err instanceof Error ? err.message : 'unknown error');
  }
}

export const TALK_PROFILE_CRISIS_ACTION = 'TALK_CRISIS_PROFILE_BIO';

/**
 * Called when the detector reads a TalkMindly profile bio as a crisis. Emails
 * the team once per student per hour; the email carries no text and no identity
 * beyond the user id. Fails open like notifyUnsavedCrisis. Never throws.
 */
export async function notifyProfileCrisis(opts: { userId: string }): Promise<void> {
  try {
    try {
      const since = new Date(Date.now() - UNSAVED_DEDUPE_MS);
      const existing = await prisma.auditLog.findFirst({
        where: { action: TALK_PROFILE_CRISIS_ACTION, actorId: opts.userId, createdAt: { gte: since } },
        select: { id: true },
      });
      if (existing) return;
      await prisma.auditLog.create({
        data: {
          actorId: opts.userId,
          action: TALK_PROFILE_CRISIS_ACTION,
          targetEntity: 'User',
          targetId: opts.userId,
          details: { source: 'automated crisis detection', field: 'talkBio' },
        },
      });
    } catch (err) {
      console.error('[talkEscalation] profile crisis audit failed:', err instanceof Error ? err.message : 'unknown error');
    }
    const email = {
      to: env.CONTACT_NOTIFY_TO,
      subject: `[TalkMindly crisis flag] profile bio by user ${opts.userId}`,
      html: wrap('TalkMindly profile bio flagged', [
        `<strong>User id:</strong> ${escapeHtml(opts.userId)}`,
        `<strong>Time:</strong> ${escapeHtml(new Date().toISOString())} (UTC)`,
        'The profile bio was flagged by automated crisis detection. The student was shown the helplines. Check the user in the admin console.',
      ]),
    };
    let sent = false;
    try {
      sent = await sendEmail(email);
    } catch {
      sent = false;
    }
    if (!sent) {
      console.warn(`[talkEscalation] profile crisis email for user ${opts.userId} was not delivered; retrying`);
      retrySafetyEmail(email, `TalkMindly profile crisis ${opts.userId}`);
    }
  } catch (err) {
    console.error('[talkEscalation] profile crisis notification failed:', err instanceof Error ? err.message : 'unknown error');
  }
}
