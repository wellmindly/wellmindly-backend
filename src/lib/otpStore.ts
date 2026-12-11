import crypto from 'crypto';
import { authThrottleStore, hashOtpCode, ThrottleStore } from './authThrottleStore';

/**
 * One-time-code store with per-email throttling.
 *
 * Stored in the "AuthThrottle" table (lib/authThrottleStore.ts): shared by
 * every instance and kept across restarts, so a deploy neither loses a code
 * that was just emailed nor resets a counter. The code itself is kept only as a
 * keyed digest.
 *
 * Goals: (1) someone who does not read the inbox cannot keep an address from
 * getting and using a code for more than about 15-20 minutes by a burst of
 * requests (short of the 40-a-day send ceiling, below); (2) guessing the 6-digit code succeeds with probability at most
 * 1e-4 per email per day, however many IPs or codes are used.
 *
 * Sends (rows "<scope>:send-ip", "<scope>:send"):
 *  - per email + client IP (IPv6 grouped by /64): OTP_SENDS_PER_WINDOW per 15
 *    minutes and OTP_SENDS_PER_DAY per 24 hours;
 *  - per email: OTP_GLOBAL_SENDS_PER_DAY (30) per 24 hours, EXCEPT that an IP
 *    which has not had a code for this email in the last 15 minutes may still
 *    have one, up to OTP_ABSOLUTE_SENDS_PER_DAY (40), a hard ceiling nothing
 *    exceeds. So a flood from other IPs does not block the owner's own request
 *    until the flood itself reaches 40 in 24 hours, and no address gets more
 *    than 40 codes a day however many IPs are used;
 *  - each send is checked and recorded in one atomic step over both rows.
 *  - wrong guesses never block sending.
 *  All checked before any account lookup, so the answer is the same whether or
 *  not the address has an account.
 *
 * Guesses (row "<scope>"):
 *  - one live code per email; a new code replaces the old one and starts its
 *    own count of OTP_MAX_ATTEMPTS wrong guesses, after which it is void;
 *  - per email, wrong guesses are rate limited by a token bucket (GCRA): a
 *    burst of OTP_GUESS_BURST, then one more every OTP_GUESS_INTERVAL_MS. In
 *    any 24 hours at most 10 + 80 = 90 wrong guesses are ever evaluated, so the
 *    chance of hitting a code is at most 90 / 900,000 = 1e-4 per email per day.
 *    Once a burst is spent, the next guess is possible within 18 minutes;
 *  - a correct code is consumed in the same atomic step that verifies it
 *    (consume()), so two concurrent requests cannot both use it;
 *  - codes are compared in constant time (on keyed SHA-256 digests, so length
 *    does not leak either).
 *
 * Trade-off (sends): an attacker with enough IPs can push an address to the
 * 40-a-day ceiling, after which it gets no codes until the oldest of those
 * sends is 24 hours old. The ceiling is what bounds email bombing; reaching it
 * takes 40 emails to the inbox, which the owner sees.
 *
 * Trade-off (guesses): an attacker who keeps spending every guess token as it refills
 * (continuously, for as long as they want the address blocked) can keep codes
 * for that address unusable. A burst attack blocks for at most about 18
 * minutes. None of this locks the account itself: password sign-in and Google
 * or Apple sign-in still work.
 */
export const OTP_CODE_SPACE = 900_000; // 100000..999999
export const OTP_SENDS_PER_WINDOW = 3;
export const OTP_SEND_WINDOW_MS = 15 * 60 * 1000;
export const OTP_SENDS_PER_DAY = 10;
export const OTP_GLOBAL_SENDS_PER_DAY = 30;
/** Hard ceiling per email per 24 hours; nothing goes above it. */
export const OTP_ABSOLUTE_SENDS_PER_DAY = 40;
export const OTP_DAY_MS = 24 * 60 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_GUESS_BURST = 10;
export const OTP_GUESS_INTERVAL_MS = 18 * 60 * 1000;
/** Most wrong guesses evaluated in any 24 hours: the burst plus one per interval. */
export const OTP_MAX_GUESSES_PER_DAY = OTP_GUESS_BURST + Math.floor(OTP_DAY_MS / OTP_GUESS_INTERVAL_MS);

export type OtpCheck = 'OK' | 'MISSING' | 'EXPIRED' | 'MISMATCH' | 'LOCKED' | 'LIMITED';
export type OtpSendCheck = 'OK' | 'RATE_LIMITED';

