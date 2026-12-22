import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { OAuth2Client, TokenPayload } from 'google-auth-library';
import prisma from '../lib/prisma';
import { recordConsent, SIGN_IN_DOCUMENTS } from '../lib/consent';
import { equalsIgnoreCase } from '../lib/emailMatch';
import { signToken, passwordFingerprint } from '../lib/jwt';
import { loginFailures, emailKey, burnPasswordCheck, LOGIN_BLOCKED_MESSAGE } from '../lib/attemptLimiter';
import { clearAuthStateCache } from '../lib/authState';
import { pushSessionsToStudents, sessionDedupeKey } from '../services/sessionPushes';
import { env } from '../config/env';
import { sendEmail, getOtpTemplate, getAccountDeletedTemplate, getCounselorUnavailableTemplate } from '../utils/mailer';
import { queueEmail } from '../utils/emailQueue';
import { formatEmailTime, recipientTimeZones } from '../lib/emailTime';
import { adoptAccountTimeZone, adoptableTimeZone } from '../services/accountTimeZone';
import { authenticateJWT } from '../utils/jwt';
import { isStudentEligible } from '../services/accessControl';
import { verifyAppleIdentityToken } from '../lib/appleAuth';
import { exchangeAppleAuthCode, revokeAppleToken, missingAppleRevokeSettings, logAppleRevokeNotConfigured } from '../lib/appleRevoke';
import { encryptAppleToken, decryptAppleToken } from '../lib/appleTokenCrypto';
import { OtpStore, generateOtpCode } from '../lib/otpStore';
import { clearInsightCacheForUser } from '../services/resultInsight';

const router = Router();
const googleClient = new OAuth2Client(env.GOOGLE_CLIENT_ID);

// Every OAuth client ID whose ID tokens we accept. Web and native (Android
// Credential Manager) sign-in both mint tokens for the *web* client ID, so
// GOOGLE_CLIENT_ID alone is normally enough; GOOGLE_CLIENT_IDS lets an extra
// client (e.g. iOS) be added without a code change.
const googleAudiences = Array.from(
  new Set(
    [env.GOOGLE_CLIENT_ID, ...(env.GOOGLE_CLIENT_IDS || '').split(',')]
      .map((id) => (id || '').trim())
      .filter(Boolean)
  )
);

/**
 * POST /api/auth/google/callback
 *
 * Accepts a Google ID token from the frontend (sent after Google Sign-In),
 * validates it, checks university domain membership, and issues a JWT.
 *
 * Body: { idToken: string }
 */
router.post('/google/callback', async (req: Request, res: Response) => {
  try {
    const { idToken } = req.body as { idToken?: string };

    if (!idToken) {
      res.status(400).json({ error: 'idToken is required' });
      return;
    }

    if (googleAudiences.length === 0) {
      console.error('Google sign-in rejected: GOOGLE_CLIENT_ID is not configured on the server.');
      res.status(503).json({ error: 'Google sign-in is not configured' });
      return;
    }

    // The signature, issuer, expiry and audience must all verify. Never fall
    // back to an unverified decode: that lets anyone mint a token for any email.
    let payload: TokenPayload | undefined;
    try {
      const ticket = await googleClient.verifyIdToken({ idToken, audience: googleAudiences });
      payload = ticket.getPayload();
    } catch (err: any) {
      console.warn('Google ID token verification failed:', err?.message || err);
      res.status(401).json({ error: 'Invalid or expired Google token' });
      return;
    }

    if (!payload || !payload.email) {
      res.status(401).json({ error: 'Google token payload is missing email' });
      return;
    }
    if (payload.email_verified === false) {
      res.status(401).json({ error: 'Your Google email address is not verified' });
      return;
    }

    const { sub: googleId, email, given_name: firstName = '', family_name: lastName = '' } = payload;
    const emailLower = email.toLowerCase().trim();

    // 2. Extract domain from email and find matching university
    const domain = emailLower.split('@')[1];
    let university = null;
    if (domain) {
      university = await prisma.university.findFirst({
        where: { domain: equalsIgnoreCase(domain) },
      });
    }

    // 3. Upsert the user: create on first login, find on subsequent logins
    const user = await prisma.user.upsert({
      where: { email: emailLower },
      update: {
        googleId,
        ...(university ? { universityId: university.id } : {}),
      },
      create: {
        email: emailLower,
        googleId,
        firstName,
        lastName,
        role: 'STUDENT',
        universityId: university?.id ?? null,
      },
    });

    // Continuing on the sign-in screen accepts the Terms and Privacy Policy. Best-effort.
    await recordConsent(user.id, SIGN_IN_DOCUMENTS, 'google');

    // 4. Issue a structured JWT
    const token = signToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      universityId: user.universityId,
      pv: passwordFingerprint(user.passwordHash),
    });

    const eligibility = await isStudentEligible(emailLower);
    const isVerified = eligibility.eligible || (university?.verified ?? false);

    res.status(200).json({
      token,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        universityId: user.universityId,
        universityDomain: university?.domain ?? eligibility.domain ?? null,
        universityVerified: isVerified,
      },
      eligibility,
    });

  } catch (error: any) {
    console.error('Error in /api/auth/google/callback:', error);
    res.status(500).json({ error: 'Google authentication failed' });
  }
});

