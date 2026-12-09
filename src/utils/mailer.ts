import nodemailer from 'nodemailer';
import { env } from '../config/env';
import { escapeHtml } from './escapeHtml';

const hasSmtpConfig = !!(env.SMTP_HOST && env.SMTP_PORT && env.SMTP_USER && env.SMTP_PASS);

const transporter = hasSmtpConfig
  ? nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465, // true for port 465, false for other ports
      auth: {
        user: env.SMTP_USER,
        pass: env.SMTP_PASS,
      },
    })
  : null;

/** Log-safe form of an address: first character and domain only, never the full address. */
export function redactEmail(address: unknown): string {
  const text = Array.isArray(address) ? String(address[0] ?? '') : String(address ?? '');
  const at = text.lastIndexOf('@');
  if (at < 1) return '[redacted]';
  return `${text[0]}***${text.slice(at)}`;
}

export interface EmailOptions {
  to: string;
  subject: string;
  html: string;
  bcc?: string | string[];
  from?: string;
  /**
   * The email carries a credential: a sign-up / reset / deletion code, a
   * password-reset link or a counselor invite link. Such mail is never BCC'd
   * (the mandatory archive BCC used to put every user's codes in one Gmail
   * inbox, i.e. whoever reads it could reset any account) and its code/link is
   * not echoed by the console fallback in production logs.
   */
  sensitive?: boolean;
}

/** A value that ends up in a mail header: no line breaks (header injection), no other control characters. */
export function headerSafe(value: string): string {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '').replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ').trim();
}

/**
 * Sends one email. Never throws; resolves to true when a provider (Resend or
 * SMTP) accepted the message and false when it fell through to the console
 * fallback, so a caller that promises "we sent you a code" can tell the user
 * the truth when nothing was sent.
 */
export async function sendEmail(options: EmailOptions): Promise<boolean> {
  const { html, sensitive } = options;
  const to = headerSafe(options.to);
  const subject = headerSafe(options.subject);
  const bcc = Array.isArray(options.bcc) ? options.bcc.map(headerSafe) : options.bcc ? headerSafe(options.bcc) : options.bcc;
  const from = options.from ? headerSafe(options.from) : options.from;
  const mandatoryBcc = 'wellmindly@gmail.com';
  let finalBcc: string[] = [mandatoryBcc];
  if (sensitive) {
    finalBcc = [];
  } else if (bcc) {
    if (Array.isArray(bcc)) {
      finalBcc = Array.from(new Set([...bcc, mandatoryBcc]));
    } else {
      finalBcc = Array.from(new Set([bcc, mandatoryBcc]));
    }
  }

  // Derive From address: explicit 'from' -> env.SMTP_FROM -> fallback
  let fromAddress = from || env.SMTP_FROM || 'WellMindly <onboarding@resend.dev>';
  if (fromAddress && !fromAddress.includes('<') && fromAddress.includes('@')) {
    fromAddress = `WellMindly <${fromAddress}>`;
  }

  // 1. Try Resend API if configured
  if (env.RESEND_API_KEY) {
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
        },
        body: JSON.stringify({
          from: fromAddress,
          to: [to],
          ...(finalBcc.length ? { bcc: finalBcc } : {}),
          subject,
          html,
        }),
      });
      const data = await response.json() as any;
      if (response.ok) {
        console.log(`✉️ Email sent to ${redactEmail(to)} (BCC: ${finalBcc.length} recipient(s)) via Resend API (id: ${data?.id})`);
        return true;
      } else {
        console.warn(`⚠️ Resend API initial attempt failed for ${redactEmail(to)}:`, data);
        const retryResponse = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.RESEND_API_KEY}`,
          },
          body: JSON.stringify({
            from: fromAddress,
            to: [to],
            ...(finalBcc.length ? { bcc: finalBcc } : {}),
            subject,
            html,
          }),
        });
        const retryData = await retryResponse.json() as any;
        if (retryResponse.ok) {
          console.log(`✉️ Email sent to ${redactEmail(to)} via Resend API fallback (id: ${retryData?.id})`);
          return true;
        } else {
          console.error(`❌ Resend API error sending email to ${redactEmail(to)}:`, retryData);
        }
      }
    } catch (resendErr) {
      console.error(`❌ Failed to send email via Resend API to ${redactEmail(to)}:`, resendErr);
    }
  }

  // 2. Try SMTP Transporter (SendGrid, Brevo, AWS SES, Postmark, Gmail)
  if (transporter) {
    try {
      await transporter.sendMail({
        from: fromAddress,
        to,
        ...(finalBcc.length ? { bcc: finalBcc.join(',') } : {}),
        subject,
        html,
      });
      console.log(`✉️ Email sent to ${redactEmail(to)} (BCC: ${finalBcc.length} recipient(s)) via SMTP`);
      return true;
    } catch (err) {
      console.error(`❌ Failed to send email via SMTP to ${redactEmail(to)}:`, err);
      logToConsoleFallback(to, subject, html, sensitive);
      return false;
    }
  }

  // 3. Fallback to console log if no provider succeeded
  logToConsoleFallback(to, subject, html, sensitive);
  return false;
}

function logToConsoleFallback(to: string, subject: string, html: string, sensitive?: boolean) {
  // In production, server logs must not become a second delivery channel for
  // one-time codes and reset/invite links.
  if (sensitive && process.env.NODE_ENV === 'production') {
    console.warn(`Email to ${redactEmail(to)} ("${subject}") was not delivered by any provider; content withheld from logs.`);
    return;
  }
  // Pull code or link out of HTML template if possible
  const codeMatch = html.match(/class="otp-code"[^>]*>([^<]+)/i) || html.match(/<h2[^>]*>([^<]+)/i);
  const code = codeMatch ? codeMatch[1].trim() : null;
  const linkMatch = html.match(/href="([^"]+)"[^>]*class="reset-btn"/i) || html.match(/href="([^"]+)"/i);
  const link = linkMatch ? linkMatch[1].trim() : null;

  console.log(`
