import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import prisma from '../lib/prisma';
import { authenticateJWT, authorizeRoles } from '../utils/jwt';
import { isValidTimeZone, isUtcAlias } from '../lib/localDay';
import { PREFERENCE_DEFAULTS } from '../lib/notificationDefaults';

export { PREFERENCE_DEFAULTS };

/**
 * Push notification registration and switches (mounted under /api/notifications).
 * BACKLOG N-01: storage and endpoints only. Nothing is sent from here; the sender is N-02.
 *
 *   PUT    /devices           register or refresh this install's push token (and fill in the timezone)
 *   POST   /devices/remove    remove one token (the app calls this on logout)
 *   DELETE /devices           remove every token of the signed-in user
 *   GET    /preferences       read switches (defaults when never saved)
 *   PATCH  /preferences       change some switches
 *
 * A token belongs to one user at a time: registering it from another account moves it.
 * Tokens and preferences go with the account (ON DELETE CASCADE).
 */
const router = Router();

/** Most installs a user keeps; registering one more drops the least recently seen. */
export const MAX_DEVICES_PER_USER = 10;


// Writes are cheap but each touches the database; cap them per user (IP as a fallback).
const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  keyGenerator: (req) => req.user?.sub || req.ip || 'unknown',
  message: { error: 'Too many requests, please try again in a few minutes' },
});

const signedIn = [authenticateJWT, authorizeRoles('STUDENT', 'ADMIN')];

// FCM registration tokens (and raw APNs hex tokens) use only these characters.
const tokenSchema = z.string().trim().min(20).max(4096).regex(/^[A-Za-z0-9_:.\-]+$/);

const registerSchema = z.strictObject({
  token: tokenSchema,
  platform: z.enum(['android', 'ios', 'web']),
  appVersion: z.string().trim().min(1).max(32).regex(/^[A-Za-z0-9.+\- ()]+$/).nullable().optional(),
  // The device's IANA zone (N-05a). Checked with isValidTimeZone below, like PATCH /preferences; an
  // unusable value is ignored rather than refused, so an odd zone never blocks push registration.
  timezone: z.unknown().optional(),
});

const removeSchema = z.strictObject({ token: tokenSchema });

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour HH:MM');