const appleAudiences = Array.from(
  new Set(
    [env.APPLE_BUNDLE_ID, ...(env.APPLE_CLIENT_IDS || '').split(',')]
      .map((id) => (id || '').trim())
      .filter(Boolean)
  )
);

const cleanName = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, 100) : '');

/**
 * POST /api/auth/apple/callback
 *
 * Accepts an Apple identity token from the iOS app (Sign in with Apple),
 * verifies it against Apple's JWKS (issuer + audience = bundle ID), then signs
 * the user in or creates them, like the Google flow.
 *
 * Apple only returns the user's name on the very first authorization and may
 * omit the email on later ones, so the client sends the name along and we match
 * returning users by the stable Apple `sub` first.
 *
 * Body: { idToken: string, firstName?: string, lastName?: string, nonce?: string }
 */
router.post('/apple/callback', async (req: Request, res: Response) => {
  try {
    const { idToken, firstName: bodyFirst, lastName: bodyLast, nonce, authorizationCode } = req.body as {
      idToken?: string;
      authorizationCode?: string;
      firstName?: string;
      lastName?: string;
      nonce?: string;
    };

    if (!idToken || typeof idToken !== 'string') {
      res.status(400).json({ error: 'idToken is required' });
      return;
    }

    if (!nonce || typeof nonce !== 'string') {
      res.status(400).json({ error: 'nonce is required' });
      return;
    }

    let identity;
    try {
      identity = await verifyAppleIdentityToken(idToken, appleAudiences, nonce);
    } catch (err: any) {
      console.warn('Apple identity token verification failed:', err?.message || err);
      res.status(401).json({ error: 'Invalid or expired Apple token' });
      return;
    }

    const emailLower = identity.email ? identity.email.toLowerCase().trim() : '';
    const firstName = cleanName(bodyFirst);
    const lastName = cleanName(bodyLast);

    // 1. Returning Apple user (works even when Apple omits the email).
    const byApple = () => prisma.user.findUnique({ where: { appleId: identity.sub } });
    let user = await byApple();

    // 2. Same email already registered (password or Google): link, but only on
    //    an email Apple says is verified.
    if (!user && emailLower) {
      if (!identity.emailVerified) {
        res.status(401).json({ error: 'Your Apple email address is not verified' });
        return;
      }
      const existing = await prisma.user.findUnique({ where: { email: emailLower } });
      if (existing) {
        // Never displace a different Apple identity already bound to this account.
        if (existing.appleId && existing.appleId !== identity.sub) {
          res.status(409).json({ error: 'This email is already linked to a different Apple account' });
          return;
        }
        user = await prisma.user.update({ where: { id: existing.id }, data: { appleId: identity.sub } });
      }
    }

    // 3. Brand-new user.
    if (!user) {
      if (!emailLower) {
        res.status(400).json({ error: 'Apple did not share an email address for this account' });
        return;
      }
      const domain = emailLower.split('@')[1];
      const uni = domain
        ? await prisma.university.findFirst({ where: { domain: equalsIgnoreCase(domain) } })
        : null;
      try {
        user = await prisma.user.create({
          data: {
            email: emailLower,
            appleId: identity.sub,
            firstName,
            lastName,
            role: 'STUDENT',
            universityId: uni?.id ?? null,
          },
        });
      } catch (e: any) {
        // A concurrent first sign-in (double tap, retry) created the row first.
        if (e?.code !== 'P2002') throw e;
        user = await byApple();
        if (!user) throw e;
      }
    }

    // Continuing on the sign-in screen accepts the Terms and Privacy Policy. Best-effort.
    await recordConsent(user.id, SIGN_IN_DOCUMENTS, 'apple');

    // Keep a refresh token so Apple can be told to revoke it if the account is deleted.
    // Best-effort: a failure here never blocks sign-in.
    // Stored only encrypted (APPLE_TOKEN_KEY); without the full configuration Apple is not called.
    if (authorizationCode && typeof authorizationCode === 'string') {
      const missing = missingAppleRevokeSettings();
      if (missing.length > 0) {
        logAppleRevokeNotConfigured('no refresh token stored at Apple sign-in', missing);
      } else {
        const refreshToken = await exchangeAppleAuthCode(authorizationCode, identity.sub);
        const sealed = refreshToken ? encryptAppleToken(refreshToken, user.id) : null;
        if (sealed) {
          try {
            await prisma.user.update({ where: { id: user.id }, data: { appleRefreshToken: sealed } });
          } catch (e: any) {
            console.warn('Could not store Apple refresh token:', e?.code || e?.name || 'error');
          }
        }
      }
    }

    const university = user.universityId
      ? await prisma.university.findUnique({ where: { id: user.universityId } })
      : null;

    const token = signToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      universityId: user.universityId,
      pv: passwordFingerprint(user.passwordHash),
    });

    const eligibility = await isStudentEligible(user.email);
    const isVerified = eligibility.eligible || (university?.verified ?? false);

    res.status(200).json({
      token,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        universityId: user.universityId,
        universityDomain: university?.domain ?? eligibility.domain ?? null,
        universityVerified: isVerified,
      },
      eligibility,
    });
  } catch (error: any) {
    console.error('Error in /api/auth/apple/callback:', error);
    res.status(500).json({ error: 'Apple authentication failed' });
  }
});

