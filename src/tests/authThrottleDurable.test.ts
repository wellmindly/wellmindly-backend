import { describe, it, expect, afterAll, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';
import prisma from '../lib/prisma';
import app from '../app';
import { Prisma } from '../generated/prisma/client';
import {
  LoginLockout,
  LOGIN_MAX_FAILURES,
  LOGIN_LOCK_STEPS_MS,
  LOGIN_LOCK_MEMORY_MS,
  LOGIN_FAILURE_WINDOW_MS,
} from '../lib/attemptLimiter';
import { OtpStore, OTP_MAX_ATTEMPTS, OTP_GUESS_BURST, OTP_SENDS_PER_WINDOW, OTP_ABSOLUTE_SENDS_PER_DAY } from '../lib/otpStore';
import {
  DbThrottleStore,
  MemoryThrottleStore,
  ResilientThrottleStore,
  hashThrottleKey,
  ThrottleStore,
  authThrottleStore,
} from '../lib/authThrottleStore';

// Real database: the "AuthThrottle" table from migration 20261211100000_auth_throttle.
// Each "instance" below is a fresh object with its own DbThrottleStore and no shared memory,
// which is what a restart or a second EB instance looks like.
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const scope = (name: string) => `test_${name}_${sfx}`;
const used = new Set<string>();
const lockout = (name: string) => {
  used.add(scope(name));
  return new LoginLockout(new DbThrottleStore(), scope(name));
};
const MIN = 60 * 1000;

/**
 * Runs the calls with at most `limit` in flight. Every DbThrottleStore change is a transaction
 * that waits on the same advisory lock, and each holds a pool connection (10 by default) while it
 * waits. With 100 started at once, the last ones waited for a connection longer than Prisma's
 * transaction maxWait (2 s) when the full suite loaded the machine, and failed with "Unable to start
 * a transaction in the given time" (2 of 10 full runs). Keeping the in-flight count at the pool
 * size still races the two instances against each other on every call.
 */
async function inParallel<T>(count: number, limit: number, call: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(count);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, count) }, async () => {
      while (next < count) {
        const i = next++;
        out[i] = await call(i);
      }
    })
  );
  return out;
}
const POOL_SIZE = 10;

// Dozens of sequential DB round trips per test: the 5 s default timed out when the
// full suite loaded the shared database and CPU (seen once in eight full runs).
vi.setConfig({ testTimeout: 30_000 });

afterAll(async () => {
  await prisma.authThrottle.deleteMany({ where: { scope: { in: Array.from(used) } } });
});

