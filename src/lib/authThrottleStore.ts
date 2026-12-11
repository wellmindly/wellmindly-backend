import crypto from 'crypto';
import prisma from './prisma';
import { env } from '../config/env';

/**
 * Storage for the sign-in lockout (lib/attemptLimiter.ts), the one-time-code
 * throttle (lib/otpStore.ts) and the counselor reset-link throttle.
 *
 * Production uses the "AuthThrottle" table, so the counters are shared by every
 * instance and survive restarts and deploys. Each change runs in a transaction
 * holding a Postgres advisory lock on (scope, key), so two instances (or two
 * requests) updating one address are serialised and no failure is lost.
 *
 * If the database cannot be used (the table is not migrated yet, the database
 * is down, or a unit test mocks prisma without $transaction) the same logic
 * runs against an in-process map instead: the behaviour this replaced, never a
 * fail-open. A warning is logged at most once a minute.
 *
 * Keys are normalised emails. They are stored as an HMAC (key derived from JWT_SECRET),
 * so the table holds no email addresses; unknown addresses get rows exactly like
 * real ones, so it does not say who has an account either.
 */

export interface ThrottleState {
  /** Wrong passwords / codes in the current streak. */
  failures: number;
  /** When the current failure streak began (ms epoch, 0 = none). */
  failuresSince: number;
  /** Locked until this time (ms epoch, 0 = not locked). */
  lockedUntil: number;
  /** How many locks in a row (escalation), 0 = none. */
  lockLevel: number;
  /** When the last lock began (ms epoch, 0 = never). */
  lastLockedAt: number;
  /** Timestamps of counted events (code sends, reset-link requests), ms epoch. */
  events: number[];
  /** HMAC of the current one-time code, or null. */
  codeHash: string | null;
  codeExpiresAt: number;
}

export const emptyThrottleState = (): ThrottleState => ({
  failures: 0,
  failuresSince: 0,
  lockedUntil: 0,
  lockLevel: 0,
  lastLockedAt: 0,
  events: [],
  codeHash: null,
  codeExpiresAt: 0,
});

/** True when the row carries nothing worth keeping, so it can be deleted. */
export function isEmptyState(s: ThrottleState): boolean {
  return s.failures === 0 && s.lockedUntil === 0 && s.lockLevel === 0 && s.events.length === 0 && !s.codeHash;
}

/** Normalised form of an empty state, so "unchanged" compares equal however the fields were zeroed. */
function canonical(s: ThrottleState): string {
  return isEmptyState(s) ? '' : JSON.stringify(s);
}

/**
 * A key used only here, derived from JWT_SECRET, so throttle digests never share a key with JWT
 * signing. Rotating JWT_SECRET still changes it, which resets every counter and voids codes
 * in flight (people request a new code).
 */
let derivedKey: Buffer | null = null;
function throttleKey(): Buffer {
  if (!derivedKey) derivedKey = crypto.createHmac('sha256', env.JWT_SECRET).update('auth-throttle-v1').digest();
  return derivedKey;
}

export function hashThrottleKey(key: string): string {
  return crypto.createHmac('sha256', throttleKey()).update(`key:${key}`).digest('hex');
}

/** Keyed digest of a one-time code (constant length, so comparing it leaks nothing). */
export function hashOtpCode(code: string): string {
  return crypto.createHmac('sha256', throttleKey()).update(`otp-code:${code}`).digest('hex');
}

/**
 * The mutator gets a private copy of the current state, may change it, and
 * returns a result. The store saves the copy if it changed (deleting the row
 * when it is empty). Mutators must be synchronous and must not throw.
 */
export type ThrottleMutator<T> = (state: ThrottleState) => T;

export interface ThrottleStore {
  update<T>(scope: string, key: string, fn: ThrottleMutator<T>): Promise<T>;
  /** Test helper: forget everything in one scope. */
  clearScope(scope: string): Promise<void>;
}

const MAX_MEMORY_KEYS = 50_000;

/** Process-local store: the fallback, and what unit tests with a mocked prisma use. */
export class MemoryThrottleStore implements ThrottleStore {
  private rows = new Map<string, ThrottleState>();

  async update<T>(scope: string, key: string, fn: ThrottleMutator<T>): Promise<T> {
    const id = `${scope}\u0000${hashThrottleKey(key)}`;
    const current = this.rows.get(id);
    const state: ThrottleState = current ? { ...current, events: [...current.events] } : emptyThrottleState();
    const before = canonical(state);
    const result = fn(state);
    if (canonical(state) !== before) {
      if (isEmptyState(state)) {
        this.rows.delete(id);
      } else {
        this.rows.delete(id); // re-insert so Map order is least recently written first
        if (this.rows.size >= MAX_MEMORY_KEYS) {
          const oldest = this.rows.keys().next().value;
          if (oldest !== undefined) this.rows.delete(oldest);
        }
        this.rows.set(id, state);
      }
    }
    return result;
  }

