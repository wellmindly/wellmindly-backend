import { authThrottleStore, ThrottleStore, type ThrottleState } from './authThrottleStore';

/**
 * Per-address attempt counters: the sign-in failure lockout and the counselor
 * forgot-password throttle.
 *
 * Stored in the "AuthThrottle" table (lib/authThrottleStore.ts), so they are
 * shared by every instance and survive restarts and deploys. Keys are
 * normalised emails, whether or not the account exists, so the answer never
 * says which addresses have accounts.
 */

/** Sliding window: at most maxAttempts events per windowMs for one key. */
export class AttemptLimiter {
  constructor(
    private readonly scope: string,
    private readonly maxAttempts: number,
    private readonly windowMs: number,
    private readonly store: ThrottleStore = authThrottleStore
  ) {}

  /** Seconds until another attempt is allowed; 0 when it is allowed now. */
  retryAfterSeconds(key: string, now = Date.now()): Promise<number> {
    return this.store.update(this.scope, key, (s) => {
      s.events = s.events.filter((t) => now - t < this.windowMs);
      if (s.events.length < this.maxAttempts) return 0;
      return Math.max(1, Math.ceil((s.events[0] + this.windowMs - now) / 1000));
    });
  }

  /** Records one attempt (a request being served). */
  record(key: string, now = Date.now()): Promise<void> {
    return this.store.update(this.scope, key, (s) => {
      s.events = s.events.filter((t) => now - t < this.windowMs);
      s.events.push(now);
    });
  }

  clear(key: string): Promise<void> {
    return this.store.update(this.scope, key, (s) => {
      s.events = [];
    });
  }

  /** Test helper. */
  reset(): Promise<void> {
    return this.store.clearScope(this.scope);
  }
}

/**
 * Sign-in lockout, per account (normalised email), across the student, admin,
 * university and counselor logins.
 *
 * LOGIN_MAX_FAILURES wrong passwords within LOGIN_FAILURE_WINDOW_MS lock the
 * address. Locks are short and escalate while failures keep coming: 5, then
 * 15, then 30 minutes (the cap). The escalation is forgotten 24 hours after the
 * last lock began, on a successful sign-in, and on a password reset.
 *
 * Trade-off: the counter is keyed by account, not by IP, so spreading guesses
 * over many IPs does not help an attacker; the cost is that anyone who knows an
 * address can lock it. That is why locks are short and capped, why the lock is
 * not counted against the password-reset paths (the emailed code on
 * /api/auth/forgot-password + /reset-password, and the counselor reset link),
 * and why a completed reset clears the lock at once: the owner of the mailbox
 * can always get back in. Worst case for a determined attacker: 10 guesses per
 * 30 minutes per account, about 480 a day.
 */
export const LOGIN_MAX_FAILURES = 10;
export const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_LOCK_STEPS_MS = [5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000];
export const LOGIN_LOCK_MEMORY_MS = 24 * 60 * 60 * 1000;

/** Starts a lock (escalating while locks keep coming) and ends the streak. Returns the lock length in ms. */
function startLock(s: ThrottleState, now: number): number {
  const escalate = s.lockLevel > 0 && now - s.lastLockedAt < LOGIN_LOCK_MEMORY_MS;
  s.lockLevel = escalate ? s.lockLevel + 1 : 1;
  s.lastLockedAt = now;
  const lockMs = LOGIN_LOCK_STEPS_MS[Math.min(s.lockLevel, LOGIN_LOCK_STEPS_MS.length) - 1];
  s.lockedUntil = now + lockMs;
  s.failures = 0;
  s.failuresSince = 0;
  return lockMs;
}

export class LoginLockout {
  constructor(private readonly store: ThrottleStore = authThrottleStore, private readonly scope = 'login') {}

  /** Seconds the address stays locked; 0 when sign-in may be tried now. */
  retryAfterSeconds(key: string, now = Date.now()): Promise<number> {
    return this.store.update(this.scope, key, (s) => {
      if (s.lockedUntil > now) return Math.max(1, Math.ceil((s.lockedUntil - now) / 1000));
      if (s.lockedUntil) s.lockedUntil = 0;
      if (s.lockLevel && now - s.lastLockedAt >= LOGIN_LOCK_MEMORY_MS) {
        s.lockLevel = 0;
        s.lastLockedAt = 0;
      }
      // A streak can reach the limit without a lock when failures counted during a database
      // outage are added back on recovery (ResilientThrottleStore, B-102): lock now.
      if (s.failures >= LOGIN_MAX_FAILURES && now - s.failuresSince < LOGIN_FAILURE_WINDOW_MS) {
        return Math.ceil(startLock(s, now) / 1000);
      }
      return 0;
    });
  }

  /** Records a wrong password. Returns the seconds of a lock this failure started (0 if none). */
  recordFailure(key: string, now = Date.now()): Promise<number> {
    return this.store.update(this.scope, key, (s) => {
      if (s.lockedUntil > now) return Math.max(1, Math.ceil((s.lockedUntil - now) / 1000));
      s.lockedUntil = 0;
      if (s.failures === 0 || now - s.failuresSince >= LOGIN_FAILURE_WINDOW_MS) {
        s.failures = 0;
        s.failuresSince = now;
      }
      s.failures += 1;
      if (s.failures < LOGIN_MAX_FAILURES) return 0;
      return Math.ceil(startLock(s, now) / 1000);
    });
  }

  /** Successful sign-in or password reset: forget failures, any lock and the escalation. */
  clear(key: string): Promise<void> {
    return this.store.update(this.scope, key, (s) => {
      Object.assign(s, { failures: 0, failuresSince: 0, lockedUntil: 0, lockLevel: 0, lastLockedAt: 0 });
    });
  }

  /** Test helper. */
  reset(): Promise<void> {
    return this.store.clearScope(this.scope);
  }
}

export const loginFailures = new LoginLockout();

/** 3 counselor reset links per email per 15 minutes. */
export const COUNSELOR_RESET_MAX = 3;
export const COUNSELOR_RESET_WINDOW_MS = 15 * 60 * 1000;
export const counselorResetRequests = new AttemptLimiter('counselor_reset', COUNSELOR_RESET_MAX, COUNSELOR_RESET_WINDOW_MS);

const LOGIN_BLOCKED_MESSAGE = 'Too many failed sign-in attempts. Please try again in a few minutes, or reset your password.';
export { LOGIN_BLOCKED_MESSAGE };

/** Normalised key for an email-ish value; null when it is not a string. */
export function emailKey(email: unknown): string | null {
  return typeof email === 'string' ? email.toLowerCase().trim().slice(0, 254) : null;
}

/** Dummy bcrypt hash (cost 10, like real ones) so an unknown email costs the same time as a wrong password. */
let dummyHash: string | null = null;
export async function burnPasswordCheck(bcrypt: { hash(s: string, r: number): Promise<string>; compare(s: string, h: string): Promise<boolean> }, password: unknown): Promise<void> {
  if (!dummyHash) dummyHash = await bcrypt.hash('not-a-real-password', 10);
  await bcrypt.compare(typeof password === 'string' ? password : '', dummyHash);
}