type OtpCheck = import('../lib/otpStore').OtpCheck;

const OTP_SEND_LIMITED = 'Too many verification codes requested. Please wait a while before trying again.';

const OTP_ERRORS: Record<Exclude<OtpCheck, 'OK'>, string> = {
  MISSING: 'Please request a verification code first',
  EXPIRED: 'Verification code has expired',
  MISMATCH: 'Incorrect verification code',
  LOCKED: 'Too many incorrect attempts. Please request a new verification code.',
  LIMITED: 'Too many incorrect codes for this email. Please wait a few minutes and try again.',
};

const otpStore = new OtpStore(undefined, 'otp');

/**
 * POST /api/auth/send-otp
 *
 * Generates and sends a 6-digit verification code to the user's email.
 */
router.post('/send-otp', async (req: Request, res: Response) => {
  const { email } = req.body as { email?: string };

  if (!email || typeof email !== 'string') {
    res.status(400).json({ error: 'Email is required' });
    return;
  }

  const emailLower = email.toLowerCase().trim();

  // Throttle per email before any account lookup so the answer is identical
  // whether or not the address is registered.
  if (await otpStore.reserveSend(emailLower, req.ip) !== 'OK') {
    res.status(429).json({ error: OTP_SEND_LIMITED });
    return;
  }

  // 1. Check if email is already registered
  const existingUser = await prisma.user.findUnique({
    where: { email: emailLower },
  });

  if (existingUser) {
    res.status(400).json({ error: 'Email address is already registered. Please sign in instead.' });
    return;
  }

  const code = generateOtpCode();

  await otpStore.set(emailLower, code, 5 * 60 * 1000);

  try {
    const delivered = await sendEmail({
      to: emailLower,
      sensitive: true,
      subject: 'Verify Your Account - WellMindly',
      html: getOtpTemplate(code, 'register'),
    });
    if (!delivered) {
      // No provider accepted the mail. Saying "code sent" here left people
      // waiting for an email that was never going to arrive.
      res.status(503).json({ error: 'We could not send a verification code right now. Please try again in a few minutes.' });
      return;
    }
    res.status(200).json({ message: 'Verification code sent to your email.' });
  } catch (err) {
    console.error('Error sending sign-up OTP:', err);
    res.status(500).json({ error: 'Failed to send verification code. Please try again.' });
  }
});

/**
 * POST /api/auth/forgot-password
 *
 * Generates and sends a 6-digit OTP code to the user for resetting their password.
 */