  async clearScope(scope: string): Promise<void> {
    for (const id of Array.from(this.rows.keys())) if (id.startsWith(`${scope}\u0000`)) this.rows.delete(id);
  }
}

const ms = (d: Date | null | undefined): number => (d ? d.getTime() : 0);
const date = (n: number): Date | null => (n ? new Date(n) : null);

/** Rows untouched this long are swept (longer than every window and the escalation memory). */
export const THROTTLE_ROW_TTL_MS = 48 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 60 * 1000;

/** The "AuthThrottle" table. Throws on any database error. */
export class DbThrottleStore implements ThrottleStore {
  private lastSweep = 0;

  async update<T>(scope: string, key: string, fn: ThrottleMutator<T>): Promise<T> {
    const keyHash = hashThrottleKey(key);
    const now = Date.now();
    const result = await prisma.$transaction(async (tx) => {
      // Serialises every change to this (scope, key) across instances, whether or not the row exists yet.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${scope}:${keyHash}`}, 0))`;
      const row = await tx.authThrottle.findUnique({ where: { scope_keyHash: { scope, keyHash } } });
      const state: ThrottleState = row
        ? {
            failures: row.failures,
            failuresSince: ms(row.failuresSince),
            lockedUntil: ms(row.lockedUntil),
            lockLevel: row.lockLevel,
            lastLockedAt: ms(row.lastLockedAt),
            events: (row.events ?? []).map((d) => d.getTime()),
            codeHash: row.codeHash,
            codeExpiresAt: ms(row.codeExpiresAt),
          }
        : emptyThrottleState();
      const before = canonical(state);
      const out = fn(state);
      if (canonical(state) !== before) {
        if (isEmptyState(state)) {
          if (row) await tx.authThrottle.delete({ where: { scope_keyHash: { scope, keyHash } } });
        } else {
          const data = {
            failures: state.failures,
            failuresSince: date(state.failuresSince),
            lockedUntil: date(state.lockedUntil),
            lockLevel: state.lockLevel,
            lastLockedAt: date(state.lastLockedAt),
            events: state.events.map((t) => new Date(t)),
            codeHash: state.codeHash,
            codeExpiresAt: date(state.codeExpiresAt),
            updatedAt: new Date(now),
          };
          await tx.authThrottle.upsert({
            where: { scope_keyHash: { scope, keyHash } },
            create: { scope, keyHash, ...data },
            update: data,
          });
        }
      }
      return out;
    });
    this.maybeSweep(now);
    return result;
  }

  /** Deletes rows nobody has touched for 48 hours (and that are not locked), at most hourly per process. */
  private maybeSweep(now: number): void {
    if (now - this.lastSweep < SWEEP_EVERY_MS) return;
    this.lastSweep = now;
    const cutoff = new Date(now - THROTTLE_ROW_TTL_MS);
    prisma.authThrottle
      .deleteMany({
        where: { updatedAt: { lt: cutoff }, OR: [{ lockedUntil: null }, { lockedUntil: { lt: new Date(now) } }] },
      })
      .catch(() => { /* best effort; the next sweep retries */ });
  }

  async clearScope(scope: string): Promise<void> {
    await prisma.authThrottle.deleteMany({ where: { scope } });
  }
}

const WARN_EVERY_MS = 60_000;

/** The database store, falling back to process memory when the database cannot be used. */
export class ResilientThrottleStore implements ThrottleStore {
  private lastWarn = 0;

  constructor(
    private readonly db: ThrottleStore = new DbThrottleStore(),
    private readonly memory: ThrottleStore = new MemoryThrottleStore()
  ) {}

  private dbUsable(): boolean {
    return typeof (prisma as unknown as { $transaction?: unknown }).$transaction === 'function';
  }

  async update<T>(scope: string, key: string, fn: ThrottleMutator<T>): Promise<T> {
    if (this.dbUsable()) {
      try {
        return await this.db.update(scope, key, fn);
      } catch (err) {
        const now = Date.now();
        if (now - this.lastWarn > WARN_EVERY_MS) {
          this.lastWarn = now;
          // The error name only: messages can carry connection details.
          console.warn(`[authThrottle] database unavailable (${(err as Error)?.name ?? 'error'}); using in-memory counters for now`);
        }
      }
    }
    return this.memory.update(scope, key, fn);
  }

  async clearScope(scope: string): Promise<void> {
    await this.memory.clearScope(scope);
    if (this.dbUsable()) await this.db.clearScope(scope).catch(() => {});
  }
}

/** The store the app uses. */
export const authThrottleStore: ThrottleStore = new ResilientThrottleStore();
