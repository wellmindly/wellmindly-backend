import { describe, it, expect, afterAll, vi, beforeEach } from 'vitest';
import prisma from '../lib/prisma';
import { LoginLockout, LOGIN_MAX_FAILURES } from '../lib/attemptLimiter';
import { OtpStore } from '../lib/otpStore';
import {
  DbThrottleStore,
  MemoryThrottleStore,
  ResilientThrottleStore,
  ThrottleStore,
  ThrottleRowKey,
  ThrottleMultiMutator,
  ThrottleMutator,
} from '../lib/authThrottleStore';

// B-102: a database that fails now and then. Failures handled by the database and by the
// in-memory fallback used to be counted separately, so 10 wrong passwords split 5 + 5 never
// locked the address. ResilientThrottleStore now mirrors rows in memory and merges the rows it
// changed during an outage back into the database's row on the next successful call.

/** Wraps a store and makes chosen calls fail, like a database connection that comes and goes. */
class FlakyStore implements ThrottleStore {
  calls = 0;
  constructor(private readonly inner: ThrottleStore, private readonly failOn: (call: number) => boolean) {}
  update<T>(scope: string, key: string, fn: ThrottleMutator<T>): Promise<T> {
    return this.updateMany([{ scope, key }], (states) => fn(states[0]));
  }
  async updateMany<T>(rows: ThrottleRowKey[], fn: ThrottleMultiMutator<T>): Promise<T> {
    const n = ++this.calls;
    if (this.failOn(n)) throw Object.assign(new Error('Transaction API error'), { name: 'PrismaClientKnownRequestError' });
    return this.inner.updateMany(rows, fn);
  }
  clearScope(scope: string): Promise<void> {
    return this.inner.clearScope(scope);
  }
}

const even = (n: number) => n % 2 === 0;
const odd = (n: number) => n % 2 === 1;
const EMAIL = 'outage@example.test';

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

describe('sign-in lockout while the database fails on alternate calls (B-102)', () => {
  for (const [name, failOn] of [['every second call', even], ['every first call', odd]] as const) {
    it(`10 wrong passwords lock the address when the database fails ${name}`, async () => {
      const db = new MemoryThrottleStore(); // stands in for the shared table
      const l = new LoginLockout(new ResilientThrottleStore(new FlakyStore(db, failOn), new MemoryThrottleStore()), 'b102');
      const t0 = Date.now();
      const locks: number[] = [];
      for (let i = 0; i < LOGIN_MAX_FAILURES; i++) locks.push(await l.recordFailure(EMAIL, t0 + i));
      expect(locks.slice(0, -1).every((x) => x === 0)).toBe(true);
      expect(locks[LOGIN_MAX_FAILURES - 1]).toBeGreaterThan(0); // the 10th failure starts the lock
      // Locked whichever way the next two checks go (one reaches the database, one does not).
      expect(await l.retryAfterSeconds(EMAIL, t0 + 20)).toBeGreaterThan(0);
      expect(await l.retryAfterSeconds(EMAIL, t0 + 21)).toBeGreaterThan(0);
    });
  }

  it('a lock started during an outage is in the database once it answers again', async () => {
    const db = new MemoryThrottleStore();
    let down = false;
    const store = new ResilientThrottleStore(new FlakyStore(db, () => down), new MemoryThrottleStore());
    const l = new LoginLockout(store, 'b102');
    const t0 = Date.now();
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await l.recordFailure(EMAIL, t0 + i); // 9, in the database
    down = true;
    expect(await l.recordFailure(EMAIL, t0 + 10)).toBeGreaterThan(0); // the 10th, in memory, locks
    down = false;
    expect(await l.retryAfterSeconds(EMAIL, t0 + 11)).toBeGreaterThan(0);
    // The database row itself now holds the lock: another instance (no shared memory) sees it.
    const other = new LoginLockout(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102');
    expect(await other.retryAfterSeconds(EMAIL, t0 + 12)).toBeGreaterThan(0);
  });

  it('never locks more than intended: a successful sign-in on another instance is not undone by stale memory', async () => {
    const db = new MemoryThrottleStore();
    const a = new LoginLockout(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102');
    const b = new LoginLockout(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102');
    const t0 = Date.now();
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await a.recordFailure(EMAIL, t0 + i); // 9 on A
    await b.clear(EMAIL); // the owner signs in on B
    expect(await a.recordFailure(EMAIL, t0 + 20)).toBe(0); // 1 new failure, not 10
    expect(await a.retryAfterSeconds(EMAIL, t0 + 21)).toBe(0);
  });

  it('a successful sign-in once the database is back clears the outage failures too', async () => {
    const db = new MemoryThrottleStore();
    let down = false;
    const l = new LoginLockout(new ResilientThrottleStore(new FlakyStore(db, () => down), new MemoryThrottleStore()), 'b102');
    const t0 = Date.now();
    down = true;
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await l.recordFailure(EMAIL, t0 + i); // 9 in memory
    down = false;
    await l.clear(EMAIL);
    down = true; // memory was cleared too, so the next outage starts from zero
    expect(await l.recordFailure(EMAIL, t0 + 20)).toBe(0);
    down = false;
    expect(await l.recordFailure(EMAIL, t0 + 21)).toBe(0);
    expect(await l.retryAfterSeconds(EMAIL, t0 + 22)).toBe(0);
  });

  it('a one-time code consumed on another instance does not come back from memory', async () => {
    const db = new MemoryThrottleStore();
    let down = false;
    const a = new OtpStore(new ResilientThrottleStore(new FlakyStore(db, () => down), new MemoryThrottleStore()), 'b102otp');
    const b = new OtpStore(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102otp');
    await a.set(EMAIL, '246810', 5 * 60 * 1000); // database and A's memory
    down = true;
    expect(await a.consume(EMAIL, '000000')).toBe('MISMATCH'); // outage change on A's copy
    down = false;
    expect(await b.consume(EMAIL, '246810')).toBe('OK'); // consumed on B
    expect(await a.consume(EMAIL, '246810')).toBe('MISSING'); // A merges counts, never the code
  });
});

describe('the same with the real database table', () => {
  const scope = `test_b102_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  afterAll(async () => {
    await prisma.authThrottle.deleteMany({ where: { scope } });
  });

  it('10 wrong passwords split between the table and memory lock the address', async () => {
    const l = new LoginLockout(new ResilientThrottleStore(new FlakyStore(new DbThrottleStore(), even), new MemoryThrottleStore()), scope);
    const t0 = Date.now();
    let lock = 0;
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) lock = await l.recordFailure(EMAIL, t0 + i);
    expect(lock).toBeGreaterThan(0);
    // The 10th call was an outage call; the next one reaches the table and writes the lock there.
    expect(await l.retryAfterSeconds(EMAIL, t0 + 20)).toBeGreaterThan(0);
    const row = await prisma.authThrottle.findFirst({ where: { scope } });
    expect(row?.lockedUntil?.getTime() ?? 0).toBeGreaterThan(t0 + 20);
  });
});
