import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import prisma from '../lib/prisma';
import { emailEqualsExact } from '../lib/emailMatch';
import { authenticateJWT, authorizeRoles } from '../utils/jwt';
import { sendEmail } from '../utils/mailer';
import { queueEmail } from '../utils/emailQueue';
import { escapeHtml } from '../utils/escapeHtml';
import { allowMailToPerson, allowTeamNotice, plainForMail } from '../lib/mailBudget';
import { env } from '../config/env';
import {
  waitlistProtectionMiddleware,
  normalizeEmail,
  isValidEmailSyntax,
  getClientIp,
} from '../middleware/waitlistProtection';
import { logWaitlistEvent, waitlistMetrics, maskEmail, generateRequestId } from '../utils/waitlistLogger';
import { classifySubscriber } from '../utils/subscriberClassifier';
import { issueFormToken } from '../utils/formToken';
import { NEWSLETTER_AUDIENCES, audienceOf, audienceWhere, parseAudience } from '../services/newsletterAudience';
import { ensureContactRequestSchema } from '../services/contactSchema';
import { buildGeneralContactsWhere, buildGeneralContactsSqlWhere, isNewsletterSubmission } from '../services/contactFilters';
import { normalizeAvatarUrl } from './v1/counselors';
import {
  buildCounselorPipeline,
  closeInvitationFor,
  issueCounselorInvitation,
  REQUESTED_DOCS,
  removeFromPipeline,
  resolvePipelineRecord,
  sendDocsRequestEmail,
} from '../services/counselorPipeline';
import { expertiseFields } from '../lib/expertiseAreas';

const router = Router();

// Mail caused by the public forms uses fixed subject lines: nothing a visitor typed goes into a
// subject (it was a way to put attacker text in a branded mail to any address), and the details
// are in the body or the admin console.
const SUBJECT_VERIFY = 'Verify your subscription';
const SUBJECT_ACK_GENERAL = "We've received your message";
const SUBJECT_TEAM_GENERAL = '[Contact Request] New message';
const SUBJECT_ACK_UNIVERSITY = 'University partnership inquiry received';
const SUBJECT_TEAM_UNIVERSITY = '[University Partnership] New inquiry';
const SUBJECT_ACK_COUNSELOR = 'Counselor application received';
const SUBJECT_TEAM_COUNSELOR = '[Counselor Application] New application';

/** Mail to the person who filled the form, if the per-recipient and per-IP budgets allow it. */
function queueToPerson(req: Request, options: { to: string; subject: string; html: string }): boolean {
  if (!allowMailToPerson(getClientIp(req), options.to)) {
    console.warn('[contacts] mail to a submitter skipped: per-recipient or per-IP budget reached');
    return false;
  }
  queueEmail(options);
  return true;
}

/** Notification to the team inbox, if this IP is within its hourly budget. */
function queueToTeam(req: Request, options: { subject: string; html: string }): void {
  if (!allowTeamNotice(getClientIp(req))) {
    console.warn('[contacts] team notification skipped: per-IP budget reached (the request is saved)');
    return;
  }
  queueEmail({ to: env.CONTACT_NOTIFY_TO, ...options });
}

/** Sends a subscription verification mail within the same budgets. Returns false when throttled. */
async function sendVerificationMail(req: Request, options: { to: string; html: string }): Promise<boolean> {
  if (!allowMailToPerson(getClientIp(req), options.to)) return false;
  await sendEmail({ to: options.to, subject: SUBJECT_VERIFY, html: options.html });
  return true;
}

const generalContactSchema = z.object({
  name: z.string().min(1, 'Name is required').max(200, 'Name is too long').trim(),
  email: z
    .string()
    .min(1, 'Email is required')
    .transform((val) => normalizeEmail(val))
    .refine(isValidEmailSyntax, { message: 'Invalid email address' }),
  subject: z.string().max(300, 'Subject is too long').optional(),
  message: z.string().min(1, 'Message is required').max(5000, 'Message is too long (5000 characters max)'),
  captchaToken: z.string().optional(),
  hp_confirm: z.string().optional(),
  _t: z.union([z.string(), z.number()]).optional(),
  formToken: z.string().optional(),
});

// Optional phone: digits plus the usual separators, 7-15 digits in total
// (E.164 maximum). Empty string is treated as "not given".
const phoneSchema = z
  .string()
  .trim()
  .max(25, 'Phone number is too long')
  .refine((v) => v === '' || /^\+?[0-9 ()\-.]+$/.test(v), { message: 'Phone number may only contain digits, spaces, +, -, ( ) and .' })
  .refine((v) => {
    if (v === '') return true;
    const digits = v.replace(/\D/g, '').length;
    return digits >= 7 && digits <= 15;
  }, { message: 'Phone number must have between 7 and 15 digits' })
  .optional();

const universityContactSchema = z.object({
  name: z.string().min(1, 'Name is required').max(200, 'Name is too long'),
  email: z.string().email('Invalid email address').max(254),
  universityName: z.string().min(1, 'University name is required').max(300, 'University name is too long'),
  role: z.string().min(1, 'Role is required').max(200, 'Role is too long'),
  phone: phoneSchema,
  message: z.string().min(1, 'Message is required').max(5000, 'Message is too long (5000 characters max)'),
});

const counselorContactSchema = z.object({
  name: z.string().min(1, 'Name is required').max(200, 'Name is too long'),
  email: z.string().email('Invalid email address').max(254),
  phone: phoneSchema,
  credentials: z.string().min(1, 'Credentials are required').max(1000, 'Credentials are too long'),
  experience: z.string().min(1, 'Experience detail is required').max(5000, 'Experience is too long (5000 characters max)'),
  message: z.string().min(1, 'Message is required').max(5000, 'Message is too long (5000 characters max)'),
});

// --- Public Endpoints ---

/**
 * GET /api/contacts/form-token
 * Signed single-use token the newsletter form must send back (see utils/formToken.ts).
 */
router.get('/form-token', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ token: issueFormToken() });
});

