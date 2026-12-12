import prisma from '../lib/prisma';
import { isCrisisText } from '../lib/crisisDetection';
import { isValidTimeZone, localDayBounds, resolveTimeZone } from '../lib/localDay';
import { PREFERENCE_DEFAULTS } from '../lib/notificationDefaults';
import { getFcmClient } from './fcm';

/**
 * Push notification sender (BACKLOG N-02). Callers (N-03 session pushes, N-04 TalkMindly replies,
 * wave 2 jobs) call sendPush({ userId, kind, dedupeKey }). Every call:
 *
 *  1. Claims the dedupeKey: one Notification row per (userId, dedupeKey), so a retry, a restart or a
 *     second instance never pushes twice. A repeat returns DUPLICATE and does nothing.
 *  2. Writes the existing Notification table (the in-app record) whatever happens to the push.
 *  3. Checks the user's switch for the kind's group, quiet hours in the user's timezone, and the
 *     daily cap (MAX_PUSHES_PER_DAY per local day). Session reminders take the slots first: they are
 *     never held back by quiet hours or the cap, but they count towards it, so a later lower-priority
 *     push is skipped instead. The check and the slot reservation run under a per-user lock.
 *  4. Sends through FCM to each of the user's devices and deletes tokens FCM reports as dead.
 *
 * Text comes only from the fixed PUSH_TEMPLATES below: neutral lock-screen copy that does not reveal
 * counseling, scores, mood or crisis to anyone glancing at the phone ("session", never "counseling session").
 * There is deliberately no crisis kind: crisis follow-ups stay in-app only until a counselor reviews the wording (OWNER item 32, step 4).
 * Without FCM_SERVICE_ACCOUNT_JSON / FCM_PROJECT_ID the push is a logged no-op (NOT_CONFIGURED).
 */

export const MAX_PUSHES_PER_DAY = 2;

export type PushGroup = 'sessionReminders' | 'talkReplies' | 'dailyCheckIn' | 'quizNudges';

interface PushTemplate {
  group: PushGroup;
  title: string;
  body: string;
  /** Student app route opened on tap. */
  route: string;
  /** Session reminders: allowed in quiet hours and above the cap (still counted). */
  priority: boolean;
}

const SESSIONS = '/dashboard?tab=sessionbooking';

export const PUSH_TEMPLATES = {
  session_booked: { group: 'sessionReminders', priority: true, route: SESSIONS, title: 'Session booked', body: 'Your session is confirmed. Open Wellmindly for the details.' },
  session_changed: { group: 'sessionReminders', priority: true, route: SESSIONS, title: 'Session update', body: 'One of your sessions has changed. Open Wellmindly for the details.' },
  session_1h: { group: 'sessionReminders', priority: true, route: SESSIONS, title: 'Session in about an hour', body: 'Your session starts in about an hour.' },
  session_10m: { group: 'sessionReminders', priority: true, route: SESSIONS, title: 'Session starting soon', body: 'Your session starts in about 10 minutes.' },
  session_feedback: { group: 'sessionReminders', priority: false, route: SESSIONS, title: 'How did your session go?', body: 'Tell us in a minute. It helps us improve.' },
  talk_reply: { group: 'talkReplies', priority: false, route: '/dashboard?tab=talkmindly', title: 'New reply in TalkMindly', body: 'Someone replied to your post.' },
  daily_checkin: { group: 'dailyCheckIn', priority: false, route: '/dashboard?tab=checkin', title: 'Daily check-in', body: 'How are you doing today? It takes a few seconds.' },
  // 14 days after a Wellbeing check-in (N-04b); opens the check-in directly (?tab=phq9 is the app's shorthand).
  quiz_nudge: { group: 'quizNudges', priority: false, route: '/dashboard?tab=phq9', title: 'A quick check-in is ready', body: 'Two weeks on: see how things compare.' },
} as const satisfies Record<string, PushTemplate>;

