import crypto from 'crypto';
import { authThrottleStore, hashOtpCode, ThrottleState, ThrottleStore } from './authThrottleStore';

/**
 * One-time-code store with per-email throttling.
 *
 * Stored in the "AuthThrottle" table (lib/authThrottleStore.ts): shared by
 * every instance and kept across restarts, so a deploy neither loses a code
 * that was just emailed nor resets the wrong-guess counter. The code itself is
 * kept only as a keyed digest.
 *
 * Rules, all keyed by the normalised email:
 *  - sends: at most OTP_SENDS_PER_WINDOW per 15 minutes and OTP_SENDS_PER_DAY
 *    per 24 hours (checked before any account lookup, so the answer is the same
 *    whether or not the address has an account);
 *  - wrong guesses are counted per email, NOT per code: issuing a new code does
 *    not reset the counter. OTP_MAX_ATTEMPTS wrong guesses lock the email for
 *    OTP_LOCK_MS; a locked email can neither verify nor be sent new codes;
 *  - codes are compared in constant time (on keyed SHA-256 digests, so length
 *    does not leak either).
 *
 * Trade-off: anyone who knows an address can spend its 5 guesses and block its
 * codes for OTP_LOCK_MS (15 minutes, not escalating). That only delays a reset
 * or sign-up; it never locks the account itself, and the sign-in lockout is
 * separate (lib/attemptLimiter.ts). Counting per email, not per code, is what
 * keeps a 6-digit code out of reach of guessing, so the lock stays.
 */
export const OTP_SENDS_PER_WINDOW = 3;
export const OTP_SEND_WINDOW_MS = 15 * 60 * 1000;
export const OTP_SENDS_PER_DAY = 10;
export const OTP_DAY_MS = 24 * 60 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_LOCK_MS = 15 * 60 * 1000;

export type OtpCheck = 'OK' | 'MISSING' | 'EXPIRED' | 'MISMATCH' | 'LOCKED';
export type OtpSendCheck = 'OK' | 'RATE_LIMITED';

export function generateOtpCode(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

/** Clears an expired lock (and its failures) so the address starts from a clean slate. */
function lockActive(s: ThrottleState, now: number): boolean {
  if (s.lockedUntil > now) return true;
  if (s.lockedUntil) {
    s.lockedUntil = 0;
    s.failures = 0;
    s.failuresSince = 0;
  }
  return false;
}

export class OtpStore {
  constructor(private readonly store: ThrottleStore = authThrottleStore, private readonly scope = 'otp') {}

  /**
   * Call before sending a code (and before looking the account up). Records the
   * send when allowed. Returns RATE_LIMITED for over-limit or locked emails.
   */
  reserveSend(key: string): Promise<OtpSendCheck> {
    const now = Date.now();
    return this.store.update(this.scope, key, (s) => {
      if (lockActive(s, now)) return 'RATE_LIMITED';
      s.events = s.events.filter((ts) => now - ts < OTP_DAY_MS);
      const recent = s.events.filter((ts) => now - ts < OTP_SEND_WINDOW_MS).length;
      if (recent >= OTP_SENDS_PER_WINDOW || s.events.length >= OTP_SENDS_PER_DAY) return 'RATE_LIMITED';
      s.events.push(now);
      return 'OK';
    });
  }

  /** Stores a freshly issued code (as a keyed digest). Does NOT touch the failed-attempt counter. */
  set(key: string, code: string, ttlMs: number): Promise<void> {
    const now = Date.now();
    return this.store.update(this.scope, key, (s) => {
      s.codeHash = hashOtpCode(code);
      s.codeExpiresAt = now + ttlMs;
    });
  }

  /** Verifies a submitted code. Does not consume it on success; call delete(). */
  check(key: string, submitted: unknown): Promise<OtpCheck> {
    const now = Date.now();
    const candidate = typeof submitted === 'string' ? submitted.trim() : String(submitted ?? '');
    const candidateHash = Buffer.from(hashOtpCode(candidate), 'hex');
    return this.store.update(this.scope, key, (s): OtpCheck => {
      if (lockActive(s, now)) return 'LOCKED';
      if (!s.codeHash) return 'MISSING';
      if (now > s.codeExpiresAt) {
        s.codeHash = null;
        s.codeExpiresAt = 0;
        return 'EXPIRED';
      }
      if (crypto.timingSafeEqual(candidateHash, Buffer.from(s.codeHash, 'hex'))) return 'OK';

      if (s.failures === 0 || now - s.failuresSince > OTP_LOCK_MS) {
        s.failures = 0;
        s.failuresSince = now;
      }
      s.failures += 1;
      if (s.failures >= OTP_MAX_ATTEMPTS) {
        s.lockedUntil = now + OTP_LOCK_MS;
        s.codeHash = null;
        s.codeExpiresAt = 0;
        return 'LOCKED';
      }
      return 'MISMATCH';
    });
  }

  /** Consumes the code after the protected action succeeded and clears failures. */
  delete(key: string): Promise<void> {
    return this.store.update(this.scope, key, (s) => {
      s.codeHash = null;
      s.codeExpiresAt = 0;
      s.failures = 0;
      s.failuresSince = 0;
      s.lockedUntil = 0;
    });
  }

  /** Test helper. */
  clear(): Promise<void> {
    return this.store.clearScope(this.scope);
  }
}