router.post('/general', waitlistProtectionMiddleware, async (req: Request, res: Response) => {
  const requestId = (req as any).requestId || generateRequestId();
  const clientIp = getClientIp(req);

  try {
    await ensureContactRequestSchema();
    const data = generalContactSchema.parse(req.body);
    const normEmail = normalizeEmail(data.email);

    const isNewsletter = isNewsletterSubmission(data.name, data.subject);

    if (isNewsletter) {
      const campaign = (data.subject || 'Waitlist: Human Counselling for All Students').trim();
      const campaignKey = campaign.toLowerCase();
      const subscriptionKey = `${normEmail}::${campaignKey}`;

      logWaitlistEvent('SUBSCRIPTION_ATTEMPT', {
        requestId,
        ip: clientIp,
        email: normEmail,
        campaign,
      });

      // Check for existing subscription for this email & campaign
      const existing = await prisma.contactRequest.findFirst({
        where: { subscriptionKey },
      });

      if (existing) {
        logWaitlistEvent('DUPLICATE_PREVENTED', {
          requestId,
          ip: clientIp,
          email: normEmail,
          campaign,
          reason: `Existing record with status=${existing.status}`,
        });

        if (existing.status === 'VERIFIED') {
          // Idempotent generic safe response for confirmed subscriber
          res.status(200).json({
            success: true,
            message: 'Thank you for your interest! If you are not already confirmed, please check your email for a verification link.',
          });
          return;
        }

        // If PENDING and token generated > 2 minutes ago, resend confirmation email
        const tokenAgeMs = existing.verificationExpiresAt
          ? 24 * 60 * 60 * 1000 - (new Date(existing.verificationExpiresAt).getTime() - Date.now())
          : Infinity;

        if (tokenAgeMs > 2 * 60 * 1000) {
          const rawToken = crypto.randomBytes(32).toString('hex');
          const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
          const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

          await prisma.contactRequest.update({
            where: { id: existing.id },
            data: {
              verificationTokenHash: tokenHash,
              verificationExpiresAt: expiresAt,
            },
          });

          const verifyUrl = `${env.STUDENT_PORTAL_URL}/verify-subscription?token=${rawToken}`;
          try {
            const delivered = await sendVerificationMail(req, {
              to: normEmail,
              html: `
                <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 16px;">
                  <h2 style="color: #4f46e5; margin-top: 0;">Confirm Your Waitlist Subscription</h2>
                  <p>Hello,</p>
                  <p>We received a request to subscribe this email address to <strong>${escapeHtml(plainForMail(campaign))}</strong> on WellMindly.</p>
                  <p>Please click the button below to verify your email address and activate your notifications:</p>
                  <p style="margin: 28px 0;">
                    <a href="${verifyUrl}" style="background-color: #4f46e5; color: white; padding: 12px 28px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Confirm Subscription</a>
                  </p>
                  <p style="color: #64748b; font-size: 13px;">Or copy and paste this link in your browser:<br/><a href="${verifyUrl}" style="color: #4f46e5;">${verifyUrl}</a></p>
                  <p style="color: #94a3b8; font-size: 12px; margin-top: 24px;">This single-use confirmation link will expire in 24 hours. If you did not request this, you can safely ignore this email.</p>
                </div>
              `,
            });
            logWaitlistEvent(delivered ? 'VERIFICATION_EMAIL_SENT' : 'VERIFICATION_EMAIL_FAILED', { requestId, ip: clientIp, email: normEmail, campaign, ...(delivered ? {} : { reason: 'Throttled: per-recipient or per-IP mail budget' }) });
          } catch (mailErr: any) {
            logWaitlistEvent('VERIFICATION_EMAIL_FAILED', { requestId, ip: clientIp, email: normEmail, campaign, reason: mailErr.message });
          }
        } else {
          logWaitlistEvent('RESEND_VERIFICATION_IGNORED', { requestId, ip: clientIp, email: normEmail, campaign, reason: 'Throttled within 2m window' });
        }

        res.status(200).json({
          success: true,
          message: 'Thank you for your interest! If you are not already confirmed, please check your email for a verification link.',
        });
        return;
      }

      // New subscriber: create pending or verified record
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const isDoubleOptIn = env.ENABLE_DOUBLE_OPT_IN;

      let newRecord;
      try {
        newRecord = await prisma.contactRequest.create({
          data: {
            name: data.name,
            email: data.email.trim(),
            normalizedEmail: normEmail,
            subject: campaign,
            message: data.message,
            status: isDoubleOptIn ? 'PENDING' : 'VERIFIED',
            verifiedAt: isDoubleOptIn ? null : new Date(),
            subscriptionKey,
            verificationTokenHash: isDoubleOptIn ? tokenHash : null,
            verificationExpiresAt: isDoubleOptIn ? expiresAt : null,
          },
        });
        logWaitlistEvent('SUBSCRIPTION_CREATED', { requestId, ip: clientIp, email: normEmail, campaign, status: isDoubleOptIn ? 'PENDING' : 'VERIFIED' });
      } catch (err: any) {
        // Database unique constraint violation (P2002) - concurrent request handled gracefully
        if (err?.code === 'P2002') {
          logWaitlistEvent('DUPLICATE_PREVENTED', {
            requestId,
            ip: clientIp,
            email: normEmail,
            campaign,
            reason: 'Concurrent P2002 unique constraint caught',
          });
          res.status(200).json({
            success: true,
            message: 'Thank you for your interest! If you are not already confirmed, please check your email for a verification link.',
          });
          return;
        }
        throw err;
      }

      if (isDoubleOptIn) {
        const verifyUrl = `${env.STUDENT_PORTAL_URL}/verify-subscription?token=${rawToken}`;
        try {
          const delivered = await sendVerificationMail(req, {
            to: normEmail,
            html: `
              <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 16px;">
                <h2 style="color: #4f46e5; margin-top: 0;">Confirm Your Waitlist Subscription</h2>
                <p>Hello,</p>
                <p>Thank you for requesting updates for <strong>${escapeHtml(plainForMail(campaign))}</strong> on WellMindly.</p>
                <p>Please click the button below to verify your email address and activate your notifications:</p>
                <p style="margin: 28px 0;">
                  <a href="${verifyUrl}" style="background-color: #4f46e5; color: white; padding: 12px 28px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Confirm Subscription</a>
                </p>
                <p style="color: #64748b; font-size: 13px;">Or copy and paste this link in your browser:<br/><a href="${verifyUrl}" style="color: #4f46e5;">${verifyUrl}</a></p>
                <p style="color: #94a3b8; font-size: 12px; margin-top: 24px;">This single-use confirmation link will expire in 24 hours. If you did not request this, you can safely ignore this email.</p>
              </div>
            `,
          });
          logWaitlistEvent(delivered ? 'VERIFICATION_EMAIL_SENT' : 'VERIFICATION_EMAIL_FAILED', { requestId, ip: clientIp, email: normEmail, campaign, ...(delivered ? {} : { reason: 'Throttled: per-recipient or per-IP mail budget' }) });
        } catch (mailErr: any) {
          logWaitlistEvent('VERIFICATION_EMAIL_FAILED', { requestId, ip: clientIp, email: normEmail, campaign, reason: mailErr.message });
        }
      }

      res.status(201).json({
        success: true,
        message: isDoubleOptIn
          ? 'Thank you for joining our waitlist! Please check your email to confirm your subscription.'
          : 'Thank you for joining our waitlist!',
        status: isDoubleOptIn ? 'PENDING' : 'VERIFIED',
        data: {
          id: newRecord.id,
          email: newRecord.email,
          subject: newRecord.subject,
          status: newRecord.status,
        },
      });
      return;
    }

    // Standard Non-Newsletter Contact Inquiry
    const request = await prisma.contactRequest.create({
      data: {
        name: data.name,
        email: data.email.trim(),
        normalizedEmail: normEmail,
        subject: data.subject,
        message: data.message,
        status: 'VERIFIED',
        subscriptionKey: null,
      },
    });

    // (a) Submitter acknowledgement
    queueToPerson(req, {
      to: data.email,
      subject: SUBJECT_ACK_GENERAL,
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b;">
          <h2 style="color: #4f46e5;">Message Received</h2>
          <p>Hello <strong>${escapeHtml(data.name)}</strong>,</p>
          <p>Thank you for reaching out to WellMindly. We have received your message regarding <strong>${escapeHtml(data.subject || 'General Inquiry')}</strong> and a member of our team will review it.</p>
          <p style="color: #64748b; font-size: 14px; margin-top: 20px;">WellMindly Student Support Team</p>
        </div>
      `,
    });

    // (b) Internal notification
    queueToTeam(req, {
      subject: SUBJECT_TEAM_GENERAL,
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b;">
          <h2 style="color: #4f46e5;">New Contact Request</h2>
          <p><strong>From:</strong> ${escapeHtml(data.name)} (${escapeHtml(data.email)})</p>
          <p><strong>Subject:</strong> ${escapeHtml(data.subject || 'N/A')}</p>
          <div style="background-color: #f8fafc; padding: 16px; border-radius: 8px; border-left: 4px solid #4f46e5; margin: 16px 0;">
            <p style="white-space: pre-wrap; margin: 0;">${escapeHtml(data.message)}</p>
          </div>
        </div>
      `,
    });

    res.status(201).json({ success: true, message: 'Message received', data: request });
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ success: false, error: error.issues[0].message });
      return;
    }
    console.error('Error creating general contact:', error);
    res.status(500).json({ success: false, error: 'Failed to submit contact request' });
  }
});