describe('durable sign-in lockout (database)', () => {
  it('locks after LOGIN_MAX_FAILURES and the lock survives a restart; the row holds no email', async () => {
    const email = `lock-${sfx}@example.test`;
    const before = lockout('restart');
    const t0 = Date.now();
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) expect(await before.recordFailure(email, t0 + i)).toBe(0);
    expect(await before.retryAfterSeconds(email, t0 + 20)).toBe(0);
    expect(await before.recordFailure(email, t0 + 30)).toBe(LOGIN_LOCK_STEPS_MS[0] / 1000);

    const afterRestart = lockout('restart');
    const retry = await afterRestart.retryAfterSeconds(email, t0 + 40);
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(LOGIN_LOCK_STEPS_MS[0] / 1000);

    const rows = await prisma.authThrottle.findMany({ where: { scope: scope('restart') } });
    expect(rows).toHaveLength(1);
    expect(rows[0].keyHash).toBe(hashThrottleKey(email));
    expect(JSON.stringify(rows[0])).not.toContain(email);
    expect(JSON.stringify(rows[0])).not.toContain('example.test');
  });

  it('keeps counting failures across a restart (not only locks)', async () => {
    const email = `count-${sfx}@example.test`;
    const t0 = Date.now();
    const a = lockout('count');
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await a.recordFailure(email, t0 + i);
    const b = lockout('count'); // "after the deploy"
    expect(await b.recordFailure(email, t0 + 100)).toBe(LOGIN_LOCK_STEPS_MS[0] / 1000);
  });

  it('a successful sign-in clears failures, the lock level and the row', async () => {
    const email = `clear-${sfx}@example.test`;
    const l = lockout('clear');
    const t0 = Date.now();
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await l.recordFailure(email, t0 + i);
    await l.clear(email);
    expect(await prisma.authThrottle.count({ where: { scope: scope('clear') } })).toBe(0);
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) expect(await l.recordFailure(email, t0 + 100 + i)).toBe(0);

    // After a lock and a reset (clear), the next lock starts again at the first step.
    expect(await l.recordFailure(email, t0 + 200)).toBe(LOGIN_LOCK_STEPS_MS[0] / 1000);
    await l.clear(email);
    expect(await l.retryAfterSeconds(email, t0 + 201)).toBe(0);
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await l.recordFailure(email, t0 + 300 + i);
    expect(await l.recordFailure(email, t0 + 400)).toBe(LOGIN_LOCK_STEPS_MS[0] / 1000);
  });

  it('the lock expires, escalates 5 / 15 / 30 minutes while failures continue, and is forgotten after a day', async () => {
    const email = `expiry-${sfx}@example.test`;
    const l = lockout('expiry');
    let t = Date.now();
    const fail10 = async () => {
      let last = 0;
      for (let i = 0; i < LOGIN_MAX_FAILURES; i++) last = await l.recordFailure(email, t + i);
      return last;
    };

    expect(await fail10()).toBe(LOGIN_LOCK_STEPS_MS[0] / 1000);
    expect(await l.retryAfterSeconds(email, t + LOGIN_LOCK_STEPS_MS[0] - 1000)).toBeGreaterThan(0);
    t += LOGIN_LOCK_STEPS_MS[0] + 1000;
    expect(await l.retryAfterSeconds(email, t)).toBe(0); // expired

    expect(await fail10()).toBe(LOGIN_LOCK_STEPS_MS[1] / 1000); // second lock: longer
    t += LOGIN_LOCK_STEPS_MS[1] + 1000;
    expect(await l.retryAfterSeconds(email, t)).toBe(0);

    expect(await fail10()).toBe(LOGIN_LOCK_STEPS_MS[2] / 1000);
    t += LOGIN_LOCK_STEPS_MS[2] + 1000;
    expect(await fail10()).toBe(LOGIN_LOCK_STEPS_MS[2] / 1000); // capped
    expect(LOGIN_LOCK_STEPS_MS[2]).toBe(30 * MIN);

    t += LOGIN_LOCK_MEMORY_MS + 1000; // a quiet day later
    expect(await l.retryAfterSeconds(email, t)).toBe(0);
    expect(await fail10()).toBe(LOGIN_LOCK_STEPS_MS[0] / 1000); // back to the first step
  });

  it('failures older than the window do not add up to a lock', async () => {
    const email = `window-${sfx}@example.test`;
    const l = lockout('window');
    const t0 = Date.now();
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await l.recordFailure(email, t0 + i);
    expect(await l.recordFailure(email, t0 + LOGIN_FAILURE_WINDOW_MS + 1)).toBe(0);
  });

  it('concurrent failures from two instances are all counted and start exactly one lock', async () => {
    const email = `race-${sfx}@example.test`;
    const a = lockout('race');
    const b = lockout('race');
    const t0 = Date.now();
    const n = LOGIN_MAX_FAILURES * 2 + 5;
    const results = await Promise.all(
      Array.from({ length: n }, (_, i) => (i % 2 ? a : b).recordFailure(email, t0))
    );
    // The first LOGIN_MAX_FAILURES - 1 failures (in whatever order they ran) do not lock;
    // the next one starts a lock and everything after it sees the running lock.
    expect(results.filter((r) => r === 0)).toHaveLength(LOGIN_MAX_FAILURES - 1);
    expect(results.filter((r) => r > 0)).toHaveLength(n - (LOGIN_MAX_FAILURES - 1));
    const row = await prisma.authThrottle.findFirst({ where: { scope: scope('race') } });
    expect(row?.lockLevel).toBe(1);
    expect(row?.lockedUntil?.getTime()).toBe(t0 + LOGIN_LOCK_STEPS_MS[0]);
  });
});

