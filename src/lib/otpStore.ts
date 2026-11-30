import crypto from 'crypto';

/**
 * In-memory one-time-code store with per-email throttling.
 *
 * LIMITATIONS (accepted for the current single t3.micro instance): state lives
 * in process memory, so it resets on restart/deploy and is not shared between
 * instances. Running more than one instance needs this moved to the database
 * or Redis, otherwise each instance enforces its own limits.
 *
 * Rules, all keyed by the normalised email:
 *  - sends: at most OTP_SENDS_PER_WINDOW per 15 minutes and OTP_SENDS_PER_DAY
 *    per 24 hours (checked before any account lookup, so the answer is the same
 *    whether or not the address has an account);
 *  - wrong guesses are counted per email, NOT per code: issuing a new code does
 *    not reset the counter. OTP_MAX_ATTEMPTS wrong guesses lock the email for
 *    OTP_LOCK_MS; a locked email can neither verify nor be sent new codes;
 *  - codes are compared in constant time (on SHA-256 digests, so length does
 *    not leak either).
 */
export const OTP_SENDS_PER_WINDOW = 3;
export const OTP_SEND_WINDOW_MS = 15 * 60 * 1000;
export const OTP_SENDS_PER_DAY = 10;
export const OTP_DAY_MS = 24 * 60 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_LOCK_MS = 15 * 60 * 1000;
const MAX_TRACKED_EMAILS = 50_000;

export type OtpCheck = 'OK' | 'MISSING' | 'EXPIRED' | 'MISMATCH' | 'LOCKED';
export type OtpSendCheck = 'OK' | 'RATE_LIMITED';

interface Code {
  code: string;
  expiresAt: number;
}

interface Tracking {
  sends: number[]; // timestamps of sends in the last 24h
  failures: number; // wrong guesses since the last success/unlock
  failuresSince: number; // when the current failure streak began
  lockedUntil: number;
}

const digest = (s: string) => crypto.createHash('sha256').update(s).digest();

export function generateOtpCode(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

export class OtpStore {
  private codes = new Map<string, Code>();
  private tracking = new Map<string, Tracking>();

  private track(key: string): Tracking {
    let t = this.tracking.get(key);
    if (!t) {
      this.sweep();
      t = { sends: [], failures: 0, failuresSince: 0, lockedUntil: 0 };
      this.tracking.set(key, t);
    }
    return t;
  }

  private sweep(): void {
    if (this.tracking.size < MAX_TRACKED_EMAILS) return;
    const now = Date.now();
    for (const [k, t] of this.tracking) {
      const idle = t.lockedUntil <= now && now - t.failuresSince > OTP_LOCK_MS &&
        t.sends.every((ts) => now - ts > OTP_DAY_MS);
      if (idle) {
        this.tracking.delete(k);
        this.codes.delete(k);
      }
    }
    if (this.tracking.size >= MAX_TRACKED_EMAILS) {
      const oldest = this.tracking.keys().next().value;
      if (oldest !== undefined) {
        this.tracking.delete(oldest);
        this.codes.delete(oldest);
      }
    }
  }

  private isLocked(t: Tracking, now: number): boolean {
    if (t.lockedUntil > now) return true;
    if (t.lockedUntil) {
      // Lock has run out: start from a clean slate.
      t.lockedUntil = 0;
      t.failures = 0;
    }
    return false;
  }

  /**
   * Call before sending a code (and before looking the account up). Records the
   * send when allowed. Returns RATE_LIMITED for over-limit or locked emails.
   */
  reserveSend(key: string): OtpSendCheck {
    const now = Date.now();
    const t = this.track(key);
    if (this.isLocked(t, now)) return 'RATE_LIMITED';
    t.sends = t.sends.filter((ts) => now - ts < OTP_DAY_MS);
    const recent = t.sends.filter((ts) => now - ts < OTP_SEND_WINDOW_MS).length;
    if (recent >= OTP_SENDS_PER_WINDOW || t.sends.length >= OTP_SENDS_PER_DAY) return 'RATE_LIMITED';
    t.sends.push(now);
    return 'OK';
  }

  /** Stores a freshly issued code. Does NOT touch the failed-attempt counter. */
  set(key: string, code: string, ttlMs: number): void {
    this.codes.set(key, { code, expiresAt: Date.now() + ttlMs });
  }

  /** Verifies a submitted code. Does not consume it on success; call delete(). */
  check(key: string, submitted: unknown): OtpCheck {
    const now = Date.now();
    const t = this.tracking.get(key);
    if (t && this.isLocked(t, now)) return 'LOCKED';

    const entry = this.codes.get(key);
    if (!entry) return 'MISSING';
    if (now > entry.expiresAt) {
      this.codes.delete(key);
      return 'EXPIRED';
    }

    const candidate = typeof submitted === 'string' ? submitted.trim() : String(submitted ?? '');
    if (crypto.timingSafeEqual(digest(candidate), digest(entry.code))) return 'OK';

    const tr = this.track(key);
    if (tr.failures === 0 || now - tr.failuresSince > OTP_LOCK_MS) {
      tr.failures = 0;
      tr.failuresSince = now;
    }
    tr.failures += 1;
    if (tr.failures >= OTP_MAX_ATTEMPTS) {
      tr.lockedUntil = now + OTP_LOCK_MS;
      this.codes.delete(key);
      return 'LOCKED';
    }
    return 'MISMATCH';
  }

  /** Consumes the code after the protected action succeeded and clears failures. */
  delete(key: string): void {
    this.codes.delete(key);
    const t = this.tracking.get(key);
    if (t) {
      t.failures = 0;
      t.lockedUntil = 0;
    }
  }

  /** Test helper. */
  clear(): void {
    this.codes.clear();
    this.tracking.clear();
  }
}
