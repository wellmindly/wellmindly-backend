/**
 * Student-local calendar day helpers (Intl only, no dependencies).
 *
 * Check-ins are bucketed by the student's local day, not the server's.
 * The timezone comes from User.timezone; because that column defaults to
 * "UTC" and no student flow sets it yet, a client-sent IANA `timezone` hint is
 * used when the stored value is the default "UTC" or invalid. Anything
 * invalid falls back to UTC.
 */

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// Names for plain UTC. Intl canonicalises most of them to "UTC"; the list covers ICU versions that do not.
const UTC_ALIASES = new Set([
  'utc', 'etc/utc', 'gmt', 'etc/gmt', 'uct', 'etc/uct', 'universal', 'etc/universal', 'zulu', 'etc/zulu',
  'gmt0', 'gmt+0', 'gmt-0', 'etc/gmt0', 'etc/gmt+0', 'etc/gmt-0', 'greenwich', 'etc/greenwich',
]);

/**
 * True for a zone that is just UTC under some name (UTC, Etc/UTC, GMT, Etc/GMT, Zulu, ...). Emulators,
 * webviews and unset devices report these, so they say nothing about where the student is. Real zones
 * that happen to sit at UTC+0 (Europe/London, Africa/Abidjan) are not UTC aliases.
 */
export function isUtcAlias(tz: unknown): boolean {
  if (!isValidTimeZone(tz)) return false;
  if (UTC_ALIASES.has(tz.toLowerCase())) return true;
  try {
    return UTC_ALIASES.has(new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone.toLowerCase());
  } catch {
    return false;
  }
}

/** Stored timezone wins unless it is the default/invalid; then the hint; then UTC. */
export function resolveTimeZone(stored?: string | null, hint?: unknown): string {
  if (isValidTimeZone(stored) && stored !== 'UTC') return stored;
  if (isValidTimeZone(hint)) return hint;
  return 'UTC';
}

const partsCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = partsCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    partsCache.set(tz, f);
  }
  return f;
}

function wallClock(instant: Date, tz: string) {
  const out: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(instant)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return out as { year: number; month: number; day: number; hour: number; minute: number; second: number };
}

/** The local calendar date "YYYY-MM-DD" of an instant in tz. */
export function localDateKey(instant: Date, tz: string): string {
  const w = wallClock(instant, tz);
  return `${String(w.year).padStart(4, '0')}-${String(w.month).padStart(2, '0')}-${String(w.day).padStart(2, '0')}`;
}

function offsetMs(instant: Date, tz: string): number {
  const w = wallClock(instant, tz);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** UTC instant at which the given local date starts (00:00, or the first valid instant on DST-gap days). */
export function localDayStart(dateKey: string, tz: string): Date {
  const [y, m, d] = dateKey.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d);
  // Two passes settle the offset even when it differs between guess and result.
  let guess = wall - offsetMs(new Date(wall), tz);
  guess = wall - offsetMs(new Date(guess), tz);
  const start = new Date(guess);
  // If midnight does not exist (DST gap), the result lands on the previous day; step forward.
  if (localDateKey(start, tz) < dateKey) {
    return new Date(guess + 3600_000 * (24 - wallClock(start, tz).hour) - wallClock(start, tz).minute * 60_000 - wallClock(start, tz).second * 1000);
  }
  return start;
}

function nextDateKey(dateKey: string): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** [start, end) UTC bounds of the local day containing `now`. */
export function localDayBounds(now: Date, tz: string): { start: Date; end: Date; key: string } {
  const key = localDateKey(now, tz);
  return { key, start: localDayStart(key, tz), end: localDayStart(nextDateKey(key), tz) };
}