/**
 * GET /api/contacts/verify & POST /api/contacts/verify
 * Confirm double opt-in email verification via single-use expiring token.
 */
async function handleVerifySubscription(req: Request, res: Response) {
  const token = (req.query.token as string) || (req.body?.token as string);
  const requestId = generateRequestId();
  const clientIp = getClientIp(req);

  if (!token || typeof token !== 'string' || token.trim().length === 0) {
    logWaitlistEvent('VERIFICATION_FAILED_INVALID', { requestId, ip: clientIp, reason: 'Empty token' });
    res.status(400).json({ success: false, error: 'Invalid verification token.' });
    return;
  }

  const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');

  try {
    const subscriber = await prisma.contactRequest.findFirst({
      where: { verificationTokenHash: tokenHash },
    });

    if (!subscriber) {
      logWaitlistEvent('VERIFICATION_FAILED_INVALID', { requestId, ip: clientIp, reason: 'Token hash not found' });
      res.status(400).json({ success: false, error: 'Invalid or expired verification token.' });
      return;
    }

    if (subscriber.verificationExpiresAt && new Date(subscriber.verificationExpiresAt) < new Date()) {
      logWaitlistEvent('VERIFICATION_FAILED_EXPIRED', {
        requestId,
        ip: clientIp,
        email: subscriber.normalizedEmail || undefined,
        reason: 'Token expired',
      });
      res.status(400).json({
        success: false,
        error: 'Verification token has expired. Please request a new verification link.',
      });
      return;
    }

    // Safe idempotent confirmation
    if (subscriber.status === 'VERIFIED') {
      logWaitlistEvent('VERIFICATION_ALREADY_CONFIRMED', {
        requestId,
        ip: clientIp,
        email: subscriber.normalizedEmail || undefined,
      });
      res.status(200).json({
        success: true,
        message: 'Your subscription is already confirmed!',
      });
      return;
    }

    // Invalidate token on single use and mark as VERIFIED
    await prisma.contactRequest.update({
      where: { id: subscriber.id },
      data: {
        status: 'VERIFIED',
        verifiedAt: new Date(),
        verificationTokenHash: null,
      },
    });

    logWaitlistEvent('VERIFICATION_SUCCESS', {
      requestId,
      ip: clientIp,
      email: subscriber.normalizedEmail || undefined,
      campaign: subscriber.subject || undefined,
    });

    // If request accepts HTML (direct email click in browser), redirect to frontend confirmation page
    if (req.method === 'GET' && req.accepts('html') && !req.accepts('json')) {
      res.redirect(`${env.STUDENT_PORTAL_URL}/verify-subscription?status=confirmed`);
      return;
    }

    res.status(200).json({
      success: true,
      message: 'Your subscription has been confirmed successfully! Thank you for subscribing.',
    });
  } catch (error) {
    console.error('Error verifying subscription token:', error);
    res.status(500).json({ success: false, error: 'Verification failed. Please try again.' });
  }
}

/**
 * GET /api/contacts/verify never changes anything: mail scanners and link
 * previews fetch links, and that used to confirm subscriptions nobody clicked.
 * A browser is sent on to the confirmation page (the same page the emailed
 * link opens), which confirms with POST /verify.
 */
