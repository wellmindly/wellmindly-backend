/**
 * Small in-memory per-key attempt counters, for the sign-in failure lockout and
 * the counselor forgot-password throttle.
 *
 * LIMITATIONS (same as lib/otpStore.ts, accepted for the single instance): state
 * lives in process memory, so it resets on restart or deploy and is not shared
 * between instances. A durable, shared lockout needs a table or Redis.
 *
 * Keys are normalised emails, whether or not the account exists, so the answer
 * never says which addresses have accounts.
 */
const MAX_TRACKED_KEYS = 50_000;

export class AttemptLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly maxAttempts: number,
    private readonly windowMs: number
  ) {}

  private recent(key: string, now: number): number[] {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }

  /** Seconds until another attempt is allowed; 0 when it is allowed now. */
  retryAfterSeconds(key: string, now = Date.now()): number {
    const list = this.recent(key, now);
    if (list.length < this.maxAttempts) return 0;
    return Math.max(1, Math.ceil((list[0] + this.windowMs - now) / 1000));
  }

  /** Records one attempt (a failure, or a request being served). */
  record(key: string, now = Date.now()): void {
    if (this.hits.size >= MAX_TRACKED_KEYS) this.sweep(now);
    if (this.hits.size >= MAX_TRACKED_KEYS) {
      const oldest = this.hits.keys().next().value;
      if (oldest !== undefined) this.hits.delete(oldest);
    }
    const list = this.recent(key, now);
    list.push(now);
    this.hits.set(key, list);
  }

  clear(key: string): void {
    this.hits.delete(key);
  }

  reset(): void {
    this.hits.clear();
  }

  private sweep(now: number): void {
    for (const k of Array.from(this.hits.keys())) this.recent(k, now);
  }
}

/** 10 failed sign-ins per email per 15 minutes, across the student, admin, university and counselor logins. */
export const LOGIN_MAX_FAILURES = 10;
export const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
export const loginFailures = new AttemptLimiter(LOGIN_MAX_FAILURES, LOGIN_FAILURE_WINDOW_MS);

/** 3 counselor reset links per email per 15 minutes. */
export const COUNSELOR_RESET_MAX = 3;
export const COUNSELOR_RESET_WINDOW_MS = 15 * 60 * 1000;
export const counselorResetRequests = new AttemptLimiter(COUNSELOR_RESET_MAX, COUNSELOR_RESET_WINDOW_MS);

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