router.post('/forgot-password', async (req: Request, res: Response) => {
  const { email } = req.body as { email?: string };

  if (!email || typeof email !== 'string') {
    res.status(400).json({ error: 'Email is required' });
    return;
  }

  const emailLower = email.toLowerCase().trim();

  // Same answer whether or not the address has an account; "Email address not
  // found" let anyone test which addresses are registered (for a mental-health
  // service, that is itself sensitive). The unknown-address branch waits about
  // as long as a real send so the response time does not give it away either.
  const genericMessage = 'If an account exists for that email, a password reset code has been sent.';

  // Per-email send throttle, applied before the lookup and to unknown
  // addresses too, so a 429 says nothing about whether an account exists.
  if (await otpStore.reserveSend(emailLower, req.ip) !== 'OK') {
    res.status(429).json({ error: OTP_SEND_LIMITED });
    return;
  }

  try {
    const user = await prisma.user.findUnique({
      where: { email: emailLower },
    });

    if (!user) {
      await new Promise((resolve) => setTimeout(resolve, 400 + crypto.randomInt(0, 400)));
      res.status(200).json({ message: genericMessage });
      return;
    }

    const code = generateOtpCode();
  
    await otpStore.set(emailLower, code, 5 * 60 * 1000);

    const delivered = await sendEmail({
      to: emailLower,
      sensitive: true,
      subject: 'Reset Your Password - WellMindly',
      html: getOtpTemplate(code, 'forgot_password'),
    });

    if (!delivered) {
      res.status(503).json({ error: 'We could not send a reset code right now. Please try again in a few minutes.' });
      return;
    }

    res.status(200).json({ message: genericMessage });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to process forgot password. Please try again.' });
  }
});

/**
 * POST /api/auth/reset-password
 *
 * Resets password using the received OTP code.
 */
router.post('/reset-password', async (req: Request, res: Response) => {
  const { email, otp, newPassword, role } = req.body;

  if (!email || !otp || !newPassword || typeof email !== 'string') {
    res.status(400).json({ error: 'Email, verification code, and new password are required' });
    return;
  }

  const emailLower = email.toLowerCase().trim();

  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    res.status(400).json({ error: 'New password must be at least 8 characters long' });
    return;
  }

  // Verified and consumed in one atomic step: a code works once, even for two requests at the same time.
  const otpResult = await otpStore.consume(emailLower, otp);
  if (otpResult !== 'OK') {
    res.status(400).json({ error: OTP_ERRORS[otpResult] });
    return;
  }

  try {
    const user = await prisma.user.findUnique({
      where: { email: emailLower },
    });

    if (!user) {
      res.status(400).json({ error: 'User not found' });
      return;
    }

    if (role && user.role !== role) {
      res.status(403).json({ error: 'Unauthorized role reset' });
      return;
    }

    const bcrypt = require('bcrypt');
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(newPassword, saltRounds);

    const resetUser = await prisma.user.update({
      where: { email: emailLower },
      data: { passwordHash },
      select: { id: true },
    });
    // Sessions opened with the old password stop working now, not at the next 30 s refresh.
    clearAuthStateCache(resetUser?.id);
    // A reset signs out every device, so none of them should keep receiving pushes.
    if (resetUser?.id) await prisma.deviceToken.deleteMany({ where: { userId: resetUser.id } });
    await loginFailures.clear(emailLower);


    res.status(200).json({ message: 'Password has been reset successfully.' });
  } catch (err: any) {
    console.error(err);
    res.status(500).json({ error: 'Failed to reset password. Please try again.' });
  }
});

/**
 * POST /api/auth/login
 *
 * Traditional email/password login for Admins and University Staff.
 */
router.post('/login', async (req: Request, res: Response) => {
  try {
    const { email, password, role } = req.body;

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required' });
      return;
    }

    const normalizedEmail = typeof email === 'string' ? email.toLowerCase().trim() : '';
    const attemptKey = emailKey(email) ?? '';

    // Repeated failures for one address lock further tries for a while, whether
    // or not the address has an account, so this says nothing about who does.
    const retryAfter = await loginFailures.retryAfterSeconds(attemptKey);
    if (retryAfter > 0) {
      res.set('Retry-After', String(retryAfter));
      res.status(429).json({ error: LOGIN_BLOCKED_MESSAGE });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      include: { university: true },
    });

    const bcrypt = require('bcrypt'); // require dynamically or add to top
    if (!user || !user.passwordHash) {
      // Same work as a wrong password, so the response time does not tell the two apart.
      await burnPasswordCheck(bcrypt, password);
      await loginFailures.recordFailure(attemptKey);
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    // Validate password
    const isValid = await bcrypt.compare(password, user.passwordHash);

    if (!isValid) {
      await loginFailures.recordFailure(attemptKey);
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }
    await loginFailures.clear(attemptKey);

    // Optional: Ensure the requested role matches their profile
    if (role && user.role !== role) {
      res.status(403).json({ error: 'Unauthorized role access' });
      return;
    }

    // Optional device zone: fills in a student account still on the UTC default, for email times.
    // Students only: counselors and staff choose their zone, and "UTC" can be a deliberate choice.
    if (user.role === 'STUDENT') await adoptAccountTimeZone(user.id, user.timezone, req.body.timezone);
    // The student sign-in screen says "By continuing, you agree…". Students only: the university
    // and admin portals also sign in here but do not show the student Terms. Best-effort.
    if (user.role === 'STUDENT') await recordConsent(user.id, SIGN_IN_DOCUMENTS, 'signin');

    const token = signToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      universityId: user.universityId,
      pv: passwordFingerprint(user.passwordHash),
    });

    const eligibility = await isStudentEligible(user.email);
    const isVerified = eligibility.eligible || (user.university?.verified ?? false);

    res.status(200).json({
      token,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        universityId: user.universityId,
        universityDomain: user.university?.domain ?? eligibility.domain ?? null,
        universityVerified: isVerified,
      },
      eligibility,
    });
  } catch (err: any) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Authentication error', code: 'INTERNAL_ERROR' });
  }
});