export function generateOtpCode(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

/** Client IP bucket for send limits: IPv4 as is, IPv6 by /64 (one subscriber's prefix). */
export function ipBucket(ip: unknown): string {
  let v = typeof ip === 'string' ? ip.trim().toLowerCase() : '';
  if (!v) return 'unknown';
  if (v.startsWith('::ffff:') && v.includes('.')) v = v.slice(7);
  if (!v.includes(':')) return v;
  const [head, tail = ''] = v.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = v.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return `${groups.slice(0, 4).map((g) => (g || '0').replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

const prune = (events: number[], now: number) => events.filter((t) => now - t < OTP_DAY_MS);

export class OtpStore {
  constructor(private readonly store: ThrottleStore = authThrottleStore, private readonly scope = 'otp') {}

  /**
   * Call before sending a code (and before looking the account up). Records the
   * send when allowed.
   */
  async reserveSend(key: string, ip?: unknown): Promise<OtpSendCheck> {
    const now = Date.now();
    const ipKey = `${key}\u0000${ipBucket(ip)}`;
    // Check and record both rows in one atomic step (one transaction, both rows locked), so
    // concurrent requests cannot all pass the check before any of them is recorded.
    return this.store.updateMany(
      [
        { scope: `${this.scope}:send-ip`, key: ipKey },
        { scope: `${this.scope}:send`, key },
      ],
      ([perIp, perEmail]): OtpSendCheck => {
        perIp.events = prune(perIp.events, now);
        perEmail.events = prune(perEmail.events, now);
        const recentFromIp = perIp.events.filter((t) => now - t < OTP_SEND_WINDOW_MS).length;
        if (recentFromIp >= OTP_SENDS_PER_WINDOW || perIp.events.length >= OTP_SENDS_PER_DAY) return 'RATE_LIMITED';
        if (perEmail.events.length >= OTP_ABSOLUTE_SENDS_PER_DAY) return 'RATE_LIMITED';
        if (perEmail.events.length >= OTP_GLOBAL_SENDS_PER_DAY && recentFromIp > 0) return 'RATE_LIMITED';
        perIp.events.push(now);
        perEmail.events.push(now);
        return 'OK';
      }
    );
  }

  /** Stores a freshly issued code (as a keyed digest), replacing any earlier one. */
  set(key: string, code: string, ttlMs: number): Promise<void> {
    const now = Date.now();
    return this.store.update(this.scope, key, (s) => {
      s.codeHash = hashOtpCode(code);
      s.codeExpiresAt = now + ttlMs;
      s.failures = 0; // per-code count; the per-email guess budget (lockedUntil) is kept
    });
  }

  /**
   * Verifies a submitted code and, if it is right, consumes it in the same
   * atomic step: of two concurrent requests with the right code only one gets OK.
   * Wrong codes count against this code (OTP_MAX_ATTEMPTS) and the per-email
   * guess budget. In this row "lockedUntil" holds the budget's theoretical arrival
   * time (GCRA): guessing is allowed while it is at most a burst ahead of now.
   */
  consume(key: string, submitted: unknown): Promise<OtpCheck> {
    const now = Date.now();
    const candidate = typeof submitted === 'string' ? submitted.trim() : String(submitted ?? '');
    const candidateHash = Buffer.from(hashOtpCode(candidate), 'hex');
    const tolerance = (OTP_GUESS_BURST - 1) * OTP_GUESS_INTERVAL_MS;
    return this.store.update(this.scope, key, (s): OtpCheck => {
      if (!s.codeHash) return 'MISSING';
      if (now > s.codeExpiresAt) {
        s.codeHash = null;
        s.codeExpiresAt = 0;
        s.failures = 0;
        return 'EXPIRED';
      }
      const tat = Math.max(s.lockedUntil, now);
      if (tat - now > tolerance) return 'LIMITED';

      if (crypto.timingSafeEqual(candidateHash, Buffer.from(s.codeHash, 'hex'))) {
        s.codeHash = null;
        s.codeExpiresAt = 0;
        s.failures = 0;
        if (s.lockedUntil <= now) s.lockedUntil = 0;
        return 'OK';
      }

      s.lockedUntil = tat + OTP_GUESS_INTERVAL_MS;
      s.failures += 1;
      if (s.failures >= OTP_MAX_ATTEMPTS) {
        s.codeHash = null;
        s.codeExpiresAt = 0;
        s.failures = 0;
        return 'LOCKED';
      }
      return 'MISMATCH';
    });
  }

  /** Test helper. */
  async clear(): Promise<void> {
    await this.store.clearScope(this.scope);
    await this.store.clearScope(`${this.scope}:send`);
    await this.store.clearScope(`${this.scope}:send-ip`);
  }
}