const preferencesSchema = z
  .strictObject({
    sessionReminders: z.boolean(),
    talkReplies: z.boolean(),
    dailyCheckIn: z.boolean(),
    quizNudges: z.boolean(),
    dailyReminderTime: hhmm,
    timezone: z.string().refine(isValidTimeZone, 'Unknown timezone').nullable(),
    quietHoursStart: hhmm,
    quietHoursEnd: hhmm,
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one setting');

type PreferenceRow = typeof PREFERENCE_DEFAULTS & { updatedAt: Date | null };

const toPreferencesDto = (row: Partial<PreferenceRow> | null) => ({
  sessionReminders: row?.sessionReminders ?? PREFERENCE_DEFAULTS.sessionReminders,
  talkReplies: row?.talkReplies ?? PREFERENCE_DEFAULTS.talkReplies,
  dailyCheckIn: row?.dailyCheckIn ?? PREFERENCE_DEFAULTS.dailyCheckIn,
  quizNudges: row?.quizNudges ?? PREFERENCE_DEFAULTS.quizNudges,
  dailyReminderTime: row?.dailyReminderTime ?? PREFERENCE_DEFAULTS.dailyReminderTime,
  timezone: row?.timezone ?? PREFERENCE_DEFAULTS.timezone,
  quietHoursStart: row?.quietHoursStart ?? PREFERENCE_DEFAULTS.quietHoursStart,
  quietHoursEnd: row?.quietHoursEnd ?? PREFERENCE_DEFAULTS.quietHoursEnd,
  updatedAt: row?.updatedAt ?? null,
});

const deviceSelect = { id: true, platform: true, appVersion: true, createdAt: true, lastSeenAt: true } as const;

const invalid = (res: Response, error: z.ZodError) => {
  res.status(400).json({
    error: 'Invalid request',
    details: error.issues.map((i) => ({ field: i.path.join('.') || null, message: i.message })),
  });
};

/** Removes every push token of a user. Used by account deletion paths that do not delete the User row. */
export async function removeAllDeviceTokens(userId: string): Promise<number> {
  const { count } = await prisma.deviceToken.deleteMany({ where: { userId } });
  return count;
}

/**
 * Fills in the push timezone from the device when the student has not set one: NotificationPreference
 * .timezone null means "not chosen" (PATCH /preferences sets it; sending null there hands it back to
 * the device). Creates the preference row with its defaults if there is none. Never overwrites a
 * zone that is already set. A UTC alias (UTC, Etc/UTC, GMT, Etc/GMT, ...) is never adopted: emulators
 * and webviews report it, and once stored it would stick and block the student's real zone later.
 * Returns whether the zone was stored.
 */
export async function adoptDeviceTimeZone(userId: string, timezone: string): Promise<boolean> {
  if (isUtcAlias(timezone)) return false;
  try {
    await prisma.notificationPreference.create({ data: { userId, timezone } });
    return true;
  } catch (e: any) {
    if (e?.code !== 'P2002') throw e; // a row exists: fill in its zone only if it is still unset
  }
  const { count } = await prisma.notificationPreference.updateMany({ where: { userId, timezone: null }, data: { timezone } });
  return count > 0;
}

/** PUT /api/notifications/devices  { token, platform, appVersion?, timezone? } */
router.put('/devices', ...signedIn, writeLimiter, async (req: Request, res: Response) => {
  const userId = req.user!.sub;
  const body = registerSchema.safeParse(req.body ?? {});
  if (!body.success) return invalid(res, body.error);
  const { token, platform } = body.data;
  const appVersion = body.data.appVersion ?? null;
  const now = new Date();

  const upsert = () =>
    prisma.deviceToken.upsert({
      where: { token },
      // Same token from another account (shared phone, account switch): it now belongs to this user.
      update: { userId, platform, appVersion, lastSeenAt: now },
      create: { userId, token, platform, appVersion, lastSeenAt: now },
      select: deviceSelect,
    });

  try {
    let device;
    try {
      device = await upsert();
    } catch (e: any) {
      // Two first registrations of one token at once: the loser retries as an update.
      if (e?.code !== 'P2002') throw e;
      device = await upsert();
    }

    // Keep at most MAX_DEVICES_PER_USER installs, dropping the least recently seen.
    const stale = await prisma.deviceToken.findMany({
      where: { userId },
      orderBy: [{ lastSeenAt: 'desc' }, { createdAt: 'desc' }],
      skip: MAX_DEVICES_PER_USER,
      select: { id: true },
    });
    if (stale.length) {
      await prisma.deviceToken.deleteMany({ where: { id: { in: stale.map((d) => d.id) }, userId } });
    }

    // Only a valid zone counts; a missing one changes nothing (older apps).
    const tz = body.data.timezone;
    if (tz === undefined || tz === null) {
      res.status(200).json({ device });
      return;
    }
    let timezoneSaved = false;
    if (isValidTimeZone(tz)) {
      try {
        timezoneSaved = await adoptDeviceTimeZone(userId, tz);
      } catch (e: any) {
        // The token is registered; a failed timezone write must not undo that.
        console.error('Device timezone save failed:', e?.code || e?.name);
      }
    }
    res.status(200).json({ device, timezoneSaved });
  } catch (e: any) {
    if (e?.code === 'P2003') {
      // Foreign key: the account behind this token no longer exists.
      res.status(401).json({ error: 'Account is no longer active' });
      return;
    }
    console.error('Device token register failed:', e?.code || e?.name);
    res.status(500).json({ error: 'Failed to register this device' });
  }
});

/** POST /api/notifications/devices/remove  { token }. Only the caller's own token is removed. */
router.post('/devices/remove', ...signedIn, writeLimiter, async (req: Request, res: Response) => {
  const body = removeSchema.safeParse(req.body ?? {});
  if (!body.success) return invalid(res, body.error);
  try {
    const { count } = await prisma.deviceToken.deleteMany({
      where: { token: body.data.token, userId: req.user!.sub },
    });
    // Same answer whether the token was unknown or someone else's: no way to probe tokens.
    res.status(200).json({ removed: count > 0 });
  } catch (e: any) {
    console.error('Device token remove failed:', e?.code || e?.name);
    res.status(500).json({ error: 'Failed to remove this device' });
  }
});

/** DELETE /api/notifications/devices. Removes all of the caller's tokens. */
router.delete('/devices', ...signedIn, writeLimiter, async (req: Request, res: Response) => {
  try {
    const removed = await removeAllDeviceTokens(req.user!.sub);
    res.status(200).json({ removed });
  } catch (e: any) {
    console.error('Device token remove-all failed:', e?.code || e?.name);
    res.status(500).json({ error: 'Failed to remove devices' });
  }
});

/** GET /api/notifications/preferences */
router.get('/preferences', ...signedIn, async (req: Request, res: Response) => {
  try {
    const row = await prisma.notificationPreference.findUnique({ where: { userId: req.user!.sub } });
    res.status(200).json({ preferences: toPreferencesDto(row) });
  } catch (e: any) {
    console.error('Notification preferences read failed:', e?.code || e?.name);
    res.status(500).json({ error: 'Failed to load notification settings' });
  }
});

/** Postgres 23514 (check_violation), however this Prisma version wraps the driver error. */
const isCheckViolation = (e: any): boolean =>
  e?.code === 'P2004' ||
  e?.cause?.originalCode === '23514' ||
  e?.meta?.driverAdapterError?.cause?.originalCode === '23514';

const QUIET_HOURS_EQUAL = { field: 'quietHoursEnd', message: 'Quiet hours must start and end at different times' };

/** PATCH /api/notifications/preferences  { any subset of the settings } */
router.patch('/preferences', ...signedIn, writeLimiter, async (req: Request, res: Response) => {
  const body = preferencesSchema.safeParse(req.body ?? {});
  if (!body.success) return invalid(res, body.error);
  const userId = req.user!.sub;

  try {
    const current = toPreferencesDto(await prisma.notificationPreference.findUnique({ where: { userId } }));
    const start = body.data.quietHoursStart ?? current.quietHoursStart;
    const end = body.data.quietHoursEnd ?? current.quietHoursEnd;
    if (start === end) {
      res.status(400).json({ error: 'Invalid request', details: [QUIET_HOURS_EQUAL] });
      return;
    }

    const upsert = () =>
      prisma.notificationPreference.upsert({
        where: { userId },
        update: body.data,
        create: { userId, ...body.data },
      });
    let row;
    try {
      row = await upsert();
    } catch (e: any) {
      if (e?.code !== 'P2002') throw e;
      row = await upsert();
    }
    res.status(200).json({ preferences: toPreferencesDto(row) });
  } catch (e: any) {
    if (e?.code === 'P2003') {
      res.status(401).json({ error: 'Account is no longer active' });
      return;
    }
    // Backstop for the check above: a concurrent PATCH can change the other end between our read and
    // write; the NotificationPreference_quiet_hours_differ CHECK constraint refuses the equal pair.
    if (isCheckViolation(e)) {
      res.status(400).json({ error: 'Invalid request', details: [QUIET_HOURS_EQUAL] });
      return;
    }
    console.error('Notification preferences update failed:', e?.code || e?.name);
    res.status(500).json({ error: 'Failed to save notification settings' });
  }
});

export default router;