/**
 * POST /api/auth/register
 *
 * Traditional email/password registration for Students.
 */
router.post('/register', async (req: Request, res: Response) => {
  const { email, password, firstName, lastName, otp, timezone } = req.body;

  if (!email || !password || !firstName || !lastName || !otp) {
    res.status(400).json({ error: 'All fields are required' });
    return;
  }

  if (typeof email !== 'string' || typeof password !== 'string') {
    res.status(400).json({ error: 'Invalid email or password' });
    return;
  }

  // Stored and looked up lowercased, exactly as /login and /send-otp do. The
  // raw value used to be saved as typed, so "Alice@Uni.edu" registered fine
  // and then could never sign in, because /login lowercases before lookup.
  const emailLower = email.toLowerCase().trim();
  const domain = emailLower.split('@')[1];
  if (!domain) {
    res.status(400).json({ error: 'Invalid email address' });
    return;
  }

  if (password.length < 8) {
    res.status(400).json({ error: 'Password must be at least 8 characters long' });
    return;
  }

  // Validate OTP
  // Verified and consumed in one atomic step: a code works once, even for two requests at the same time.
  const otpResult = await otpStore.consume(emailLower, otp);
  if (otpResult !== 'OK') {
    res.status(400).json({ error: OTP_ERRORS[otpResult] });
    return;
  }

  try {
    const existingUser = await prisma.user.findUnique({
      where: { email: emailLower },
    });

    if (existingUser) {
      res.status(400).json({ error: 'Email already registered' });
      return;
    }

    const university = await prisma.university.findUnique({
      where: { domain },
    });

    const bcrypt = require('bcrypt');
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(password, saltRounds);
    const deviceZone = adoptableTimeZone(timezone);

    const user = await prisma.user.create({
      data: {
        email: emailLower,
        passwordHash,
        firstName,
        lastName,
        role: 'STUDENT',
        universityId: university?.id ?? null,
        // Optional device zone, for email times. Invalid or UTC-alias values keep the default.
        ...(deviceZone ? { timezone: deviceZone } : {}),
      },
    });

    // Signing up accepts the Terms and Privacy Policy. Best-effort: never blocks sign-up.
    await recordConsent(user.id, SIGN_IN_DOCUMENTS, 'signup');


    const token = signToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      universityId: user.universityId,
      pv: passwordFingerprint(user.passwordHash),
    });

    const eligibility = await isStudentEligible(emailLower);
    const isVerified = eligibility.eligible || (university?.verified ?? false);

    res.status(201).json({
      token,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        universityId: user.universityId,
        universityDomain: university?.domain ?? eligibility.domain ?? null,
        universityVerified: isVerified,
      },
      eligibility,
    });
  } catch (err: any) {
    console.error(err);
    res.status(500).json({ error: 'Registration failed. Please try again.' });
  }
});

/**
 * GET /api/auth/me
 *
 * Returns current authenticated user and live up-to-date eligibility status.
 */
router.get('/me', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    const email = req.user?.email;

    if (!userId && !email) {
      res.status(401).json({ error: 'Unauthorized: missing user identity' });
      return;
    }

    const user = await prisma.user.findFirst({
      where: {
        OR: [
          ...(userId ? [{ id: userId }] : []),
          ...(email ? [{ email }] : []),
        ],
      },
      // Study details are omitted by default (lib/prisma.ts); this is the student's own profile.
      include: { university: true },
      omit: { yearOfStudy: false, faculty: false },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Optional ?timezone= from the device: fills in a student account still on the UTC default.
    if (user.role === 'STUDENT') await adoptAccountTimeZone(user.id, user.timezone, req.query.timezone);

    const eligibility = await isStudentEligible(user.email);
    const isVerified = eligibility.eligible || (user.university?.verified ?? false);

    res.status(200).json({
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        universityId: user.universityId,
        universityDomain: user.university?.domain ?? eligibility.domain ?? null,
        universityVerified: isVerified,
        // The student's own optional details (null = not given). Students only.
        ...(user.role === 'STUDENT' ? { yearOfStudy: user.yearOfStudy ?? null, faculty: user.faculty ?? null } : {}),
      },
      eligibility,
    });
  } catch (err: any) {
    console.error('Error in /api/auth/me:', err);
    res.status(500).json({ error: 'Failed to fetch current user' });
  }
});


