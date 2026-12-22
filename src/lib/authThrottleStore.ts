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
/** Same, over several rows at once (states in the order the keys were given). */
export type ThrottleMultiMutator<T> = (states: ThrottleState[]) => T;

export interface ThrottleRowKey {
  scope: string;
  key: string;
}

export interface ThrottleStore {
  update<T>(scope: string, key: string, fn: ThrottleMutator<T>): Promise<T>;
  /** Reads, changes and saves several rows as one atomic step. */
  updateMany<T>(rows: ThrottleRowKey[], fn: ThrottleMultiMutator<T>): Promise<T>;
  /** Test helper: forget everything in one scope. */
  clearScope(scope: string): Promise<void>;
}

const MAX_MEMORY_KEYS = 50_000;
const cloneState = (s: ThrottleState): ThrottleState => ({ ...s, events: [...s.events] });

/** Process-local store: the fallback, and what unit tests with a mocked prisma use. */
export class MemoryThrottleStore implements ThrottleStore {
  private rows = new Map<string, ThrottleState>();

  update<T>(scope: string, key: string, fn: ThrottleMutator<T>): Promise<T> {
    return this.updateMany([{ scope, key }], (states) => fn(states[0]));
  }

  // No await before the mutator runs, so the read-change-save is atomic within this process.
  async updateMany<T>(rows: ThrottleRowKey[], fn: ThrottleMultiMutator<T>): Promise<T> {
    const ids = rows.map((r) => `${r.scope}\u0000${hashThrottleKey(r.key)}`);
    const states = ids.map((id) => {
      const current = this.rows.get(id);
      return current ? cloneState(current) : emptyThrottleState();
    });
    const before = states.map(canonical);
    const result = fn(states);
    states.forEach((state, i) => {
      if (canonical(state) === before[i]) return;
      const id = ids[i];
      this.rows.delete(id); // re-insert so Map order is least recently written first
      if (isEmptyState(state)) return;
      if (this.rows.size >= MAX_MEMORY_KEYS) {
        const oldest = this.rows.keys().next().value;
        if (oldest !== undefined) this.rows.delete(oldest);
      }
      this.rows.set(id, state);
    });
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

  update<T>(scope: string, key: string, fn: ThrottleMutator<T>): Promise<T> {
    return this.updateMany([{ scope, key }], (states) => fn(states[0]));
  }

  async updateMany<T>(rows: ThrottleRowKey[], fn: ThrottleMultiMutator<T>): Promise<T> {
    const keys = rows.map((r) => ({ scope: r.scope, keyHash: hashThrottleKey(r.key) }));
    const now = Date.now();
    const result = await prisma.$transaction(async (tx) => {
      // Serialises every change to these rows across instances, whether or not they exist yet.
      // Locks are always taken in sorted order, so two multi-row updates cannot deadlock.
      const lockNames = Array.from(new Set(keys.map((k) => `${k.scope}:${k.keyHash}`))).sort();
      for (const name of lockNames) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
      }
      const found = await Promise.all(
        keys.map((k) => tx.authThrottle.findUnique({ where: { scope_keyHash: k } }))
      );
      const states: ThrottleState[] = found.map((row) =>
        row
          ? {
              failures: row.failures,
              failuresSince: ms(row.failuresSince),
              lockedUntil: ms(row.lockedUntil),
              lockLevel: row.lockLevel,
              lastLockedAt: ms(row.lastLockedAt),
              events: (row.events ?? []).map((d: Date) => d.getTime()),
              codeHash: row.codeHash,
              codeExpiresAt: ms(row.codeExpiresAt),
            }
          : emptyThrottleState()
      );
      const before = states.map(canonical);
      const out = fn(states);
      for (let i = 0; i < keys.length; i++) {
        const state = states[i];
        if (canonical(state) === before[i]) continue;
        const where = { scope_keyHash: keys[i] };
        if (isEmptyState(state)) {
          if (found[i]) await tx.authThrottle.delete({ where });
          continue;
        }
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
        await tx.authThrottle.upsert({ where, create: { ...keys[i], ...data }, update: data });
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

/**
 * What this process changed in a row while the database was failing (B-102), added to the
 * database's row once it answers again, in place. Rule: under-count, never over-count.
 *  - The delta's failures, and any lock started during the outage, are added only when the
 *    database's current streak began at or before the delta's first failure, so both belong to
 *    one streak. If the database's row has no streak (empty, or cleared by a sign-in or a reset
 *    on another instance) or its streak began later (a fresh streak after such a clear), the
 *    delta's failures and lock are dropped: they may predate the clear.
 *  - Counted events added during the outage are combined with the database's.
 * The one-time code is never touched: a code set during the outage is dropped, and a code
 * consumed on another instance never comes back.
 */
export function addOutageDelta(db: ThrottleState, delta: ThrottleState, firstFailureAt: number = delta.failuresSince): void {
  // firstFailureAt: the delta's first failure. A lock during the outage resets the delta's own
  // failuresSince, so the store remembers it separately.
  const sameStreak = firstFailureAt > 0 && db.failures > 0 && db.failuresSince > 0 && db.failuresSince <= firstFailureAt;
  if (sameStreak) {
    db.failures += delta.failures;
    if (delta.lockedUntil > db.lockedUntil) {
      db.lockedUntil = delta.lockedUntil;
      db.lockLevel = Math.max(db.lockLevel, delta.lockLevel);
      db.lastLockedAt = Math.max(db.lastLockedAt, delta.lastLockedAt);
    }
  }
  if (delta.events.length > 0) db.events = Array.from(new Set([...db.events, ...delta.events])).sort((a, b) => a - b);
}

/** Takes a delta that was added to the database back out of the memory row (what came in meanwhile stays). */
function subtractOutageDelta(mem: ThrottleState, added: ThrottleState): void {
  mem.failures = Math.max(0, mem.failures - added.failures);
  if (mem.failures === 0) mem.failuresSince = 0;
  const gone = new Set(added.events);
  mem.events = mem.events.filter((t) => !gone.has(t));
  if (mem.lockedUntil === added.lockedUntil) {
    mem.lockedUntil = 0;
    mem.lockLevel = 0;
    mem.lastLockedAt = 0;
  }
  if (mem.codeHash === added.codeHash) {
    mem.codeHash = null;
    mem.codeExpiresAt = 0;
  }
}

/**
 * The database store, falling back to process memory when the database cannot be used.
 *
 * During an outage the memory row holds only what changed since the outage began (it starts
 * empty, as before B-102): failures, events and any lock started. When the database answers again,
 * the next update of that row first adds those deltas to the database's row (addOutageDelta), then
 * runs as usual, and the deltas are taken out of memory. So failures split between the database
 * and memory all end up counted in one row (with a database that fails on alternate calls, the
 * 10th failure locks the address, at the latest on the next check that reaches the database),
 * and memory never brings back state another instance cleared.
 */
export class ResilientThrottleStore implements ThrottleStore {
  private lastWarn = 0;
  /**
   * Rows (scope + key digest) with outage deltas in memory, oldest first, each with the time of
   * its first failure during the outage (0 = none yet).
   */
  private readonly outageRows = new Map<string, number>();

  constructor(
    private readonly db: ThrottleStore = new DbThrottleStore(),
    private readonly memory: ThrottleStore = new MemoryThrottleStore()
  ) {}

  private dbUsable(): boolean {
    return typeof (prisma as unknown as { $transaction?: unknown }).$transaction === 'function';
  }

  private rowId(r: ThrottleRowKey): string {
    return `${r.scope}\u0000${hashThrottleKey(r.key)}`;
  }

  update<T>(scope: string, key: string, fn: ThrottleMutator<T>): Promise<T> {
    return this.updateMany([{ scope, key }], (states) => fn(states[0]));
  }

  async updateMany<T>(rows: ThrottleRowKey[], fn: ThrottleMultiMutator<T>): Promise<T> {
    const ids = rows.map((r) => this.rowId(r));
    if (this.dbUsable()) {
      try {
        const outage = ids.map((id) => this.outageRows.has(id));
        // Copies of the outage deltas, read before the database transaction.
        const deltas = outage.some(Boolean) ? await this.memory.updateMany(rows, (states) => states.map(cloneState)) : null;
        const result = await this.db.updateMany(rows, (states) => {
          if (deltas) states.forEach((st, i) => { if (outage[i]) addOutageDelta(st, deltas[i], this.outageRows.get(ids[i]) ?? 0); });
          return fn(states);
        });
        if (deltas) {
          // Committed: take the added deltas out of memory. Anything another request added in
          // the meantime (its database call failed) stays, with its mark.
          const left = await this.memory.updateMany(rows, (states) =>
            states.map((st, i) => {
              if (outage[i]) subtractOutageDelta(st, deltas[i]);
              return isEmptyState(st);
            })
          );
          ids.forEach((id, i) => { if (outage[i] && left[i]) this.outageRows.delete(id); });
        }
        return result;
      } catch (err) {
        const now = Date.now();
        if (now - this.lastWarn > WARN_EVERY_MS) {
          this.lastWarn = now;
          // The error name only: messages can carry connection details.
          console.warn(`[authThrottle] database unavailable (${(err as Error)?.name ?? 'error'}); using in-memory counters for now`);
        }
      }
      const firstFailures: number[] = [];
      const result = await this.memory.updateMany(rows, (states) => {
        const before = states.map((st) => st.failuresSince);
        const r = fn(states);
        // The streak's start, read before fn in case fn locked (a lock resets failuresSince).
        states.forEach((st, i) => { firstFailures[i] = before[i] || st.failuresSince; });
        return r;
      });
      ids.forEach((id, i) => {
        const first = this.outageRows.get(id) || firstFailures[i] || 0;
        this.outageRows.delete(id); // re-insert: oldest first
        this.outageRows.set(id, first);
      });
      while (this.outageRows.size > MAX_MEMORY_KEYS) {
        const oldest = this.outageRows.keys().next().value;
        if (oldest === undefined) break;
        this.outageRows.delete(oldest);
      }
      return result;
    }
    return this.memory.updateMany(rows, fn);
  }

  async clearScope(scope: string): Promise<void> {
    await this.memory.clearScope(scope);
    for (const id of Array.from(this.outageRows.keys())) if (id.startsWith(`${scope}\u0000`)) this.outageRows.delete(id);
    if (this.dbUsable()) await this.db.clearScope(scope).catch(() => {});
  }
}

/** The store the app uses. */
export const authThrottleStore: ThrottleStore = new ResilientThrottleStore();