export type PushKind = keyof typeof PUSH_TEMPLATES;

export type PushStatus =
  | 'SENT'
  | 'DUPLICATE'
  | 'NO_USER'
  | 'NOT_CONFIGURED'
  | 'NO_DEVICE'
  | 'FAILED'
  | 'SKIPPED_PREFERENCE'
  | 'SKIPPED_QUIET_HOURS'
  | 'SKIPPED_DAILY_CAP'
  | 'BATCHED';

export interface SendPushInput {
  userId: string;
  kind: PushKind;
  /** Stable id of this event, e.g. `session_1h:<sessionId>`. 1-200 characters. */
  dedupeKey: string;
  now?: Date;
  /**
   * Batching: when a notification of the same kind was recorded for this user within this many
   * milliseconds, return BATCHED and write nothing (e.g. TalkMindly replies, one per hour).
   * Checked under the same per-user lock as the cap, so concurrent calls cannot both pass.
   */
  minIntervalMs?: number;
}

export interface SendPushResult {
  status: PushStatus;
  notificationId?: string;
  delivered?: number;
  pruned?: number;
}

// Refuse at load time if anyone ever edits a template into crisis wording.
for (const [kind, t] of Object.entries(PUSH_TEMPLATES)) {
  if (isCrisisText(`${t.title} ${t.body}`)) throw new Error(`Push template ${kind} contains crisis wording`);
}

/** The timezone pushes are judged in: the preference's, else the account's (UTC when unset). */
export function pushTimeZone(prefTimezone: string | null | undefined, userTimezone: string | null | undefined): string {
  return isValidTimeZone(prefTimezone) ? prefTimezone : resolveTimeZone(userTimezone);
}

/** Pushes that reached a device in the user's local day containing `now` (what the cap counts). */
export async function pushesToday(userId: string, tz: string, now: Date): Promise<number> {
  const { start, end } = localDayBounds(now, tz);
  return prisma.notification.count({ where: { userId, pushedAt: { gte: start, lt: end } } });
}

const hhmmToMinutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

const minuteFormatters = new Map<string, Intl.DateTimeFormat>();
/** Minutes since local midnight in tz. */
export function localMinutes(now: Date, tz: string): number {
  let f = minuteFormatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    minuteFormatters.set(tz, f);
  }
  const parts = f.formatToParts(now);
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return h * 60 + m;
}

/** True when `now` falls in [start, end) local time; a window may wrap midnight (22:00-08:00). */
export function inQuietHours(now: Date, tz: string, start: string, end: string): boolean {
  const t = localMinutes(now, tz);
  const s = hhmmToMinutes(start);
  const e = hhmmToMinutes(end);
  if (s === e) return false;
  return s < e ? t >= s && t < e : t >= s || t < e;
}

const logOutcome = (notificationId: string | undefined, kind: string, r: SendPushResult) => {
  // Ids, kind and counts only: never a token, the user's email or the text.
  console.info(`push ${kind} ${notificationId ?? '-'} ${r.status}${r.delivered !== undefined ? ` delivered=${r.delivered}` : ''}${r.pruned ? ` pruned=${r.pruned}` : ''}`);
};