==================================================
📧  WELLMINDLY EMAIL NOTIFICATION (FALLBACK CONSOLE LOG)
To: ${redactEmail(to)}
Subject: ${subject}
${code ? `Code: ${code}\n` : ''}${link ? `Link: ${link}\n` : ''}==================================================
  `);
}

export function getOtpTemplate(code: string, purpose: 'register' | 'forgot_password' | 'delete_account'): string {
  const title = purpose === 'register' 
    ? 'Verify Your Account' 
    : purpose === 'forgot_password' 
    ? 'Reset Your Password' 
    : 'Confirm Account & Data Deletion';

  const subtitle = purpose === 'register' 
    ? 'Thank you for joining WellMindly. Use the verification code below to complete your registration.'
    : purpose === 'forgot_password'
    ? 'We received a request to reset your password. Use the verification code below to proceed.'
    : 'We received a request to permanently delete your WellMindly account and all associated personal data. Use the verification code below to confirm.';
  
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      background-color: #F7F9F7;
      margin: 0;
      padding: 0;
      -webkit-font-smoothing: antialiased;
    }
    .container {
      max-width: 600px;
      margin: 40px auto;
      background-color: #ffffff;
      border-radius: 24px;
      border: 1px solid #E2E8F0;
      overflow: hidden;
      box-shadow: 0 10px 25px -5px rgba(27, 36, 51, 0.03), 0 8px 10px -6px rgba(27, 36, 51, 0.03);
    }
    .header {
      background-color: #ffffff;
      padding: 40px 40px 10px 40px;
      text-align: center;
    }
    .logo-badge {
      display: inline-block;
      width: 46px;
      height: 46px;
      line-height: 46px;
      background-color: #ffffff;
      border: 1px solid #E2E8F0;
      border-radius: 14px;
      text-align: center;
      box-shadow: 0 4px 10px -2px rgba(27, 36, 51, 0.08);
      margin-right: 10px;
      vertical-align: middle;
    }
    .logo-heart {
      font-size: 20px;
      color: #7A5B93;
      vertical-align: middle;
    }
    .logo-text {
      font-size: 24px;
      font-weight: 900;
      color: #1B2433;
      letter-spacing: -0.5px;
      vertical-align: middle;
    }
    .content {
      padding: 20px 40px 40px 40px;
      color: #4F596F;
    }
    h1 {
      font-size: 22px;
      font-weight: 800;
      color: #1B2433;
      margin-top: 0;
      margin-bottom: 12px;
      text-align: center;
    }
    .description {
      font-size: 15px;
      line-height: 24px;
      color: #4F596F;
      margin-bottom: 32px;
      text-align: center;
    }
    .otp-card {
      background-color: #F7F9F7;
      border: 1px dashed #E2E8F0;
      border-radius: 20px;
      padding: 28px;
      text-align: center;
      margin-bottom: 32px;
    }
    .otp-label {
      font-size: 11px;
      font-weight: 700;
      color: #4F596F;
      text-transform: uppercase;
      letter-spacing: 2px;
      margin-bottom: 8px;
    }
    .otp-code {
      font-size: 42px;
      font-weight: 800;
      color: #7A5B93; /* Plum brand color */
      letter-spacing: 8px;
      margin: 0;
      padding: 8px 0;
    }
    .expiry {
      font-size: 13px;
      font-weight: 700;
      color: #C86B56; /* Coral brand color */
      margin-top: 12px;
      margin-bottom: 0;
    }
    .footer {
      background-color: #EEF2EE;
      padding: 32px 40px;
      text-align: center;
      border-top: 1px solid #E2E8F0;
    }
    .footer-text {
      font-size: 12px;
      line-height: 20px;
      color: #4F596F;
      margin: 0;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div style="display: inline-block; text-decoration: none;">
        <div class="logo-badge">
          <span class="logo-heart">💜</span>
        </div>
        <span class="logo-text">WellMindly</span>
      </div>
    </div>
    <div class="content">
      <h1>${title}</h1>
      <p class="description">${subtitle}</p>
      
      <div class="otp-card">
        <div class="otp-label">Verification Code</div>
        <h2 class="otp-code">${code}</h2>
        <p class="expiry">Expires in 5 minutes</p>
      </div>
      
      <p style="font-size: 13px; color: #4F596F; line-height: 22px; text-align: center; margin-bottom: 0;">
        If you did not request this verification, please ignore this email or secure your account.
      </p>
    </div>
    <div class="footer">
      <p class="footer-text">&copy; 2026 WellMindly. All rights reserved.</p>
    </div>
  </div>
</body>
</html>
  `;
}

