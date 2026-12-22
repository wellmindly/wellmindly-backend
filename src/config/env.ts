import { z } from 'zod';
import dotenv from 'dotenv';

// .env wins over the shell by default. Set DOTENV_NO_OVERRIDE=1 to let real
// environment variables win instead (e.g. to point a local QA run at another
// database or disable outbound email without editing .env).
dotenv.config({ override: process.env.DOTENV_NO_OVERRIDE !== '1' });

const envSchema = z.object({
  PORT: z.coerce.number().default(5000),
  DATABASE_URL: z.string().url('DATABASE_URL must be a valid URL'),
  JWT_SECRET: z.string().min(1, 'JWT_SECRET is required'),
  GOOGLE_CLIENT_ID: z.string().optional(),
  // Optional comma-separated extra OAuth client IDs accepted as ID-token audiences.
  GOOGLE_CLIENT_IDS: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  // Sign in with Apple. Identity tokens from the native iOS app have the app's
  // bundle ID as audience, so the default works without any Apple account setup.
  // APPLE_CLIENT_IDS: optional extra audiences (comma-separated), e.g. a Services ID for web.
  // Token revocation on account deletion (Apple guideline 5.1.1(v)) is enabled only when
  // APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY (the .p8 contents) and APPLE_TOKEN_KEY are all set.
  // APPLE_TOKEN_KEY: 32 random bytes (base64 or 64 hex characters) that encrypt the stored refresh
  // token (AES-256-GCM, lib/appleTokenCrypto.ts). Without it no refresh token is stored.
  APPLE_BUNDLE_ID: z.string().optional().default('com.wellmindly.app'),
  APPLE_CLIENT_IDS: z.string().optional(),
  APPLE_TEAM_ID: z.string().optional(),
  APPLE_KEY_ID: z.string().optional(),
  APPLE_PRIVATE_KEY: z.string().optional(),
  APPLE_TOKEN_KEY: z.string().optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().optional().default('info@wellmindly.com'),
  CONTACT_NOTIFY_TO: z.string().optional().default('info@wellmindly.com'),
  RESEND_API_KEY: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().optional().default('gemini-3.5-flash'),
  // 5173 student, 5174 counselor, 5175 auraflow, 5176 university. Kept in step
  // with each repo's vite.config so a fresh checkout with no .env can still
  // reach the API from every local portal.
  ALLOWED_ORIGINS: z.string().optional().default('http://localhost:5173,http://localhost:5174,http://localhost:5175,http://localhost:5176,https://wellmindly.com,https://admin.wellmindly.com,https://counselor.wellmindly.com,https://university.wellmindly.com,https://www.wellmindly.com,http://localhost,https://localhost,capacitor://localhost,ionic://localhost'),
  CHAT_SESSION_MAX_REQUESTS: z.coerce.number().default(100),
  // Requests per IP per 15 minutes against /api. Raised default from 100 to 10000
  // to allow normal student and dashboard usage, including campus NAT environments
  // where many students share a single egress IP. Set to 0 to disable.
  RATE_LIMIT_MAX: z.coerce.number().default(10000),
  // Requests per IP per minute against /api/auth/login, /register and
  // /forgot-password. This was hardcoded at 5, which is too tight for the way
  // the product is actually deployed: a university NATs its whole campus behind
  // one public IP, so the sixth student to sign in within a minute was locked
  // out for reasons that had nothing to do with them. bcrypt already makes each
  // attempt expensive server-side, so 20/minute still leaves credential
  // stuffing hopeless while letting a shared IP behave normally.
  AUTH_RATE_LIMIT_MAX: z.coerce.number().default(20),
  // Set to 'false' on a developer machine so a local boot never mails real
  // students and counselors. Absent means on, so deployed behaviour is unchanged.
  ENABLE_REMINDER_SCHEDULER: z
    .string()
    .optional()
    .default('true')
    .transform((v) => v.toLowerCase() !== 'false'),
  AWS_REGION: z.string().optional().default('us-east-1'),
  AWS_S3_BUCKET: z.string().optional().default('wellmindly-assets'),
  AWS_ACCESS_KEY_ID: z.string().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().optional(),
  COUNSELOR_PORTAL_URL: z
    .string()
    .url()
    .optional()
    .default('https://counselor.wellmindly.com'),
  STUDENT_PORTAL_URL: z
    .string()
    .url()
    .optional()
    .default('https://wellmindly.com'),
  ADMIN_PORTAL_URL: z
    .string()
    .url()
    .optional()
    .default('https://admin.wellmindly.com'),
  // Waitlist & newsletter subscription protection configuration
  WAITLIST_RATE_LIMIT_WINDOW_MS: z.coerce.number().default(15 * 60 * 1000), // 15 mins
  WAITLIST_RATE_LIMIT_IP_MAX: z.coerce.number().default(50), // campus NAT friendly
  WAITLIST_RATE_LIMIT_EMAIL_MAX: z.coerce.number().default(5), // per normalized email
  CAPTCHA_SECRET_KEY: z.string().optional(),
  // Newsletter signups must carry a signed form token from GET /api/contacts/form-token.
  // Set to 'false' only as an emergency switch if the signup form breaks.
  WAITLIST_FORM_TOKEN_REQUIRED: z
    .string()
    .optional()
    .default('true')
    .transform((v) => v.toLowerCase() !== 'false'),
  ENABLE_DOUBLE_OPT_IN: z
    .string()
    .optional()
    .default('true')
    .transform((v) => v.toLowerCase() !== 'false'),
});

const _env = envSchema.safeParse(process.env);

if (!_env.success) {
  console.error('❌ Invalid environment variables:\n', _env.error.format());
  process.exit(1);
}

export const env = _env.data;
