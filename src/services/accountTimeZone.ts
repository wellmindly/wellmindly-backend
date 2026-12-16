import prisma from '../lib/prisma';
import { isUtcAlias, isValidTimeZone } from '../lib/localDay';

/**
 * A device's IANA zone the account may adopt: valid and not a UTC alias. Emulators, webviews and
 * unset devices report UTC/Etc/UTC/GMT, which say nothing about where the student is (as N-05a).
 */
export function adoptableTimeZone(tz: unknown): string | null {
  return isValidTimeZone(tz) && !isUtcAlias(tz) ? tz : null;
}

/**
 * Fills in User.timezone from the device when the account has none yet: the stored value is the
 * "UTC" default, another UTC alias, empty or invalid. Never overwrites a real zone. Only changes the
 * row if it still holds the value read (a concurrent write wins); with no value read (undefined or
 * null), writes nothing. Never throws; returns whether the
 * zone was stored.
 */
export async function adoptAccountTimeZone(userId: string, stored: string | null | undefined, hint: unknown): Promise<boolean> {
  const tz = adoptableTimeZone(hint);
  if (!tz) return false;
  if (isValidTimeZone(stored) && !isUtcAlias(stored)) return false;
  // The write is guarded by the value read. Without one (undefined) Prisma would drop the filter
  // and the write could overwrite a real zone set since, so nothing is written. User.timezone is
  // never null, so a null read cannot match either.
  if (stored === undefined || stored === null) return false;
  try {
    const { count } = await prisma.user.updateMany({
      where: { id: userId, timezone: stored },
      data: { timezone: tz },
    });
    return count > 0;
  } catch (e: any) {
    console.error('Account time zone save failed:', e?.code || e?.name);
    return false;
  }
}