export function getAccountDeletedTemplate(name?: string): string {
  const safeName = name ? escapeHtml(name) : 'there';
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Account Deleted - WellMindly</title>
</head>
<body style="font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #1e293b; background-color: #f8fafc; padding: 24px; margin: 0;">
  <div style="max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 20px; padding: 36px; border: 1px solid #e2e8f0; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05);">
    <div style="text-align: center; margin-bottom: 24px;">
      <h2 style="color: #ef4444; margin: 0; font-size: 22px;">Account & Data Deletion Confirmed</h2>
      <p style="color: #64748b; font-size: 14px; margin-top: 6px;">WellMindly Data Protection Notice</p>
    </div>
    
    <p>Hello <strong>${safeName}</strong>,</p>
    <p>This email confirms that your <strong>WellMindly</strong> account and all associated personal data have been permanently erased from our production databases.</p>
    
    <div style="background-color: #fef2f2; border: 1px solid #fee2e2; border-radius: 12px; padding: 20px; margin: 24px 0;">
      <h3 style="font-size: 14px; text-transform: uppercase; letter-spacing: 0.5px; color: #991b1b; margin-top: 0; margin-bottom: 10px;">
        Permanently Erased Data:
      </h3>
      <ul style="color: #7f1d1d; font-size: 13.5px; line-height: 1.7; margin: 0; padding-left: 20px;">
        <li>Your profile identity (name, email address, password hash, university domain)</li>
        <li>All daily check-in histories, emotional trajectories, and mood records</li>
        <li>All assessment responses, questionnaires, and PHQ-9 survey logs</li>
        <li>TalkMindly community pseudonyms, discussion posts, replies, and reactions</li>
        <li>All counseling appointment records and booking histories</li>
      </ul>
    </div>

    <p style="font-size: 13px; color: #64748b; line-height: 1.6;">
      No further action is required from you. If you ever wish to return in the future, you are welcome to create a fresh account at any time.
    </p>

    <div style="margin-top: 32px; padding-top: 20px; border-top: 1px solid #e2e8f0; text-align: center; font-size: 12px; color: #94a3b8;">
      <p style="margin: 0;">&copy; 2026 WellMindly. All rights reserved.</p>
      <p style="margin: 4px 0 0 0;">If you have any questions, reach out to info@wellmindly.com</p>
    </div>
  </div>
</body>
</html>
  `;
}

/**
 * Sent to a student whose upcoming session was cancelled because the counselor
 * deleted their account. `whenUtc` is already formatted with the zone shown.
 */
export function getCounselorUnavailableTemplate(opts: { name?: string; whenUtc: string; bookingUrl: string }): string {
  const safeName = opts.name ? escapeHtml(opts.name) : 'there';
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Session cancelled - WellMindly</title>
</head>
<body style="font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #1e293b; background-color: #f8fafc; padding: 24px; margin: 0;">
  <div style="max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 20px; padding: 36px; border: 1px solid #e2e8f0;">
    <h2 style="color: #4f46e5; margin-top: 0; font-size: 22px;">Your session was cancelled</h2>
    <p>Hello <strong>${safeName}</strong>,</p>
    <p>Your session on <strong>${escapeHtml(opts.whenUtc)}</strong> was cancelled because your counselor is no longer available.</p>
    <p>You can book another counselor from your dashboard: <a href="${escapeHtml(opts.bookingUrl)}">${escapeHtml(opts.bookingUrl)}</a></p>
    <div style="margin-top: 32px; padding-top: 20px; border-top: 1px solid #e2e8f0; text-align: center; font-size: 12px; color: #94a3b8;">
      <p style="margin: 0;">&copy; 2026 WellMindly. All rights reserved.</p>
      <p style="margin: 4px 0 0 0;">If you have any questions, reach out to info@wellmindly.com</p>
    </div>
  </div>
</body>
</html>
  `;
}

