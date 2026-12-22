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
// locked the address. ResilientThrottleStore now keeps only what changed during an outage and
// adds it to the database's row on the next successful call (never the one-time code).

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
  it('failures split between the table and memory lock the address; a first failure the table never saw is dropped', async () => {
    const db = new MemoryThrottleStore(); // stands in for the shared table
    const l = new LoginLockout(new ResilientThrottleStore(new FlakyStore(db, odd), new MemoryThrottleStore()), 'b102');
    const t0 = Date.now();
    const locks: number[] = [];
    for (let i = 0; i < LOGIN_MAX_FAILURES + 2; i++) locks.push(await l.recordFailure(EMAIL, t0 + i));
    // The 1st failure (an outage call) meets an empty table row, so it is dropped (under-count,
    // never over-count); every later outage failure continues the table's streak and is added.
    expect(locks.slice(0, LOGIN_MAX_FAILURES).every((x) => x === 0)).toBe(true);
    expect(locks[LOGIN_MAX_FAILURES + 1]).toBeGreaterThan(0);
  });

  it('when the 10th failure falls in the outage, the next check that reaches the database locks', async () => {
    const db = new MemoryThrottleStore();
    const l = new LoginLockout(new ResilientThrottleStore(new FlakyStore(db, even), new MemoryThrottleStore()), 'b102');
    const t0 = Date.now();
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) await l.recordFailure(EMAIL, t0 + i); // calls 1-10; 10 is an outage call
    expect(await l.retryAfterSeconds(EMAIL, t0 + 20)).toBeGreaterThan(0); // call 11 reaches the database
    // The table holds the lock: another instance (no shared memory) sees it.
    const other = new LoginLockout(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102');
    expect(await other.retryAfterSeconds(EMAIL, t0 + 21)).toBeGreaterThan(0);
  });

  it('a lock started during an outage over an empty table row is not written back (under-count by design)', async () => {
    // Without a schema change an empty row cannot tell "never written" from "cleared by a sign-in
    // on another instance" (probe (c)), so the lock is dropped rather than risk an over-lock.
    const db = new MemoryThrottleStore();
    let down = true;
    const l = new LoginLockout(new ResilientThrottleStore(new FlakyStore(db, () => down), new MemoryThrottleStore()), 'b102');
    const t0 = Date.now();
    let lock = 0;
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) lock = await l.recordFailure(EMAIL, t0 + i);
    expect(lock).toBeGreaterThan(0); // locked in memory during the outage
    down = false;
    expect(await l.retryAfterSeconds(EMAIL, t0 + 20)).toBe(0);
  });

  it('a lock started during an outage is written back when it continues the table\'s streak', async () => {
    const db = new MemoryThrottleStore();
    let down = false;
    const l = new LoginLockout(new ResilientThrottleStore(new FlakyStore(db, () => down), new MemoryThrottleStore()), 'b102');
    const t0 = Date.now();
    await l.recordFailure(EMAIL, t0); // 1 in the table
    down = true;
    let lock = 0;
    for (let i = 1; i < LOGIN_MAX_FAILURES; i++) lock = await l.recordFailure(EMAIL, t0 + i); // 9 in memory
    expect(lock).toBe(0); // memory alone holds 9
    expect(await l.recordFailure(EMAIL, t0 + 10)).toBeGreaterThan(0); // 10 in memory: locked there
    down = false;
    expect(await l.retryAfterSeconds(EMAIL, t0 + 20)).toBeGreaterThan(0);
    const other = new LoginLockout(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102');
    expect(await other.retryAfterSeconds(EMAIL, t0 + 21)).toBeGreaterThan(0);
  });

  it('review repro: one typo during an outage after a sign-in on another instance does not lock, before or after recovery', async () => {
    const db = new MemoryThrottleStore();
    let down = false;
    const a = new LoginLockout(new ResilientThrottleStore(new FlakyStore(db, () => down), new MemoryThrottleStore()), 'b102');
    const b = new LoginLockout(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102');
    const t0 = Date.now();
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await a.recordFailure(EMAIL, t0 + i); // 9 on A, in the table
    await b.clear(EMAIL); // the owner signs in on B
    down = true;
    expect(await a.recordFailure(EMAIL, t0 + 20)).toBe(0); // one typo on A during the outage
    expect(await a.retryAfterSeconds(EMAIL, t0 + 21)).toBe(0);
    down = false;
    expect(await a.retryAfterSeconds(EMAIL, t0 + 22)).toBe(0); // recovery adds 1 failure, no lock
    expect(await b.retryAfterSeconds(EMAIL, t0 + 23)).toBe(0); // and the table holds no lock
  });

  // Third review round: outage deltas recorded on A before a sign-in on B must not be added
  // afterwards. main answers 0 in all three.
  it('probe (a): 9 typos on A in an outage, a sign-in on B, A recovers: the next typo does not lock', async () => {
    const db = new MemoryThrottleStore();
    let down = true;
    const a = new LoginLockout(new ResilientThrottleStore(new FlakyStore(db, () => down), new MemoryThrottleStore()), 'b102');
    const b = new LoginLockout(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102');
    const t0 = Date.now();
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await a.recordFailure(EMAIL, t0 + i); // 9 in A's memory
    await b.clear(EMAIL); // the owner signs in on B
    down = false;
    expect(await a.recordFailure(EMAIL, t0 + 20)).toBe(0);
    expect(await a.retryAfterSeconds(EMAIL, t0 + 21)).toBe(0);
    expect(await b.retryAfterSeconds(EMAIL, t0 + 22)).toBe(0);
  });

  it('probe (b): 9 typos on A in an outage, a sign-in on B, one typo on B, A recovers: no lock', async () => {
    const db = new MemoryThrottleStore();
    let down = true;
    const a = new LoginLockout(new ResilientThrottleStore(new FlakyStore(db, () => down), new MemoryThrottleStore()), 'b102');
    const b = new LoginLockout(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102');
    const t0 = Date.now();
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await a.recordFailure(EMAIL, t0 + i);
    await b.clear(EMAIL);
    expect(await b.recordFailure(EMAIL, t0 + 20)).toBe(0); // a fresh streak on B, after A's typos
    down = false;
    expect(await a.retryAfterSeconds(EMAIL, t0 + 21)).toBe(0); // A's 9 are dropped, not added to it
    expect(await a.recordFailure(EMAIL, t0 + 22)).toBe(0);
    expect(await b.retryAfterSeconds(EMAIL, t0 + 23)).toBe(0);
  });

  it('probe (c): A locks in an outage, the owner signs in on B, A recovers: the lock is not written back', async () => {
    const db = new MemoryThrottleStore();
    let down = true;
    const a = new LoginLockout(new ResilientThrottleStore(new FlakyStore(db, () => down), new MemoryThrottleStore()), 'b102');
    const b = new LoginLockout(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102');
    const t0 = Date.now();
    let lock = 0;
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) lock = await a.recordFailure(EMAIL, t0 + i);
    expect(lock).toBeGreaterThan(0); // locked in A's memory
    await b.clear(EMAIL);
    down = false;
    expect(await a.retryAfterSeconds(EMAIL, t0 + 20)).toBe(0);
    expect(await b.retryAfterSeconds(EMAIL, t0 + 21)).toBe(0);
  });

  it('outage failures are added when they continue the table\'s streak', async () => {
    const db = new MemoryThrottleStore();
    let down = false;
    const a = new LoginLockout(new ResilientThrottleStore(new FlakyStore(db, () => down), new MemoryThrottleStore()), 'b102');
    const b = new LoginLockout(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102');
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) await a.recordFailure(EMAIL, t0 + i); // 5 in the table
    down = true;
    for (let i = 5; i < LOGIN_MAX_FAILURES - 1; i++) await a.recordFailure(EMAIL, t0 + i); // 4 in memory, same streak
    down = false;
    expect(await a.recordFailure(EMAIL, t0 + 20)).toBeGreaterThan(0); // 5 + 4 + 1 = 10
    expect(await b.retryAfterSeconds(EMAIL, t0 + 21)).toBeGreaterThan(0);
  });

  it('never locks more than intended without an outage: a sign-in on another instance is not undone', async () => {
    const db = new MemoryThrottleStore();
    const a = new LoginLockout(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102');
    const b = new LoginLockout(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102');
    const t0 = Date.now();
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await a.recordFailure(EMAIL, t0 + i);
    await b.clear(EMAIL);
    expect(await a.recordFailure(EMAIL, t0 + 20)).toBe(0);
    expect(await a.retryAfterSeconds(EMAIL, t0 + 21)).toBe(0);
  });

  it('a successful sign-in once the database is back clears the outage failures too', async () => {
    const db = new MemoryThrottleStore();
    let down = true;
    const l = new LoginLockout(new ResilientThrottleStore(new FlakyStore(db, () => down), new MemoryThrottleStore()), 'b102');
    const t0 = Date.now();
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await l.recordFailure(EMAIL, t0 + i); // 9 in memory
    down = false;
    await l.clear(EMAIL);
    down = true; // nothing left in memory, so the next outage starts from zero
    expect(await l.recordFailure(EMAIL, t0 + 20)).toBe(0);
    down = false;
    expect(await l.recordFailure(EMAIL, t0 + 21)).toBe(0);
    expect(await l.retryAfterSeconds(EMAIL, t0 + 22)).toBe(0);
  });

  it('review repro: a code used on another instance is not accepted from memory during an outage', async () => {
    const db = new MemoryThrottleStore();
    let down = false;
    const a = new OtpStore(new ResilientThrottleStore(new FlakyStore(db, () => down), new MemoryThrottleStore()), 'b102otp');
    const b = new OtpStore(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102otp');
    await a.set(EMAIL, '246810', 5 * 60 * 1000);
    expect(await b.consume(EMAIL, '246810')).toBe('OK'); // used on B
    down = true;
    expect(await a.consume(EMAIL, '246810')).toBe('MISSING'); // A's database fails: still not accepted
    down = false;
    expect(await a.consume(EMAIL, '246810')).toBe('MISSING');
  });

  it('a wrong guess during an outage never brings back a code used on another instance', async () => {
    const db = new MemoryThrottleStore();
    let down = false;
    const a = new OtpStore(new ResilientThrottleStore(new FlakyStore(db, () => down), new MemoryThrottleStore()), 'b102otp2');
    const b = new OtpStore(new ResilientThrottleStore(db, new MemoryThrottleStore()), 'b102otp2');
    await a.set(EMAIL, '135791', 5 * 60 * 1000);
    down = true;
    expect(await a.consume(EMAIL, '000000')).toBe('MISSING'); // outage: memory has no code
    down = false;
    expect(await b.consume(EMAIL, '135791')).toBe('OK');
    expect(await a.consume(EMAIL, '135791')).toBe('MISSING');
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
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) await l.recordFailure(EMAIL, t0 + i);
    // The 10th call was an outage call; the next one reaches the table, adds it and locks there.
    expect(await l.retryAfterSeconds(EMAIL, t0 + 20)).toBeGreaterThan(0);
    const row = await prisma.authThrottle.findFirst({ where: { scope } });
    expect(row?.lockedUntil?.getTime() ?? 0).toBeGreaterThan(t0 + 20);
  });
});