export async function sendPush(input: SendPushInput): Promise<SendPushResult> {
  const template: PushTemplate | undefined = Object.prototype.hasOwnProperty.call(PUSH_TEMPLATES, input.kind)
    ? PUSH_TEMPLATES[input.kind]
    : undefined;
  if (!template) throw new Error('Unknown push kind');
  if (typeof input.dedupeKey !== 'string' || input.dedupeKey.length < 1 || input.dedupeKey.length > 200) {
    throw new Error('dedupeKey must be 1-200 characters');
  }
  const now = input.now ?? new Date();
  const { userId, kind, dedupeKey } = input;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, timezone: true, deletedAt: true, notificationPreference: true },
  });
  if (!user || user.deletedAt) {
    const r: SendPushResult = { status: 'NO_USER' };
    logOutcome(undefined, kind, r);
    return r;
  }
  const pref = { ...PREFERENCE_DEFAULTS, ...(user.notificationPreference ?? {}) };
  const tz = pushTimeZone(pref.timezone, user.timezone);
  const client = getFcmClient();

  // Claim, decide and reserve a cap slot atomically per user.
  const decision = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`push:${userId}`}))`;
    const existing = await tx.notification.findUnique({
      where: { userId_dedupeKey: { userId, dedupeKey } },
      select: { id: true },
    });
    if (existing) return { status: 'DUPLICATE' as PushStatus, id: existing.id };
    if (input.minIntervalMs && input.minIntervalMs > 0) {
      const recent = await tx.notification.findFirst({
        where: { userId, type: kind, createdAt: { gt: new Date(now.getTime() - input.minIntervalMs) } },
        select: { id: true },
      });
      if (recent) return { status: 'BATCHED' as PushStatus, id: recent.id };
    }

    let status: PushStatus | 'SENDING' = 'SENDING';
    if (!pref[template.group]) status = 'SKIPPED_PREFERENCE';
    else if (!template.priority && inQuietHours(now, tz, pref.quietHoursStart, pref.quietHoursEnd)) status = 'SKIPPED_QUIET_HOURS';
    else {
      if (!template.priority) {
        const { start, end } = localDayBounds(now, tz);
        const today = await tx.notification.count({ where: { userId, pushedAt: { gte: start, lt: end } } });
        if (today >= MAX_PUSHES_PER_DAY) status = 'SKIPPED_DAILY_CAP';
      }
      if (status === 'SENDING' && !client) status = 'NOT_CONFIGURED';
    }

    const row = await tx.notification.create({
      data: {
        userId,
        type: kind,
        title: template.title,
        message: template.body,
        dedupeKey,
        createdAt: now,
        pushStatus: status,
        // Reserve the slot now so a concurrent send sees it; released below if nothing is delivered.
        pushedAt: status === 'SENDING' ? now : null,
      },
      select: { id: true },
    });
    return { status, id: row.id };
  });

  if (decision.status === 'DUPLICATE') {
    const r: SendPushResult = { status: 'DUPLICATE', notificationId: decision.id };
    logOutcome(decision.id, kind, r);
    return r;
  }
  if (decision.status !== 'SENDING') {
    const r: SendPushResult = { status: decision.status, notificationId: decision.id };
    logOutcome(decision.id, kind, r);
    return r;
  }

  const devices = await prisma.deviceToken.findMany({ where: { userId }, select: { id: true, token: true } });
  let delivered = 0;
  const dead: string[] = [];
  if (devices.length && client) {
    const results = await Promise.all(
      devices.map((d) =>
        client
          .send({
            token: d.token,
            title: template.title,
            body: template.body,
            data: { kind, route: template.route, notificationId: decision.id },
            channelId: template.group,
          })
          .catch(() => ({ ok: false, prune: false, code: 'ERROR' }))
      )
    );
    results.forEach((res, i) => {
      if (res.ok) delivered++;
      else if (res.prune) dead.push(devices[i].id);
    });
  }
  if (dead.length) {
    // Only the rows we read for this user, so a token that just moved to someone else is kept.
    await prisma.deviceToken.deleteMany({ where: { id: { in: dead }, userId } }).catch((e: any) => {
      console.error('push prune failed:', e?.code || e?.name);
    });
  }

  const status: PushStatus = delivered > 0 ? 'SENT' : devices.length ? 'FAILED' : 'NO_DEVICE';
  await prisma.notification.update({
    where: { id: decision.id },
    data: { pushStatus: status, pushedAt: delivered > 0 ? now : null },
  });
  const r: SendPushResult = { status, notificationId: decision.id, delivered, pruned: dead.length };
  logOutcome(decision.id, kind, r);
  return r;
}