describe('durable one-time codes (database)', () => {
  const otp = (name: string) => {
    for (const suffix of ['', ':send', ':send-ip']) used.add(scope(name) + suffix);
    return new OtpStore(new DbThrottleStore(), scope(name));
  };

  it('a code issued before a restart still verifies after it, and is stored only as a digest', async () => {
    const email = `otp-${sfx}@example.test`;
    const a = otp('otp');
    expect(await a.reserveSend(email, '203.0.113.1')).toBe('OK');
    await a.set(email, '123456', 5 * MIN);
    const row = await prisma.authThrottle.findFirst({ where: { scope: scope('otp') } });
    expect(row?.codeHash).toBeTruthy();
    expect(row?.codeHash).not.toContain('123456');

    const b = otp('otp');
    expect(await b.consume(email, '123456')).toBe('OK');
    expect(await a.consume(email, '123456')).toBe('MISSING'); // consumed
  });

  it('a right code used by two instances at the same moment succeeds once', async () => {
    const email = `otp-race-${sfx}@example.test`;
    const a = otp('otprace');
    const b = otp('otprace');
    for (let round = 0; round < 5; round++) {
      await a.set(email, '246810', 5 * MIN);
      const results = await Promise.all([a.consume(email, '246810'), b.consume(email, '246810'), a.consume(email, '246810')]);
      expect(results.filter((r) => r === 'OK')).toHaveLength(1);
    }
  });

  it('wrong guesses on one code add up across instances and void it', async () => {
    const email = `otp-lock-${sfx}@example.test`;
    const a = otp('otplock');
    const b = otp('otplock');
    await a.set(email, '654321', 5 * MIN);
    for (let i = 0; i < OTP_MAX_ATTEMPTS - 1; i++) expect(await (i % 2 ? a : b).consume(email, '000000')).toBe('MISMATCH');
    expect(await b.consume(email, '000000')).toBe('LOCKED');
    expect(await a.consume(email, '654321')).toBe('MISSING');
    expect(await b.reserveSend(email, '203.0.113.2')).toBe('OK'); // sending is never blocked by guesses
  });

  it('the guess budget is shared between instances and survives a restart', async () => {
    const email = `otp-budget-${sfx}@example.test`;
    const a = otp('otpbudget');
    for (let i = 0; i < OTP_GUESS_BURST; i++) {
      await a.set(email, '135790', 5 * MIN);
      await a.consume(email, '000000');
    }
    const b = otp('otpbudget');
    await b.set(email, '135790', 5 * MIN);
    expect(await b.consume(email, '135790')).toBe('LIMITED');
  });

  it('20 parallel sends from one IP, across two instances: exactly 3 allowed', async () => {
    const email = `otp-burst-${sfx}@example.test`;
    const a = otp('otpburst');
    const b = otp('otpburst');
    const results = await inParallel(20, POOL_SIZE, (i) => (i % 2 ? a : b).reserveSend(email, '203.0.113.20'));
    expect(results.filter((r) => r === 'OK')).toHaveLength(OTP_SENDS_PER_WINDOW);
  });

  it('100 parallel sends from 100 IPs: at most 40 allowed, and both rows agree', async () => {
    const email = `otp-bomb-${sfx}@example.test`;
    const a = otp('otpbomb');
    const b = otp('otpbomb');
    const results = await inParallel(100, POOL_SIZE, (i) => (i % 2 ? a : b).reserveSend(email, `10.9.0.${i}`));
    expect(results.filter((r) => r === 'OK')).toHaveLength(OTP_ABSOLUTE_SENDS_PER_DAY);
    const perEmail = await prisma.authThrottle.findFirst({ where: { scope: `${scope('otpbomb')}:send` } });
    expect(perEmail?.events).toHaveLength(OTP_ABSOLUTE_SENDS_PER_DAY);
    expect(await prisma.authThrottle.count({ where: { scope: `${scope('otpbomb')}:send-ip` } })).toBe(OTP_ABSOLUTE_SENDS_PER_DAY);
  }, 30000);

  it('send limits per email and IP are shared between instances', async () => {
    const email = `otp-send-${sfx}@example.test`;
    const a = otp('otpsend');
    const b = otp('otpsend');
    expect(await a.reserveSend(email, '203.0.113.3')).toBe('OK');
    expect(await b.reserveSend(email, '203.0.113.3')).toBe('OK');
    expect(await a.reserveSend(email, '203.0.113.3')).toBe('OK');
    expect(await b.reserveSend(email, '203.0.113.3')).toBe('RATE_LIMITED');
    expect(await b.reserveSend(email, '198.51.100.3')).toBe('OK'); // the owner elsewhere is not blocked
  });
});

