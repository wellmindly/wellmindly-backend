import prisma from '../lib/prisma';
import { env } from '../config/env';
import { sendEmail } from '../utils/mailer';
import { retrySafetyEmail } from '../utils/emailRetry';
import { escapeHtml } from '../utils/escapeHtml';

export const COUNSELOR_RISK_FLAG_ACTION = 'COUNSELOR_RISK_FLAG';
export const RISK_FLAG_DEDUPE_MS = 60 * 60 * 1000;

const consoleUrl = () => env.ADMIN_PORTAL_URL.replace(/\/+$/, '');

export interface RiskFlagResult {
  alreadyFlagged: boolean;
  emailed: boolean;
  flagId?: string;
}

/**
 * Records that a counselor flagged one of their sessions for urgent follow-up
 * and emails CONTACT_NOTIFY_TO. The email carries only the session id, the
 * time and a console link: never the student's identity or the counselor's
 * note (admins open the console for those). `once` dedupes against any earlier
 * flag for the session; otherwise only flags in the last hour count.
 * A failed email never throws; the audit row is the source of truth.
 */
export async function flagSessionRisk(opts: {
  sessionId: string;
  counselorUserId: string;
  note?: string | null;
  once?: boolean;
  ipAddress?: string | null;
}): Promise<RiskFlagResult> {
  const where: Record<string, unknown> = {
    action: COUNSELOR_RISK_FLAG_ACTION,
    targetId: opts.sessionId,
  };
  if (!opts.once) where.createdAt = { gte: new Date(Date.now() - RISK_FLAG_DEDUPE_MS) };
  const existing = await prisma.auditLog.findFirst({ where, select: { id: true } });
  if (existing) return { alreadyFlagged: true, emailed: false, flagId: existing.id };

  const flaggedAt = new Date();
  const audit = await prisma.auditLog.create({
    data: {
      actorId: opts.counselorUserId,
      action: COUNSELOR_RISK_FLAG_ACTION,
      targetEntity: 'CounselorSession',
      targetId: opts.sessionId,
      ipAddress: opts.ipAddress || null,
      details: { note: opts.note || null },
    },
  });

  let emailed = false;
  const email = {
    to: env.CONTACT_NOTIFY_TO,
    subject: `[Counselor risk flag] session ${opts.sessionId}`,
    html: `
  <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b;">
    <h2 style="color: #b91c1c;">A counselor flagged a session for urgent follow-up</h2>
    <p><strong>Session id:</strong> ${escapeHtml(opts.sessionId)}</p>
    <p><strong>Time:</strong> ${escapeHtml(flaggedAt.toISOString())} (UTC)</p>
    <p>Open the admin console to review and act: <a href="${escapeHtml(consoleUrl())}">${escapeHtml(consoleUrl())}</a></p>
  </div>
`,
  };
  try {
    emailed = await sendEmail(email);
  } catch (err) {
    console.error('[counselorRiskFlag] email failed:', err instanceof Error ? err.message : 'unknown error');
  }
  if (!emailed) {
    console.warn(`[counselorRiskFlag] email for session ${opts.sessionId} was not delivered; retrying`);
    retrySafetyEmail(email, `Counselor risk flag ${opts.sessionId}`);
  }
  return { alreadyFlagged: false, emailed, flagId: audit.id };
}
