import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { env } from './config/env';
import { authenticateJWT, authorizeRoles } from './utils/jwt';
import authRouter from './routes/auth';
import quizzesRouter, { SUBMIT_BODY_LIMIT } from './routes/quizzes';
import studentsRouter from './routes/students';
import adminRouter from './routes/admin';
import universityRouter from './routes/university';
import chatRouter from './routes/chat';
import contactsRouter from './routes/contacts';
import talkRouter from './routes/talk';
import notificationsRouter from './routes/notifications';
import v1AdminRouter from './routes/v1/admin';
import v1CounselorsRouter from './routes/v1/counselors';
import v1StudentsRouter from './routes/v1/students';
import { cloudfrontClientIp } from './middleware/cloudfrontClientIp';
import { startReminderScheduler } from './utils/reminderService';
import { startTalkRetentionScheduler } from './services/talkRetention';
import { ensureContactRequestSchema } from './services/contactSchema';

const app = express();

// Trust reverse proxies (CloudFront / ALB / Nginx) so req.ip and rate limiters
// inspect X-Forwarded-For rather than treating all production traffic as 127.0.0.1
// Trust proxies by network, not by a fixed hop count. On Elastic Beanstalk the chain is
// client -> (ALB) -> nginx on the instance (loopback) -> Node, so the number of hops
// differs between single-instance and load-balanced environments. 'loopback, uniquelocal'
// trusts nginx and the ALB's private VPC address, and stops at the first public address,
// so a client cannot spoof its way past it. `true` would trust the whole chain.
// CloudFront is in front (verified 16 Nov 2026): cloudfrontClientIp (below) takes the viewer
// address CloudFront appended, so no TRUST_PROXY change is needed on EB.
// An empty TRUST_PROXY falls back to the default.
export const DEFAULT_TRUST_PROXY = 'loopback, uniquelocal';
const trustProxyEnv = process.env.TRUST_PROXY?.trim() || DEFAULT_TRUST_PROXY;
// Express treats a string as an IP/subnet list; a hop count must be a real number.
app.set('trust proxy', /^\d+$/.test(trustProxyEnv) ? Number(trustProxyEnv) : trustProxyEnv);

// api.wellmindly.com is behind CloudFront: resolve the real viewer IP (see the middleware).
app.use(cloudfrontClientIp);

// Secure security headers - allow cross-origin resource embedding for public assets/avatars
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);

// Configure secure CORS policy checks
const allowedOrigins = env.ALLOWED_ORIGINS.split(',');
const mobileOrigins = [
  'http://localhost',
  'https://localhost',
  'capacitor://localhost',
  'ionic://localhost',
];

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      const isWellmindly = /^https:\/\/(.*\.)?wellmindly\.com(:[0-9]+)?$/i.test(origin);
      const isLocalhost = /^https?:\/\/localhost(:[0-9]+)?$/i.test(origin);
      const isCapacitor = /^(capacitor|ionic):\/\/localhost/i.test(origin);
      if (
        isWellmindly ||
        isLocalhost ||
        isCapacitor ||
        allowedOrigins.indexOf(origin) !== -1 ||
        mobileOrigins.indexOf(origin) !== -1 ||
        allowedOrigins.includes('*')
      ) {
        return callback(null, true);
      } else {
        return callback(null, false);
      }
    },
    credentials: true,
    // Lets the admin console read the filtered total for server-side paging.
    exposedHeaders: ['X-Total-Count'],
  })
);

// Auth bodies are an email, a password, a code or an ID token: a few KB at most. Declared first,
// so a 15 MB body is refused before any auth handler (or its rate limiter's cost) sees it.
app.use('/api/auth', express.json({ limit: '32kb' }));

