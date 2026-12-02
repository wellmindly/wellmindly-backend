import { isValidTimeZone } from './localDay';

/**
 * Human-readable session time for an email, in the recipient's time zone.
 * `timeZone` is User.timezone (IANA). Missing or invalid falls back to UTC, and the
 * zone is always named in the output so a reader never has to guess ("UTC" or
 * e.g. "GMT+5:30 (Asia/Kolkata)").
 */
export function formatEmailTime(date: Date, timeZone?: string | null): string {
  const tz = isValidTimeZone(timeZone) ? timeZone : 'UTC';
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