router.get('/verify', (req: Request, res: Response) => {
  const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  if (token && /^[A-Za-z0-9_-]{16,200}$/.test(token) && req.accepts('html') && !req.accepts('json')) {
    res.redirect(`${env.STUDENT_PORTAL_URL}/verify-subscription?token=${encodeURIComponent(token)}`);
    return;
  }
  res.set('Allow', 'POST');
  res.status(405).json({ success: false, error: 'Open the confirmation link from your email to confirm your subscription.' });
});
router.post('/verify', handleVerifySubscription);

/**
 * POST /api/contacts/resend-verification
 * Resend verification link to a pending subscriber.
 */
router.post('/resend-verification', waitlistProtectionMiddleware, async (req: Request, res: Response) => {
  const requestId = (req as any).requestId || generateRequestId();
  const clientIp = getClientIp(req);
  const rawEmail = typeof req.body?.email === 'string' ? req.body.email : '';
  const normEmail = normalizeEmail(rawEmail);
  const campaign = (req.body?.subject || req.body?.campaign || 'Waitlist: Human Counselling for All Students').trim();
  const subscriptionKey = `${normEmail}::${campaign.toLowerCase()}`;

  // Always return safe, generic 200 response to avoid disclosing subscriber presence
  const genericResponse = {
    success: true,
    message: 'If a pending subscription exists for that email address, a confirmation email has been sent.',
  };

  if (!isValidEmailSyntax(normEmail)) {
    res.status(400).json({ success: false, error: 'Please provide a valid email address.' });
    return;
  }

  try {
    const subscriber = await prisma.contactRequest.findFirst({
      where: { subscriptionKey },
    });

    if (!subscriber || subscriber.status !== 'PENDING') {
      logWaitlistEvent('RESEND_VERIFICATION_IGNORED', {
        requestId,
        ip: clientIp,
        email: normEmail,
        campaign,
        reason: !subscriber ? 'No subscriber found' : 'Already confirmed',
      });
      res.status(200).json(genericResponse);
      return;
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await prisma.contactRequest.update({
      where: { id: subscriber.id },
      data: {
        verificationTokenHash: tokenHash,
        verificationExpiresAt: expiresAt,
      },
    });

    const verifyUrl = `${env.STUDENT_PORTAL_URL}/verify-subscription?token=${rawToken}`;
    const delivered = await sendVerificationMail(req, {
      to: normEmail,
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 16px;">
          <h2 style="color: #4f46e5; margin-top: 0;">Confirm Your Waitlist Subscription</h2>
          <p>Hello,</p>
          <p>We received a request to resend the verification link for <strong>${escapeHtml(plainForMail(campaign))}</strong> on WellMindly.</p>
          <p style="margin: 28px 0;">
            <a href="${verifyUrl}" style="background-color: #4f46e5; color: white; padding: 12px 28px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Confirm Subscription</a>
          </p>
          <p style="color: #64748b; font-size: 13px;">Or copy and paste this link in your browser:<br/><a href="${verifyUrl}" style="color: #4f46e5;">${verifyUrl}</a></p>
          <p style="color: #94a3b8; font-size: 12px; margin-top: 24px;">This link will expire in 24 hours.</p>
        </div>
      `,
    });

    logWaitlistEvent(delivered ? 'RESEND_VERIFICATION_SENT' : 'RESEND_VERIFICATION_IGNORED', { requestId, ip: clientIp, email: normEmail, campaign, ...(delivered ? {} : { reason: 'Throttled: per-recipient or per-IP mail budget' }) });
    res.status(200).json(genericResponse);
  } catch (error) {
    console.error('Error resending verification email:', error);
    res.status(200).json(genericResponse);
  }
});

/**
 * GET /api/contacts/waitlist/metrics
 * Operational telemetry for waitlist & newsletter subscriptions (ADMIN only)
 */
router.get(
  '/waitlist/metrics',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (_req: Request, res: Response) => {
    try {
      await ensureContactRequestSchema();
      const memorySnapshot = waitlistMetrics.getSnapshot();
      const [totalCount, verifiedCount, pendingCount] = await Promise.all([
        prisma.contactRequest.count({
          where: {
            OR: [
              { name: { in: ['Newsletter Subscriber', 'Newsletter Waitlist'] } },
              { subject: { contains: 'waitlist', mode: 'insensitive' } },
              { subject: { contains: 'newsletter', mode: 'insensitive' } },
            ],
          },
        }),
        prisma.contactRequest.count({
          where: {
            status: 'VERIFIED',
            OR: [
              { name: { in: ['Newsletter Subscriber', 'Newsletter Waitlist'] } },
              { subject: { contains: 'waitlist', mode: 'insensitive' } },
              { subject: { contains: 'newsletter', mode: 'insensitive' } },
            ],
          },
        }),
        prisma.contactRequest.count({
          where: {
            status: 'PENDING',
            OR: [
              { name: { in: ['Newsletter Subscriber', 'Newsletter Waitlist'] } },
              { subject: { contains: 'waitlist', mode: 'insensitive' } },
              { subject: { contains: 'newsletter', mode: 'insensitive' } },
            ],
          },
        }),
      ]);

      res.status(200).json({
        success: true,
        metrics: {
          ...memorySnapshot,
          databaseTotalWaitlist: totalCount,
          databaseConfirmedVerified: verifiedCount,
          databasePendingVerification: pendingCount,
        },
      });
    } catch (error) {
      console.error('Error fetching waitlist metrics:', error);
      res.status(500).json({ error: 'Failed to fetch waitlist metrics' });
    }
  }
);

router.post('/university', async (req: Request, res: Response) => {
  try {
    const data = universityContactSchema.parse(req.body);
    const request = await prisma.universityOnboarding.create({ data });

    // (a) Submitter acknowledgement
    queueToPerson(req, {
      to: data.email,
      subject: SUBJECT_ACK_UNIVERSITY,
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b;">
          <h2 style="color: #4f46e5;">University Onboarding Request Received</h2>
          <p>Hello <strong>${escapeHtml(data.name)}</strong>,</p>
          <p>Thank you for your interest in bringing WellMindly to <strong>${escapeHtml(data.universityName)}</strong>. Our partnerships team has received your request and will review your institution's details.</p>
          <p style="color: #64748b; font-size: 14px; margin-top: 20px;">WellMindly University Partnerships</p>
        </div>
      `,
    });

    // (b) Internal notification
    queueToTeam(req, {
      subject: SUBJECT_TEAM_UNIVERSITY,
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b;">
          <h2 style="color: #4f46e5;">New University Onboarding Request</h2>
          <p><strong>Contact:</strong> ${escapeHtml(data.name)} (${escapeHtml(data.email)})</p>
          <p><strong>University:</strong> ${escapeHtml(data.universityName)}</p>
          <p><strong>Role:</strong> ${escapeHtml(data.role)}</p>
          <p><strong>Phone:</strong> ${escapeHtml(data.phone || 'N/A')}</p>
          <div style="background-color: #f8fafc; padding: 16px; border-radius: 8px; border-left: 4px solid #4f46e5; margin: 16px 0;">
            <p style="white-space: pre-wrap; margin: 0;">${escapeHtml(data.message)}</p>
          </div>
        </div>
      `,
    });

    res.status(201).json({ success: true, message: 'University onboarding request received', data: request });
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: error.issues[0].message });
      return;
    }
    console.error('Error creating university contact:', error);
    res.status(500).json({ error: 'Failed to submit university onboarding request' });
  }
});

router.post('/counselor', async (req: Request, res: Response) => {
  try {
    const data = counselorContactSchema.parse(req.body);
    const request = await prisma.counselorOnboarding.create({ data });

    // (a) Submitter acknowledgement
    queueToPerson(req, {
      to: data.email,
      subject: SUBJECT_ACK_COUNSELOR,
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b;">
          <h2 style="color: #4f46e5;">Counselor Application Received</h2>
          <p>Hello <strong>${escapeHtml(data.name)}</strong>,</p>
          <p>Thank you for applying to join the WellMindly counselor network. We have received your application with credentials (<strong>${escapeHtml(data.credentials)}</strong>) and our counselor review team will assess your submission.</p>
          <p style="color: #64748b; font-size: 14px; margin-top: 20px;">WellMindly Counselor Operations</p>
        </div>
      `,
    });

    // (b) Internal notification
    queueToTeam(req, {
      subject: SUBJECT_TEAM_COUNSELOR,
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b;">
          <h2 style="color: #4f46e5;">New Counselor Application</h2>
          <p><strong>Applicant:</strong> ${escapeHtml(data.name)} (${escapeHtml(data.email)})</p>
          <p><strong>Phone:</strong> ${escapeHtml(data.phone || 'N/A')}</p>
          <p><strong>Credentials:</strong> ${escapeHtml(data.credentials)}</p>
          <div style="background-color: #f8fafc; padding: 16px; border-radius: 8px; border-left: 4px solid #4f46e5; margin: 16px 0;">
            <p><strong>Experience:</strong></p>
            <p style="white-space: pre-wrap; margin: 0 0 12px 0;">${escapeHtml(data.experience)}</p>
            <p><strong>Message / Statement:</strong></p>
            <p style="white-space: pre-wrap; margin: 0;">${escapeHtml(data.message)}</p>
          </div>
        </div>
      `,
    });

    res.status(201).json({ success: true, message: 'Counselor application submitted successfully', data: request });
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: error.issues[0].message });
      return;
    }
    console.error('Error creating counselor contact:', error);
    res.status(500).json({ error: 'Failed to submit counselor onboarding request' });
  }
});

// The /coaches path and response key stay for client compatibility; user-facing copy says counselor.
router.get('/coaches', async (_req: Request, res: Response) => {
  try {
    const counselors = await prisma.counselorProfile.findMany({
      where: { status: 'ACTIVE', deletedAt: null },
      include: {
        user: {
          select: { firstName: true, lastName: true, email: true },
        },
        receivedFeedback: {
          select: { rating: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    // A counselor deleted between the profile and user queries has user null:
    // skip it rather than answer the public page with a 500.
    const formatted = counselors.filter((c) => c.user != null).map((c) => {
      const name = `${c.user.firstName} ${c.user.lastName}`;
      const expertise = expertiseFields(c.specializations);
      const init = `${c.user.firstName?.[0] || ''}${c.user.lastName?.[0] || ''}`.toUpperCase() || 'WC';
      const ratings = c.receivedFeedback?.map((f) => f.rating) || [];
      const totalReviews = ratings.length;
      const averageRating = totalReviews > 0
        ? parseFloat((ratings.reduce((acc, r) => acc + r, 0) / totalReviews).toFixed(1))
        : null; // no reviews yet: no rating (never a made-up number)

      return {
        id: c.id,
        name,
        firstName: c.user.firstName,
        lastName: c.user.lastName,
        role: c.credentials ? `${c.credentials.split(',')[0]}` : 'Counselor',
        credentials: c.credentials,
        ...expertise,
        specs: expertise.specializations.slice(0, 3),
        bio: c.bio,
        avatarUrl: normalizeAvatarUrl(c.avatarUrl),
        init,
        rating: averageRating,
        totalReviews,
      };
    });

    res.status(200).json({ success: true, coaches: formatted });
  } catch (error) {
    console.error('Error fetching public counselors:', error);
    res.status(500).json({ error: 'Failed to fetch counselors' });
  }
});

// --- Admin Endpoints (Auth required + ADMIN role) ---

router.get(
  '/general',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 10;
      const type = (req.query.type as string || '').toLowerCase().trim();
      const skip = (page - 1) * limit;

      const statusFilter = (req.query.status as string || '').toUpperCase().trim();
      const audience = type === 'newsletter' ? parseAudience(req.query.audience) : null;
      const now = new Date();
      let whereClause = buildGeneralContactsWhere(type, statusFilter);
      if (audience) {
        whereClause = { AND: [whereClause, audienceWhere(audience, now)] };
      }

      await ensureContactRequestSchema();

      let contacts: any[] = [];
      let total = 0;

      try {
        [contacts, total] = await Promise.all([
          prisma.contactRequest.findMany({
            where: whereClause,
            orderBy: { createdAt: 'desc' },
            skip,
            take: limit,
          }),
          prisma.contactRequest.count({ where: whereClause }),
        ]);
      } catch (prismaQueryError: any) {
        console.error('Prisma findMany query failed in GET /contacts/general, using raw SQL query fallback:', prismaQueryError?.message);

        // The fallback cannot tell confirmed from unconfirmed rows. Failing is
        // safer than handing an "audience" export rows that never confirmed.
        if (audience) {
          res.status(503).json({ error: 'Subscriber status is unavailable right now. Try again shortly.' });
          return;
        }

        const sqlWhere = buildGeneralContactsSqlWhere(type);

        const rawRows = await prisma.$queryRawUnsafe<any[]>(`
          SELECT "id", "name", "email", "subject", "message", "createdAt"
          FROM "ContactRequest"
          ${sqlWhere}
          ORDER BY "createdAt" DESC
          LIMIT ${limit} OFFSET ${skip}
        `);
        const countRes = await prisma.$queryRawUnsafe<any[]>(`
          SELECT COUNT(*)::int as count FROM "ContactRequest" ${sqlWhere}
        `);

        contacts = rawRows.map((r) => ({
          ...r,
          status: 'VERIFIED',
        }));
        total = countRes[0]?.count || contacts.length;
      }

      if (type === 'newsletter') {
        contacts = contacts.map((c) => ({ ...c, audience: audienceOf(c, now) }));
      }

      res.status(200).json({ contacts, total, page, limit });
    } catch (error) {
      console.error('Error fetching general contacts:', error);
      res.status(500).json({ error: 'Failed to fetch general contacts' });
    }
  }
);

router.get(
  '/university',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 10;
      const skip = (page - 1) * limit;

      const [requests, total] = await Promise.all([
        prisma.universityOnboarding.findMany({
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
        prisma.universityOnboarding.count(),
      ]);

      res.status(200).json({ requests, total, page, limit });
    } catch (error) {
      console.error('Error fetching university contacts:', error);
      res.status(500).json({ error: 'Failed to fetch university requests' });
    }
  }
);

router.get(
  '/counselor',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const limit = Math.min(500, Math.max(1, parseInt(req.query.limit as string) || 10));

      // Applications + pending invitations of counselors who have NOT activated yet.
      // Activated counselors live only in the Counselor Directory (/v1/admin/counselors).
      const pipeline = await buildCounselorPipeline();
      const total = pipeline.length;
      const requests = pipeline.slice((page - 1) * limit, page * limit);

      res.status(200).json({ requests, total, page, limit });
    } catch (error) {
      console.error('Error fetching counselor contacts:', error);
      res.status(500).json({ error: 'Failed to fetch counselor applications' });
    }
  }
);

router.delete(
  '/general/:id',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const id = req.params.id as string;
      await prisma.contactRequest.delete({ where: { id } });
      res.status(200).json({ success: true, message: 'Contact request deleted' });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2025') {
        res.status(404).json({ error: 'Contact request not found' });
        return;
      }
      console.error('Error deleting contact request:', error);
      res.status(500).json({ error: 'Failed to delete contact request' });
    }
  }
);

router.post(
  '/general/batch-delete',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const { ids } = req.body as { ids?: string[] };
      if (!Array.isArray(ids) || ids.length === 0) {
        res.status(400).json({ error: 'Array of ids is required' });
        return;
      }
      const result = await prisma.contactRequest.deleteMany({
        where: { id: { in: ids } },
      });
      res.status(200).json({ success: true, count: result.count });
    } catch (error) {
      console.error('Error batch deleting contacts:', error);
      res.status(500).json({ error: 'Failed to batch delete contacts' });
    }
  }
);

const DEFAULT_CAMPAIGN = 'Waitlist: Human Counselling for All Students';

async function loadNewsletterRecords(): Promise<any[]> {
  try {
    return await prisma.contactRequest.findMany({
      where: buildGeneralContactsWhere('newsletter', ''),
      orderBy: { createdAt: 'asc' },
    });
  } catch {
    return prisma.$queryRawUnsafe<any[]>(`
      SELECT * FROM "ContactRequest"
      WHERE "name" IN ('Newsletter Subscriber', 'Newsletter Waitlist')
         OR "subject" ILIKE '%waitlist%'
         OR "subject" ILIKE '%newsletter%'
      ORDER BY "createdAt" ASC
    `);
  }
}

function toArchiveRow(r: any, norm: string, reasons: string, botScore: number) {
  return {
    originalId: r.id,
    name: r.name || 'Newsletter Subscriber',
    email: r.email,
    normalizedEmail: norm,
    subject: r.subject || DEFAULT_CAMPAIGN,
    message: r.message || '',
    classificationReasons: reasons,
    botScore,
    originalCreatedAt: r.createdAt ? new Date(r.createdAt) : new Date(),
  };
}

/** Copies rows into ArchivedFakeContactRequest, then removes them from ContactRequest. */
async function archiveContactRows(rows: ReturnType<typeof toArchiveRow>[]): Promise<void> {
  const chunkSize = 100;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    await prisma.archivedFakeContactRequest.createMany({ data: chunk });
    await prisma.contactRequest.deleteMany({ where: { id: { in: chunk.map((c) => c.originalId) } } });
  }
}

/**
 * Archives pattern-matched bot addresses and duplicate rows. Anyone who clicked
 * the confirmation link is kept whatever their address looks like, and no row's
 * status is changed: this used to mark every kept row VERIFIED, which erased the
 * difference between confirmed and never-confirmed signups.
 */
async function archiveBotAndDuplicateSignups() {
  await ensureContactRequestSchema();
  const records = await loadNewsletterRecords();
  const now = new Date();

  const counts = new Map<string, number>();
  for (const r of records) {
    const norm = (r.normalizedEmail || r.email || '').trim().toLowerCase();
    counts.set(norm, (counts.get(norm) || 0) + 1);
  }

  // Keep the confirmed row of a duplicate group if there is one, otherwise the earliest.
  const keeperByEmail = new Map<string, any>();
  for (const r of records) {
    const norm = (r.normalizedEmail || r.email || '').trim().toLowerCase();
    const current = keeperByEmail.get(norm);
    if (!current || (audienceOf(r, now) === 'confirmed' && audienceOf(current, now) !== 'confirmed')) {
      keeperByEmail.set(norm, r);
    }
  }

  const toArchive: ReturnType<typeof toArchiveRow>[] = [];
  const keyUpdates: Array<{ id: string; subscriptionKey: string }> = [];
  let botCount = 0;
  let duplicateCount = 0;

  for (const r of records) {
    const norm = (r.normalizedEmail || r.email || '').trim().toLowerCase();
    const keeper = keeperByEmail.get(norm);
    const confirmed = audienceOf(keeper, now) === 'confirmed';
    const classification = classifySubscriber(r.email, counts.get(norm) || 1);

    if (!confirmed && classification.isFake) {
      botCount++;
      toArchive.push(toArchiveRow(r, norm, classification.reasons.join('; '), classification.score));
    } else if (keeper.id !== r.id) {
      duplicateCount++;
      toArchive.push(toArchiveRow(r, norm, 'Duplicate submission consolidated', 0));
    } else if (!r.subscriptionKey) {
      const campaign = (r.subject || DEFAULT_CAMPAIGN).trim().toLowerCase();
      keyUpdates.push({ id: r.id, subscriptionKey: `${norm}::${campaign}` });
    }
  }

  await archiveContactRows(toArchive);
  for (const u of keyUpdates) {
    await prisma.contactRequest.update({ where: { id: u.id }, data: { subscriptionKey: u.subscriptionKey } });
  }

  try {
    await prisma.$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "ContactRequest_subscriptionKey_key" ON "ContactRequest"("subscriptionKey");
    `);
  } catch (idxErr) {
    console.warn('Could not create unique index on subscriptionKey:', idxErr);
  }

  const retained = records.length - toArchive.length;
  return { archivedCount: toArchive.length, botCount, duplicateCount, retainedRealCount: retained };
}

router.post(
  '/general/newsletter/archive-fake-bots',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (_req: Request, res: Response) => {
    try {
      const result = await archiveBotAndDuplicateSignups();
      res.status(200).json({
        success: true,
        ...result,
        message: `Archived ${result.botCount} bot-pattern signups and ${result.duplicateCount} duplicates. ${result.retainedRealCount} rows kept.`,
      });
    } catch (error) {
      console.error('Error archiving fake bot subscribers:', error);
      res.status(500).json({ error: 'Failed to archive fake bot subscribers' });
    }
  }
);

router.delete(
  '/general/newsletter/all',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (_req: Request, res: Response) => {
    try {
      const result = await archiveBotAndDuplicateSignups();
      res.status(200).json({
        success: true,
        count: result.archivedCount,
        ...result,
        message: `Archived ${result.botCount} bot-pattern signups and ${result.duplicateCount} duplicates. ${result.retainedRealCount} rows kept.`,
      });
    } catch (error) {
      console.error('Error purging newsletter subscribers:', error);
      res.status(500).json({ error: 'Failed to purge subscribers' });
    }
  }
);

/**
 * GET /api/contacts/general/newsletter/summary
 * Counts per audience (see services/newsletterAudience.ts) for the admin console.
 */
router.get(
  '/general/newsletter/summary',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (_req: Request, res: Response) => {
    try {
      await ensureContactRequestSchema();
      const now = new Date();
      const base = buildGeneralContactsWhere('newsletter', '');
      // One snapshot, so the audience counts always add up to the total even
      // while signups arrive (five separate counts could straddle a new row).
      const [total, ...audienceCounts] = await prisma.$transaction(
        [
          prisma.contactRequest.count({ where: base }),
          ...NEWSLETTER_AUDIENCES.map((a) =>
            prisma.contactRequest.count({ where: { AND: [base, audienceWhere(a, now)] } })
          ),
        ],
        { isolationLevel: 'RepeatableRead' }
      );
      const counts = Object.fromEntries(NEWSLETTER_AUDIENCES.map((a, i) => [a, audienceCounts[i]]));
      res.status(200).json({ total, counts });
    } catch (error) {
      console.error('Error summarising newsletter audience:', error);
      res.status(500).json({ error: 'Failed to summarise newsletter subscribers' });
    }
  }
);

/**
 * POST /api/contacts/general/newsletter/archive-unconfirmed  { scope: 'expired' | 'legacy' }
 * Moves never-confirmed signups to the archive table (not a hard delete).
 * 'expired': the confirmation link was sent and expired unclicked.
 * 'legacy':  marked VERIFIED but never clicked a link (consent unknown).
 */
router.post(
  '/general/newsletter/archive-unconfirmed',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    const scope = parseAudience(req.body?.scope);
    if (scope !== 'expired' && scope !== 'legacy') {
      res.status(400).json({ error: "scope must be 'expired' or 'legacy'" });
      return;
    }
    try {
      await ensureContactRequestSchema();
      const rows = await prisma.contactRequest.findMany({
        where: { AND: [buildGeneralContactsWhere('newsletter', ''), audienceWhere(scope)] },
      });
      const reason =
        scope === 'expired'
          ? 'Never confirmed: confirmation link expired unclicked'
          : 'Never confirmed: added before or without double opt-in';
      await archiveContactRows(
        rows.map((r: any) => {
          const norm = (r.normalizedEmail || r.email || '').trim().toLowerCase();
          return toArchiveRow(r, norm, reason, classifySubscriber(r.email).score);
        })
      );

      await prisma.auditLog
        .create({
          data: {
            action: 'NEWSLETTER_UNCONFIRMED_ARCHIVED',
            targetEntity: 'ContactRequest',
            targetId: scope,
            actorId: req.user?.sub || null,
            details: { scope, archivedCount: rows.length, timestamp: new Date().toISOString() },
          },
        })
        .catch(() => {});

      res.status(200).json({
        success: true,
        scope,
        archivedCount: rows.length,
        message: `Archived ${rows.length} never-confirmed signup${rows.length === 1 ? '' : 's'}.`,
      });
    } catch (error) {
      console.error('Error archiving unconfirmed subscribers:', error);
      res.status(500).json({ error: 'Failed to archive unconfirmed subscribers' });
    }
  }
);

router.delete(
  '/university/:id',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const id = req.params.id as string;
      await prisma.universityOnboarding.delete({ where: { id } });
      res.status(200).json({ success: true, message: 'University request deleted' });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2025') {
        res.status(404).json({ error: 'University request not found' });
        return;
      }
      console.error('Error deleting university request:', error);
      res.status(500).json({ error: 'Failed to delete university onboarding request' });
    }
  }
);