// Chat and Talk carry short text only. A tight limit here, before the general
// one below, stops a multi-megabyte message reaching the model or the database.
app.use(['/api/chat', '/api/talk'], express.json({ limit: '256kb' }));
// The quiz submit is a few hundred bytes of answers; a tight limit stops a 15 MB
// body being stored and fed to the AI. Declared first, so the general parser below skips it.
app.use('/api/quizzes/submit', express.json({ limit: SUBMIT_BODY_LIMIT }));
// The one-time admin localStorage import is a few hundred kB at most.
app.use('/api/admin/shared/import', express.json({ limit: '2mb' }));
// Push token registration and notification switches: a few hundred bytes.
app.use('/api/notifications', express.json({ limit: '16kb' }));
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// API rate limiting
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: env.RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  skip: () => env.RATE_LIMIT_MAX <= 0,
  message: { error: 'Too many requests from this IP, please try again after 15 minutes' },
});

const strictAuthLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: env.AUTH_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  skip: () => env.AUTH_RATE_LIMIT_MAX <= 0,
  message: { error: 'Too many authentication attempts, please try again after a minute' },
});

// Public contact & newsletter bot protection (POST only, does not affect admin GET or student traffic)
const publicContactLimiter = rateLimit({
  windowMs: env.WAITLIST_RATE_LIMIT_WINDOW_MS,
  max: env.WAITLIST_RATE_LIMIT_IP_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
  skip: (req) => req.method !== 'POST' || process.env.NODE_ENV === 'test',
  message: { error: 'Too many contact submissions from this IP, please try again after a few minutes' },
});

// Mount limiters to endpoints
app.use('/api', generalLimiter);
app.use('/api/contacts/general', publicContactLimiter);
app.use('/api/contacts/university', publicContactLimiter);
app.use('/api/contacts/counselor', publicContactLimiter);
app.use('/api/auth/register', strictAuthLimiter);
app.use('/api/auth/login', strictAuthLimiter);
app.use('/api/auth/forgot-password', strictAuthLimiter);
// These two consume or mint one-time codes (reset-password checks a code that
// controls the account; send-otp mails one), so they get the same limiter.
app.use('/api/auth/reset-password', strictAuthLimiter);
app.use('/api/auth/send-otp', strictAuthLimiter);
app.use('/api/auth/google/callback', strictAuthLimiter);
app.use('/api/auth/apple/callback', strictAuthLimiter);
app.use('/api/auth/delete-account', strictAuthLimiter);
app.use('/api/v1/counselors/login', strictAuthLimiter);
app.use('/api/v1/counselors/forgot-password', strictAuthLimiter);
app.use('/api/v1/counselors/reset-password', strictAuthLimiter);

// Legacy routes
app.use('/api/auth', authRouter);
app.use('/api/quizzes', quizzesRouter);
app.use('/api/students', studentsRouter);
app.use('/api/admin', adminRouter);
app.use('/api/university', universityRouter);
app.use('/api/chat', chatRouter);
app.use('/api/contacts', contactsRouter);
app.use('/api/talk', talkRouter);
app.use('/api/notifications', notificationsRouter);

// API v1 Production Endpoints
app.use('/api/v1/admin', v1AdminRouter);
app.use('/api/v1/counselors', v1CounselorsRouter);
app.use('/api/v1/students', v1StudentsRouter);

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', message: 'API is healthy' });
});