describe('the store the app uses', () => {
  it('writes to the database when it is available', async () => {
    used.add(scope('default'));
    const l = new LoginLockout(authThrottleStore, scope('default'));
    await l.recordFailure(`default-${sfx}@example.test`);
    expect(await prisma.authThrottle.count({ where: { scope: scope('default') } })).toBe(1);
  });
});

describe('fallback when the database cannot be used', () => {
  it('uses process memory (the old behaviour) instead of failing open, and warns without details', async () => {
    const broken: ThrottleStore = {
      update: async () => { throw new Error('connect ECONNREFUSED postgres://secret@host'); },
      updateMany: async () => { throw new Error('connect ECONNREFUSED postgres://secret@host'); },
      clearScope: async () => { throw new Error('down'); },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const l = new LoginLockout(new ResilientThrottleStore(broken, new MemoryThrottleStore()), 'fallback');
    const t0 = Date.now();
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) await l.recordFailure('fb@example.test', t0);
    expect(await l.retryAfterSeconds('fb@example.test', t0 + 1)).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledTimes(1); // rate limited
    expect(String(warn.mock.calls[0][0])).not.toContain('secret');
    warn.mockRestore();
  });
});

describe('fallback when a database transaction cannot start in time (P2028)', () => {
  // The error the parallel-send test used to hit under load. In the app the store is wrapped in
  // ResilientThrottleStore, so this must fall back to memory, never fail the sign-in.
  const timeout = () =>
    new Prisma.PrismaClientKnownRequestError('Transaction API error: Unable to start a transaction in the given time.', {
      code: 'P2028',
      clientVersion: 'test',
    });

  it('the resilient store keeps counting in memory', async () => {
    const slow = new DbThrottleStore();
    vi.spyOn(slow, 'updateMany').mockRejectedValue(timeout());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const l = new LoginLockout(new ResilientThrottleStore(slow, new MemoryThrottleStore()), 'p2028');
      const t0 = Date.now();
      for (let i = 0; i < LOGIN_MAX_FAILURES; i++) await l.recordFailure('p2028@example.test', t0);
      expect(await l.retryAfterSeconds('p2028@example.test', t0 + 1)).toBeGreaterThan(0);
      const sends = new OtpStore(new ResilientThrottleStore(slow, new MemoryThrottleStore()), 'p2028otp');
      expect(await sends.reserveSend('p2028@example.test', '203.0.113.9')).toBe('OK');
    } finally {
      warn.mockRestore();
    }
  });

  it('POST /api/auth/login still answers 401 for a wrong password and 200 for the right one', async () => {
    const email = `p2028-${sfx}@example.test`;
    const user = await prisma.user.create({
      data: { email, firstName: 'QA', lastName: 'P2028', role: 'ADMIN', passwordHash: await bcrypt.hash('Correct-horse-9', 4) },
    });
    const spy = vi.spyOn(DbThrottleStore.prototype, 'updateMany').mockRejectedValue(timeout());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const wrong = await request(app).post('/api/auth/login').send({ email, password: 'Wrong-horse-9' });
      expect(wrong.status).toBe(401);
      const right = await request(app).post('/api/auth/login').send({ email, password: 'Correct-horse-9' });
      expect(right.status).toBe(200);
      expect(right.body.token).toBeTruthy();
      expect(spy).toHaveBeenCalled(); // the database store was tried, failed, and memory took over
    } finally {
      spy.mockRestore();
      warn.mockRestore();
      await prisma.auditLog.deleteMany({ where: { actorId: user.id } });
      await prisma.user.delete({ where: { id: user.id } });
    }
  });
});
