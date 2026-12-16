import prisma from './prisma';
import { isUtcAlias, isValidTimeZone, resolveTimeZone } from './localDay';

/**
 * Human-readable session time for an email, in the recipient's time zone.
 * Missing or invalid falls back to UTC, and the zone is always named in the output
 * so a reader never has to guess ("UTC" or e.g. "GMT+5:30 (Asia/Kolkata)").
 * Pass the zone from recipientTimeZones(), not User.timezone directly.
 */
export function formatEmailTime(date: Date, timeZone?: string | null): string {
  // Etc/UTC, GMT and the like read as plain "UTC", never "UTC (Etc/UTC)".
  const tz = isValidTimeZone(timeZone) && !isUtcAlias(timeZone) ? timeZone : 'UTC';
  const text = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: tz,
    timeZoneName: 'short',
  }).format(date);
  return tz === 'UTC' ? text : `${text} (${tz})`;
}

/** The zone an email is written in: the notification preference's, else the account's, else UTC. */
export function emailTimeZone(prefTimezone: string | null | undefined, userTimezone: string | null | undefined): string {
  // Same order as pushes (pushSender.pushTimeZone). User.timezone defaults to "UTC" and a UTC alias
  // says nothing about where someone is, so neither beats an unset preference; both end in UTC.
  if (isValidTimeZone(prefTimezone)) return prefTimezone;
  return isUtcAlias(userTimezone) ? 'UTC' : resolveTimeZone(userTimezone);
}

type Recipient = { id?: string | null; timezone?: string | null };

/**
 * Email zones for a set of recipients in one query; returns a lookup by recipient. Never throws: if
 * the preferences cannot be read, each recipient gets their account zone (or UTC).
 *
 * Call it outside any transaction, after the change the email describes has committed. Never pass
 * a transaction client as `db`: a failed statement aborts the Postgres transaction even though the
 * error is caught here, so the commit fails and the change rolls back. `db` exists for tests.
 */
export async function recipientTimeZones(
  users: Recipient[],
  db: { notificationPreference: Pick<typeof prisma.notificationPreference, 'findMany'> } = prisma
): Promise<(user: Recipient) => string> {
  const ids = [...new Set(users.map((u) => u.id).filter((id): id is string => Boolean(id)))];
  const prefs = new Map<string, string | null>();
  if (ids.length > 0) {
    try {
      const rows = await db.notificationPreference.findMany({
        where: { userId: { in: ids } },
        select: { userId: true, timezone: true },
      });
      for (const r of rows) prefs.set(r.userId, r.timezone);
    } catch (e: any) {
      console.error('Email time zone lookup failed:', e?.code || e?.name);
    }
  }
  return (user) => emailTimeZone(user.id ? prefs.get(user.id) : null, user.timezone);
}

/** recipientTimeZones for users known only by id: reads their account zone too. Never throws. */
export async function recipientTimeZonesById(ids: string[]): Promise<(id: string) => string> {
  let users: { id: string; timezone: string | null }[] = [];
  try {
    users = await prisma.user.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, timezone: true } });
  } catch (e: any) {
    console.error('Email time zone lookup failed:', e?.code || e?.name);
  }
  const zoneOf = await recipientTimeZones(users);
  const byId = new Map(users.map((u) => [u.id, u]));
  return (id) => zoneOf(byId.get(id) ?? { id });
}