// Connectivity diagnostics: egress IP, the database host's DNS answer and raw
// driver errors. Useful to an operator, and equally useful to anyone mapping
// the infrastructure, so it is admin-only. /health above stays public for the
// load balancer.
app.get('/api/health/db', authenticateJWT, authorizeRoles('ADMIN', 'SUPER_ADMIN'), async (req, res) => {
  const dns = require('dns').promises;
  let dnsLookup: any = null;
  let egressIp: any = null;
  let dbStatus: any = null;

  try {
    const https = require('https');
    egressIp = await new Promise((resolve) => {
      https.get('https://api.ipify.org?format=json', { timeout: 3000 }, (r: any) => {
        let d = '';
        r.on('data', (c: any) => d += c);
        r.on('end', () => {
          try { resolve(JSON.parse(d).ip); } catch { resolve(d); }
        });
      }).on('error', (e: any) => resolve(e.message));
    });
  } catch (e: any) {
    egressIp = e.message;
  }

  try {
    const parsed = new URL(env.DATABASE_URL);
    dnsLookup = await dns.lookup(parsed.hostname);
  } catch (e: any) {
    dnsLookup = e.message;
  }

  try {
    const { Client } = require('pg');
    const c = new Client({
      connectionString: env.DATABASE_URL.split('?')[0],
      connectionTimeoutMillis: 3000,
      ssl: { rejectUnauthorized: false },
    });
    await c.connect();
    const q = await c.query('SELECT 1 as ok');
    await c.end();
    dbStatus = 'CONNECTED';
  } catch (e: any) {
    dbStatus = { error: e.message, code: e.code };
  }

  res.json({
    egressIp,
    dnsLookup,
    dbStatus,
    dbUrlConfigured: env.DATABASE_URL ? 'PRESENT (length ' + env.DATABASE_URL.length + ')' : 'MISSING',
  });
});

// Unmatched routes. Express's default answer is an HTML page, so a client that
// calls a path this build does not have gets `<!DOCTYPE ...` where it expected
// JSON and throws inside res.json() rather than reading the status. Only /api is
// claimed here; anything else is left to Express.
app.use('/api', (req: express.Request, res: express.Response) => {
  res.status(404).json({
    success: false,
    error: { code: 'NOT_FOUND', message: `No such endpoint: ${req.method} ${req.baseUrl}${req.path}` },
  });
});

// Prisma's own messages and `meta` can echo the request's values (an email, a
// message body) in the failed query. For those, log the code and model only.
function logUnhandledError(err: any): void {
  const isPrisma = typeof err?.name === 'string' && err.name.startsWith('PrismaClient') || /^P\d{4}$/.test(String(err?.code ?? '')) || !!err?.clientVersion;
  if (isPrisma) {
    console.error('Unhandled route error (database):', {
      name: err?.name,
      code: err?.code,
      model: err?.meta?.modelName,
    });
    return;
  }
  console.error('Unhandled route error:', err);
}

// Last-resort error handler. Express's own handler answers with an HTML page
// containing the stack trace and absolute file paths, which is not something a
// client should ever be shown; anything that escapes a route lands here instead
// and gets the same JSON envelope the rest of the API uses.
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const code = err?.code as string | undefined;
  // Prisma's known request errors carry a code we can map to a real status.
  const mapped =
    err?.type === 'entity.too.large' ? { status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'That request is too large' } :
    err?.type === 'entity.parse.failed' ? { status: 400, code: 'INVALID_JSON', message: 'The request body is not valid JSON' } :
    code === 'P2025' ? { status: 404, code: 'NOT_FOUND', message: 'Record not found' } :
    code === 'P2002' ? { status: 409, code: 'ALREADY_EXISTS', message: 'That value is already taken' } :
    code === 'P2003' ? { status: 409, code: 'IN_USE', message: 'That record is still referenced elsewhere' } :
    null;

  if (!mapped) logUnhandledError(err);
  const body = mapped ?? { status: 500, code: 'INTERNAL_ERROR', message: 'Something went wrong' };
  res.status(body.status).json({
    success: false,
    error: { code: body.code, message: body.message },
  });
});

// Ensure contact and waitlist database schema is initialized and backward-compatible
ensureContactRequestSchema().catch((err) => {
  console.warn('Initial ensureContactRequestSchema check warning:', err?.message || err);
});

// Start background automated session reminder scheduler
if (env.ENABLE_REMINDER_SCHEDULER) {
  startReminderScheduler();
} else {
  console.log('Reminder scheduler disabled (ENABLE_REMINDER_SCHEDULER=false)');
}

// Purges crisis-flagged Talk notes 90 days after their author deleted them.
if (!process.env.VITEST) startTalkRetentionScheduler();

app.listen(process.env.PORT || env.PORT, () => {
  console.log(`Server is running on port ${env.PORT}`);
});

export default app;
