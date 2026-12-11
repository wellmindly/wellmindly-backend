import { describe, it, expect, afterAll, vi } from 'vitest';
import prisma from '../lib/prisma';
import {
  LoginLockout,
  LOGIN_MAX_FAILURES,
  LOGIN_LOCK_STEPS_MS,
  LOGIN_LOCK_MEMORY_MS,
  LOGIN_FAILURE_WINDOW_MS,
} from '../lib/attemptLimiter';
import { OtpStore, OTP_MAX_ATTEMPTS } from '../lib/otpStore';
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
    used.add(scope(name));
    return new OtpStore(new DbThrottleStore(), scope(name));
  };

  it('a code issued before a restart still verifies after it, and is stored only as a digest', async () => {
    const email = `otp-${sfx}@example.test`;
    const a = otp('otp');
    expect(await a.reserveSend(email)).toBe('OK');
    await a.set(email, '123456', 5 * MIN);
    const row = await prisma.authThrottle.findFirst({ where: { scope: scope('otp') } });
    expect(row?.codeHash).toBeTruthy();
    expect(row?.codeHash).not.toContain('123456');

    const b = otp('otp');
    expect(await b.check(email, '123456')).toBe('OK');
    await b.delete(email);
    expect(await a.check(email, '123456')).toBe('MISSING');
  });

  it('wrong guesses add up across instances and lock the address', async () => {
    const email = `otp-lock-${sfx}@example.test`;
    const a = otp('otplock');
    const b = otp('otplock');
    await a.reserveSend(email);
    await a.set(email, '654321', 5 * MIN);
    for (let i = 0; i < OTP_MAX_ATTEMPTS - 1; i++) expect(await (i % 2 ? a : b).check(email, '000000')).toBe('MISMATCH');
    expect(await b.check(email, '000000')).toBe('LOCKED');
    expect(await a.check(email, '654321')).toBe('LOCKED');
    expect(await b.reserveSend(email)).toBe('RATE_LIMITED');
  });

  it('send limits are shared between instances', async () => {
    const email = `otp-send-${sfx}@example.test`;
    const a = otp('otpsend');
    const b = otp('otpsend');
    expect(await a.reserveSend(email)).toBe('OK');
    expect(await b.reserveSend(email)).toBe('OK');
    expect(await a.reserveSend(email)).toBe('OK');
    expect(await b.reserveSend(email)).toBe('RATE_LIMITED');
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