/**
 * POST /api/auth/waitlist
 *
 * Adds an email and feature to the waitlist.
 * Body: { email: string, feature: string }
 */
router.post('/waitlist', async (req: Request, res: Response) => {
  const { email, feature } = req.body as { email?: string; feature?: string };

  if (!email || !feature || typeof email !== 'string' || typeof feature !== 'string') {
    res.status(400).json({ error: 'Email and feature are required' });
    return;
  }

  const emailLower = email.toLowerCase().trim();
  if (!emailLower.includes('@')) {
    res.status(400).json({ error: 'Invalid email address' });
    return;
  }

  try {
    const waitlistEntry = await prisma.waitlist.upsert({
      where: {
        email_feature: {
          email: emailLower,
          feature,
        },
      },
      update: {}, // No-op if it already exists
      create: {
        email: emailLower,
        feature,
      },
    });

    res.status(200).json({
      message: 'Successfully joined the waitlist.',
      waitlist: waitlistEntry,
    });
  } catch (err: any) {
    console.error('Waitlist error:', err);
    res.status(500).json({ error: 'Failed to join waitlist. Please try again.' });
  }
});

// Its own scope: delete-account codes and counters are separate from sign-up and reset codes.
const deleteOtpStore = new OtpStore(undefined, 'otp_delete');

/**
 * Counselor accounts cannot be hard-deleted: sessions, session notes and
 * feedback of OTHER users (students) reference the counselor profile with no
 * ON DELETE rule, so `user.delete()` fails with a foreign key error. Instead
 * the counselor is anonymised in place: personal data is erased, the account
 * can no longer sign in, upcoming bookings are cancelled, and the records
 * students rely on (session history, feedback) stay attached to an anonymous
 * "Deleted Counselor".
 */
export async function anonymiseCounselor(user: { id: string; email: string }, profileId: string) {
  const now = new Date();
  // Covers self-deletion and admin removal; the transaction below clears the token.
  await revokeStoredAppleToken(user.id);
  const [cancelled] = await prisma.$transaction([
    // Upcoming bookings cannot be honoured any more. RETURNING names exactly the rows this run
    // cancelled: a re-run, or a second deletion racing this one, gets no rows back (Postgres
    // re-checks the status after the row lock), so each student is told once.
    prisma.$queryRaw<{ id: string; studentId: string; startTime: Date }[]>`
      UPDATE "CounselorSession"
      SET "status" = 'CANCELLED_BY_COUNSELOR', "cancellationReason" = 'Counselor account deleted', "updatedAt" = ${now}
      WHERE "counselorId" = ${profileId} AND "status" IN ('PENDING', 'CONFIRMED') AND "startTime" > ${now}
      RETURNING "id", "studentId", "startTime"`,
    prisma.counselorAvailability.deleteMany({ where: { counselorId: profileId } }),
    prisma.counselorAvailabilityException.deleteMany({ where: { counselorId: profileId } }),
    prisma.counselorProfile.update({
      where: { id: profileId },
      data: {
        bio: null,
        phone: null,
        avatarUrl: null,
        credentials: '',
        specializations: [],
        status: 'INACTIVE',
        deletedAt: now,
      },
    }),
    prisma.notification.deleteMany({ where: { userId: user.id } }),
    // The User row stays (anonymised), so its push registrations and switches are removed here.
    prisma.deviceToken.deleteMany({ where: { userId: user.id } }),
    prisma.notificationPreference.deleteMany({ where: { userId: user.id } }),
    // Free the invitation so the address can be invited or register again
    prisma.counselorInvitation.deleteMany({ where: { email: user.email } }),
    prisma.auditLog.updateMany({ where: { actorId: user.id }, data: { actorId: null } }),
    prisma.user.update({
      where: { id: user.id },
      data: {
        email: `deleted-${user.id}@deleted.invalid`,
        firstName: 'Deleted',
        lastName: 'Counselor',
        passwordHash: null,
        googleId: null,
        appleId: null,
        appleRefreshToken: null,
        talkNickname: null,
        talkAvatar: null,
        talkBio: null,
        deletedAt: now,
      },
    }),
  ]);
  clearAuthStateCache(user.id);
  // Not awaited and never throws: mail or push trouble must never hold up or undo the deletion.
  // The returned promise is for tests only.
  return { notified: notifyStudentsOfCancelledSessions(cancelled) };
}