router.delete(
  '/counselor/:id',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const id = req.params.id as string;
      // The id may be an application or a direct invitation. Either way the person is
      // removed from the list completely: all their applications (duplicates included)
      // and any unused invitation. Deleting only the one row used to bring an older
      // duplicate (or the invitation) straight back, so "Delete" looked broken.
      const { email } = await resolvePipelineRecord(id);
      if (!email) {
        res.status(404).json({ error: 'This applicant was already removed. The list has been refreshed.' });
        return;
      }
      const removed = await removeFromPipeline(email);

      await prisma.auditLog.create({
        data: {
          action: 'COUNSELOR_APPLICATION_REMOVED',
          targetEntity: 'CounselorOnboarding',
          targetId: id,
          actorId: req.user?.sub || null,
          details: { targetEmail: email, ...removed, timestamp: new Date().toISOString() },
        },
      }).catch(() => {});

      res.status(200).json({
        success: true,
        removed,
        message: `${email} was removed from Counselor Applications${removed.invitations ? ' and their setup link no longer works' : ''}.`,
      });
    } catch (error) {
      console.error('Error deleting counselor request:', error);
      res.status(500).json({ error: 'Failed to delete counselor onboarding request' });
    }
  }
);

router.post(
  '/counselor/:id/request-docs',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const id = req.params.id as string;
      const { application, invitation } = await resolvePipelineRecord(id);

      if (!application && !invitation) {
        res.status(404).json({ error: 'This applicant was already removed. The list has been refreshed.' });
        return;
      }

      const to = application ? application.email : invitation!.email;
      const emailDelivered = await sendDocsRequestEmail({
        to,
        name: application ? application.name : `${invitation!.firstName} ${invitation!.lastName}`.trim(),
        credentials: application?.credentials,
      });

      // Record journey stage in audit log for tracking
      await prisma.auditLog.create({
        data: {
          action: 'COUNSELOR_DOCS_REQUESTED',
          targetEntity: application ? 'CounselorOnboarding' : 'CounselorInvitation',
          targetId: id,
          actorId: req.user?.sub || null,
          details: {
            requestedBy: req.user?.email || 'admin',
            requestedDocs: REQUESTED_DOCS,
            emailDelivered,
            timestamp: new Date().toISOString(),
          },
        },
      }).catch((err) => console.warn('Audit log write failed:', err?.message));

      res.status(200).json({
        success: true,
        emailDelivered,
        message: emailDelivered
          ? `Document & certificate request email sent to ${to}`
          : `Document request recorded, but the email to ${to} could not be sent. Contact them directly.`,
      });
    } catch (error) {
      console.error('Error requesting counselor documents:', error);
      res.status(500).json({ error: 'Failed to send document request email' });
    }
  }
);