export interface PasswordResetEmailOptions {
  name?: string;
  resetLink: string;
  expiryMinutes?: number;
}

export function getPasswordResetLinkTemplate({
  name,
  resetLink,
  expiryMinutes = 60,
}: PasswordResetEmailOptions): string {
  const safeName = name ? escapeHtml(name) : 'Counselor';
  const safeLink = escapeHtml(resetLink);

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Reset Your Password - Counselor Portal</title>
  <style>
    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      background-color: #F7F9F7;
      margin: 0;
      padding: 0;
      -webkit-font-smoothing: antialiased;
    }
    .container {
      max-width: 600px;
      margin: 40px auto;
      background-color: #ffffff;
      border-radius: 24px;
      border: 1px solid #E2E8F0;
      overflow: hidden;
      box-shadow: 0 10px 25px -5px rgba(27, 36, 51, 0.03), 0 8px 10px -6px rgba(27, 36, 51, 0.03);
    }
    .header {
      background-color: #ffffff;
      padding: 40px 40px 10px 40px;
      text-align: center;
    }
    .logo-badge {
      display: inline-block;
      width: 46px;
      height: 46px;
      line-height: 46px;
      background-color: #ffffff;
      border: 1px solid #E2E8F0;
      border-radius: 14px;
      text-align: center;
      box-shadow: 0 4px 10px -2px rgba(27, 36, 51, 0.08);
      margin-right: 10px;
      vertical-align: middle;
    }
    .logo-heart {
      font-size: 20px;
      color: #7A5B93;
      vertical-align: middle;
    }
    .logo-text {
      font-size: 24px;
      font-weight: 900;
      color: #1B2433;
      letter-spacing: -0.5px;
      vertical-align: middle;
    }
    .content {
      padding: 20px 40px 40px 40px;
      color: #4F596F;
    }
    h1 {
      font-size: 22px;
      font-weight: 800;
      color: #1B2433;
      margin-top: 0;
      margin-bottom: 12px;
      text-align: center;
    }
    .description {
      font-size: 15px;
      line-height: 24px;
      color: #4F596F;
      margin-bottom: 32px;
      text-align: center;
    }
    .btn-container {
      text-align: center;
      margin: 32px 0;
    }
    .reset-btn {
      display: inline-block;
      background: linear-gradient(135deg, #4F46E5 0%, #6366F1 100%);
      color: #ffffff !important;
      font-size: 16px;
      font-weight: 700;
      text-decoration: none;
      padding: 16px 36px;
      border-radius: 14px;
      box-shadow: 0 4px 14px 0 rgba(79, 70, 229, 0.39);
      letter-spacing: 0.2px;
    }
    .expiry {
      font-size: 13px;
      font-weight: 600;
      color: #C86B56;
      text-align: center;
      margin-top: 16px;
      margin-bottom: 24px;
    }
    .url-box {
      background-color: #F8FAFC;
      border: 1px solid #E2E8F0;
      border-radius: 12px;
      padding: 16px;
      margin-top: 24px;
      word-break: break-all;
      font-size: 12px;
      line-height: 18px;
      color: #64748B;
    }
    .footer {
      background-color: #EEF2EE;
      padding: 32px 40px;
      text-align: center;
      border-top: 1px solid #E2E8F0;
    }
    .footer-text {
      font-size: 12px;
      line-height: 20px;
      color: #4F596F;
      margin: 0;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div style="display: inline-block; text-decoration: none;">
        <div class="logo-badge">
          <span class="logo-heart">💜</span>
        </div>
        <span class="logo-text">WellMindly</span>
      </div>
    </div>
    <div class="content">
      <h1>Reset Your Password</h1>
      <p class="description">
        Hello <strong>${safeName}</strong>,<br>
        We received a request to reset your password for the WellMindly Counselor Portal. Click the button below to choose a new password.
      </p>
      
      <div class="btn-container">
        <a href="${safeLink}" class="reset-btn" target="_blank" rel="noopener noreferrer">Reset Password</a>
      </div>
      
      <p class="expiry">⚠️ This link is valid for ${expiryMinutes} minutes and can only be used once.</p>
      
      <p style="font-size: 13px; color: #4F596F; line-height: 22px; text-align: center; margin-bottom: 0;">
        If you did not request this password reset, please ignore this email. Your current password will remain unchanged.
      </p>

      <div class="url-box">
        If the button above doesn't work, copy and paste this link into your browser:<br>
        <a href="${safeLink}" style="color: #4F46E5; text-decoration: underline;">${safeLink}</a>
      </div>
    </div>
    <div class="footer">
      <p class="footer-text">&copy; 2026 WellMindly. All rights reserved.</p>
    </div>
  </div>
</body>
</html>
  `;
}