/**
 * Tells each student whose upcoming session was cancelled by a counselor deletion: one email
 * through the retrying mail queue and the neutral "session update" push (preferences, quiet
 * hours and caps apply in sendPush; the push is also deduped by its claim row). Never throws.
 */
export async function notifyStudentsOfCancelledSessions(sessions: { id: string; studentId: string; startTime: Date }[]): Promise<void> {
  if (sessions.length === 0) return;
  try {
    const bookingUrl = `${env.STUDENT_PORTAL_URL.replace(/\/+$/, '')}/dashboard?tab=sessionbooking`;
    const students = await prisma.user.findMany({
      where: { id: { in: [...new Set(sessions.map((s) => s.studentId))] } },
      select: { id: true, email: true, firstName: true, timezone: true, deletedAt: true, role: true },
    });
    const byId = new Map(students.map((u) => [u.id, u]));
    const zoneOf = await recipientTimeZones(students);
    for (const s of sessions) {
      const student = byId.get(s.studentId);
      if (!student || student.deletedAt || student.role !== 'STUDENT' || student.email.endsWith('@deleted.invalid')) continue;
      try {
        queueEmail({
          to: student.email,
          subject: 'Your session has been cancelled',
          html: getCounselorUnavailableTemplate({ name: student.firstName, when: formatEmailTime(s.startTime, zoneOf(student)), bookingUrl }),
        });
      } catch (e: any) {
        console.error(`Counselor-deletion cancellation email not queued (session ${s.id}):`, e?.code || e?.name);
      }
    }
  } catch (e: any) {
    console.error('Counselor-deletion cancellation emails failed:', e?.code || e?.name);
  }
  // One student at a time, never throws.
  await pushSessionsToStudents(
    sessions.map((s) => ({ studentId: s.studentId, kind: 'session_changed' as const, dedupeKey: sessionDedupeKey.cancelled(s.id) }))
  );
}

/**
 * Revokes the stored Apple token (guideline 5.1.1(v)). Never throws: a failed lookup or
 * revocation never blocks deletion, and an account with no stored token is skipped.
 */
async function revokeStoredAppleToken(userId: string): Promise<void> {
  try {
    const appleUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { appleId: true, appleRefreshToken: true },
    });
    if (appleUser?.appleId && appleUser.appleRefreshToken) {
      const missing = missingAppleRevokeSettings().filter((name) => name !== 'APPLE_TOKEN_KEY' || appleUser.appleRefreshToken!.startsWith('v1:'));
      if (missing.length > 0) {
        logAppleRevokeNotConfigured('a stored Apple token was not revoked at account deletion', missing);
        return;
      }
      const token = decryptAppleToken(appleUser.appleRefreshToken, userId);
      if (!token) {
        console.warn(`Stored Apple token for user ${userId} could not be decrypted (APPLE_TOKEN_KEY changed?); not revoked`);
        return;
      }
      const revoked = await revokeAppleToken(token);
      if (!revoked) console.warn(`Apple rejected or did not answer the token revocation for user ${userId}`);
    }
  } catch (err: any) {
    console.warn(`Apple token lookup failed for user ${userId}:`, err?.code || err?.message || err);
  }
}

async function deleteUserAndAssociatedData(userId: string) {
  // 1. Delete student counselor sessions
  await prisma.counselorSession.deleteMany({
    where: { studentId: userId },
  });

  // 2. Counselors: anonymise rather than delete (see anonymiseCounselor)
  const existing = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, counselorProfile: { select: { id: true } } },
  });
  if (existing?.counselorProfile) {
    return await anonymiseCounselor(existing, existing.counselorProfile.id);
  }

  // Revoke while the stored token still exists (counselors do this in anonymiseCounselor).
  await revokeStoredAppleToken(userId);

  // 3. Unassign audit logs to preserve audit chain without orphan FK
  await prisma.auditLog.updateMany({
    where: { actorId: userId },
    data: { actorId: null },
  });

  // 4. Delete user record (cascading deletes quizResults, chatMessages, dailyCheckins, talkNotes, talkReplies, talkReactions, talkReports, notifications, deviceTokens, notificationPreference)
  const deleted = await prisma.user.delete({
    where: { id: userId },
  });
  // Drop any cached "Your summary" text for this student.
  clearInsightCacheForUser(userId);
  return deleted;
}