router.post(
  '/counselor/:id/approve-onboard',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const id = req.params.id as string;
      const record = await resolvePipelineRecord(id);

      if (!record.application && !record.invitation) {
        res.status(404).json({ error: 'This applicant was already removed. The list has been refreshed.' });
        return;
      }

      // A direct invitation has no application form behind it: treat "approve" as
      // "send a fresh setup link", with the same account checks as a new invite.
      const application = record.application ?? {
        name: `${record.invitation!.firstName} ${record.invitation!.lastName}`.trim(),
        email: record.invitation!.email,
        credentials: '',
        experience: '',
        message: '',
        phone: null as string | null,
      };

      const nameParts = application.name.trim().split(/\s+/);
      const firstName = record.invitation?.firstName || nameParts[0] || application.name;
      const lastName = record.invitation?.lastName || nameParts.slice(1).join(' ') || 'Counselor';
      const cleanEmail = normalizeEmail(application.email);

      const user = await prisma.user.findFirst({ where: { email: emailEqualsExact(cleanEmail) } });

      if (!user) {
        const { invitation, setupUrl, emailDelivered } = await issueCounselorInvitation(req, {
          email: cleanEmail,
          firstName,
          lastName,
          template: record.application ? 'approved' : 'invite',
          credentials: application.credentials || undefined,
        });

        await prisma.auditLog.create({
          data: {
            action: 'COUNSELOR_INVITE_SENT',
            targetEntity: 'CounselorOnboarding',
            targetId: id,
            actorId: req.user?.sub || null,
            details: {
              approvedBy: req.user?.email || 'admin',
              targetEmail: cleanEmail,
              emailDelivered,
              // setupUrl deliberately not stored: it carries the invite token.
              timestamp: new Date().toISOString(),
            },
          },
        });

        // The approval and invitation are saved either way; emailDelivered
        // tells the admin whether they must pass the setup link on by hand.
        res.status(200).json({
          success: true,
          emailDelivered,
          message: emailDelivered
            ? `Counselor application approved! Onboarding invitation emailed to ${cleanEmail}`
            : `Counselor application approved, but the invitation email to ${cleanEmail} could not be sent. Share the setup link with them directly.`,
          setupUrl,
          invitation: { id: invitation.id, email: invitation.email, expiresAt: invitation.expiresAt },
        });
        return;
      }

      // The application form is public, so its email is unverified. Turning
      // whatever account owns that address into a counselor let anyone apply
      // with a student's (or an admin's) email and have it converted on
      // approval. Only an existing counselor account is reused here.
      if (user.role !== 'COUNSELOR') {
        res.status(409).json({
          error: `${cleanEmail} is already a ${user.role.toLowerCase()} login on WellMindly, so it cannot also be a counselor login. Ask them for a different email (a work address is best), or remove this row.`,
          code: 'EMAIL_IN_USE',
        });
        return;
      }

      const existingProfile = await prisma.counselorProfile.findUnique({ where: { userId: user.id } });
      if (!existingProfile) {
        await prisma.counselorProfile.create({
          data: {
            userId: user.id,
            credentials: application.credentials,
            // The application form has no specializations: the counselor adds their own.
            specializations: [],
            // Experience and message were written to the team, not to students: the
            // counselor writes their own public bio in the portal.
            bio: '',
            phone: application.phone,
            status: 'ACTIVE',
          },
        });
      }
      // The counselor already has an account: any open invite link is now stale.
      await closeInvitationFor(cleanEmail);

      await prisma.auditLog.create({
        data: {
          action: 'COUNSELOR_ACTIVATED',
          targetEntity: 'CounselorOnboarding',
          targetId: id,
          actorId: req.user?.sub || null,
          details: {
            approvedBy: req.user?.email || 'admin',
            targetEmail: cleanEmail,
            timestamp: new Date().toISOString(),
          },
        },
      });

      res.status(200).json({
        success: true,
        alreadyActivated: true,
        message: existingProfile
          ? `${cleanEmail} has already activated a counselor account; they are listed in the Counselor Directory.`
          : `Counselor application approved! Account for ${cleanEmail} activated as Counselor.`,
      });
    } catch (error) {
      console.error('Error approving counselor application:', error);
      res.status(500).json({ error: 'Failed to approve counselor application' });
    }
  }
);

export default router;