/**
 * POST /api/auth/delete-account/send-otp
 *
 * Public Google Play Store compliant data deletion request endpoint.
 * Dispatches a 6-digit verification code to confirm user identity.
 */
router.post('/delete-account/send-otp', async (req: Request, res: Response) => {
  try {
    const { email } = req.body as { email?: string };
    if (!email || typeof email !== 'string') {
      res.status(400).json({ error: 'Email address is required' });
      return;
    }

    const emailLower = email.toLowerCase().trim();
    if (await deleteOtpStore.reserveSend(emailLower, req.ip) !== 'OK') {
      res.status(429).json({ error: OTP_SEND_LIMITED });
      return;
    }
    const user = await prisma.user.findUnique({
      where: { email: emailLower },
    });

    if (!user) {
      // Safe generic message to avoid email enumeration
      res.status(200).json({
        success: true,
        message: 'If an active account is linked to this email, a verification code has been sent.',
      });
      return;
    }

    const code = generateOtpCode();

    await deleteOtpStore.set(emailLower, code, 15 * 60 * 1000);

    const delivered = await sendEmail({
      to: emailLower,
      sensitive: true,
      subject: 'Confirm Account & Data Deletion - WellMindly',
      html: getOtpTemplate(code, 'delete_account'),
    });
    if (!delivered) {
      res.status(503).json({ error: 'We could not send a verification code right now. Please try again in a few minutes.' });
      return;
    }

    res.status(200).json({
      success: true,
      message: 'Verification code sent to your registered email address.',
    });
  } catch (err: any) {
    console.error('Delete account OTP error:', err);
    res.status(500).json({ error: 'Failed to process deletion request. Please try again.' });
  }
});

/**
 * POST /api/auth/delete-account/confirm
 *
 * Verifies OTP and permanently deletes user and all associated data.
 */
router.post('/delete-account/confirm', async (req: Request, res: Response) => {
  try {
    const { email, otp } = req.body as { email?: string; otp?: string };
    if (!email || !otp || typeof email !== 'string') {
      res.status(400).json({ error: 'Email and verification code are required' });
      return;
    }

    const emailLower = email.toLowerCase().trim();
    // Verified and consumed in one atomic step: a code works once, even for two requests at the same time.
    const otpResult = await deleteOtpStore.consume(emailLower, otp);
    if (otpResult !== 'OK') {
      res.status(400).json({
        error: otpResult === 'EXPIRED'
          ? 'Verification code has expired. Please request a new code.'
          : otpResult === 'MISMATCH' ? 'Invalid verification code' : OTP_ERRORS[otpResult],
      });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { email: emailLower },
    });

    if (user) {
      await deleteUserAndAssociatedData(user.id);

      // Send deletion confirmation email
      try {
        await sendEmail({
          to: emailLower,
          subject: 'Your WellMindly Account & Data Have Been Deleted',
          html: getAccountDeletedTemplate(user.firstName),
        });
      } catch (mailErr) {
        console.error('Failed to send deletion confirmation email:', mailErr);
      }
    }

    res.status(200).json({
      success: true,
      message: 'Your WellMindly account and all associated personal data have been permanently erased.',
    });
  } catch (err: any) {
    console.error('Confirm account deletion error:', err);
    res.status(500).json({ error: 'Failed to delete account. Please contact support.' });
  }
});

/**
 * DELETE /api/auth/account
 *
 * Authenticated in-app account & data deletion.
 */
router.delete('/account', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    const email = req.user?.email;

    if (!userId && !email) {
      res.status(401).json({ error: 'Unauthorized: missing user identity' });
      return;
    }

    const user = await prisma.user.findFirst({
      where: {
        OR: [
          ...(userId ? [{ id: userId }] : []),
          ...(email ? [{ email }] : []),
        ],
      },
    });

    if (!user) {
      res.status(404).json({ error: 'Account not found' });
      return;
    }

    await deleteUserAndAssociatedData(user.id);

    try {
      await sendEmail({
        to: user.email,
        subject: 'Your WellMindly Account & Data Have Been Deleted',
        html: getAccountDeletedTemplate(user.firstName),
      });
    } catch (mailErr) {
      console.error('Failed to send in-app deletion confirmation email:', mailErr);
    }

    res.status(200).json({
      success: true,
      message: 'Your account and all associated personal data have been permanently erased.',
    });
  } catch (err: any) {
    console.error('In-app account deletion error:', err);
    res.status(500).json({ error: 'Failed to delete account. Please contact support.' });
  }
});

export default router;

