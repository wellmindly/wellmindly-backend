import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';

// Disable the per-IP limiter here: these tests hammer one route far past 20/min
// to exercise the per-email limits. The limiter itself is tested in appleLimiter.test.ts.
vi.hoisted(() => { process.env.AUTH_RATE_LIMIT_MAX = '0'; });

const mockGetOtpTemplate = vi.fn().mockReturnValue('<html>OTP</html>');
vi.mock('../utils/mailer', () => ({
  sendEmail: vi.fn().mockResolvedValue(true),
  getOtpTemplate: (...a: any[]) => mockGetOtpTemplate(...a),
}));

const mockFindUnique = vi.fn();
vi.mock('../lib/prisma', () => ({
  default: { user: { findUnique: (a: any) => mockFindUnique(a), update: vi.fn() }, deviceToken: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) } },
}));

import app from '../app';
import {
  OtpStore,
  ipBucket,
  OTP_SENDS_PER_WINDOW,
  OTP_SENDS_PER_DAY,
  OTP_GLOBAL_SENDS_PER_DAY,
  OTP_ABSOLUTE_SENDS_PER_DAY,
  OTP_SEND_WINDOW_MS,
  OTP_DAY_MS,
  OTP_MAX_ATTEMPTS,
  OTP_GUESS_BURST,
  OTP_GUESS_INTERVAL_MS,
  OTP_MAX_GUESSES_PER_DAY,
  OTP_CODE_SPACE,
} from '../lib/otpStore';
import { MemoryThrottleStore } from '../lib/authThrottleStore';

describe('OtpStore', () => {
  let store: OtpStore;
  const IP = '203.0.113.7';
  beforeEach(() => {
    vi.useFakeTimers();
    store = new OtpStore(new MemoryThrottleStore());
  });
  afterEach(() => vi.useRealTimers());

  describe('sends', () => {
    it('allows 3 per 15 minutes per email and IP, then limits, then recovers', async () => {
      for (let i = 0; i < OTP_SENDS_PER_WINDOW; i++) expect(await store.reserveSend('a@x.com', IP)).toBe('OK');
      expect(await store.reserveSend('a@x.com', IP)).toBe('RATE_LIMITED');
      expect(await store.reserveSend('b@x.com', IP)).toBe('OK'); // other emails unaffected
      expect(await store.reserveSend('a@x.com', '198.51.100.9')).toBe('OK'); // another IP is not blocked
      vi.advanceTimersByTime(OTP_SEND_WINDOW_MS + 1000);
      expect(await store.reserveSend('a@x.com', IP)).toBe('OK');
    });

    it('enforces exactly 10 per rolling day per email and IP (spaced to stay under the 15 min cap)', async () => {
      const r: string[] = [];
      for (let i = 0; i < 12; i++) {
        r.push(await store.reserveSend('e@x.com', IP));
        vi.advanceTimersByTime(OTP_SEND_WINDOW_MS + 1000);
      }
      expect(r.filter((x) => x === 'OK').length).toBe(OTP_SENDS_PER_DAY);
      expect(r.slice(OTP_SENDS_PER_DAY)).toEqual(['RATE_LIMITED', 'RATE_LIMITED']);
    });

    it('a flood from other IPs does not block the owner below the ceiling', async () => {
      for (let i = 0; i < OTP_ABSOLUTE_SENDS_PER_DAY - 1; i++) expect(await store.reserveSend('v@x.com', `10.0.0.${i}`)).toBe('OK');
      expect(await store.reserveSend('v@x.com', IP)).toBe('OK'); // the owner, after 39 sends today
    });

    it('never sends more than 40 codes a day to one address, however many IPs ask', async () => {
      let ok = 0;
      for (let i = 0; i < 100; i++) if ((await store.reserveSend('bomb@x.com', `10.2.${i >> 8}.${i & 255}`)) === 'OK') ok++;
      for (let i = 0; i < 100; i++) if ((await store.reserveSend('bomb@x.com', `2001:db8:${i}::1`)) === 'OK') ok++;
      expect(ok).toBe(OTP_ABSOLUTE_SENDS_PER_DAY);
      expect(OTP_ABSOLUTE_SENDS_PER_DAY).toBeLessThanOrEqual(40);
      vi.advanceTimersByTime(OTP_DAY_MS + 1000);
      expect(await store.reserveSend('bomb@x.com', IP)).toBe('OK'); // the window rolls
    });

    it('caps repeat sends per email at the global daily limit', async () => {
      for (let i = 0; i < OTP_GLOBAL_SENDS_PER_DAY; i++) expect(await store.reserveSend('g@x.com', `10.1.0.${i}`)).toBe('OK');
      // A second code to an IP that already had one in the last 15 minutes is over the flood cap.
      expect(await store.reserveSend('g@x.com', '10.1.0.0')).toBe('RATE_LIMITED');
      vi.advanceTimersByTime(OTP_SEND_WINDOW_MS + 1000);
      expect(await store.reserveSend('g@x.com', '10.1.0.0')).toBe('OK'); // first in its window again
      vi.advanceTimersByTime(OTP_DAY_MS);
      expect(await store.reserveSend('g@x.com', '10.1.0.0')).toBe('OK');
      expect(await store.reserveSend('g@x.com', '10.1.0.0')).toBe('OK'); // under the cap again
    });

    it('wrong guesses never block sending', async () => {
      await store.reserveSend('w@x.com', IP);
      await store.set('w@x.com', '111111', 300_000);
      for (let i = 0; i < OTP_MAX_ATTEMPTS; i++) await store.consume('w@x.com', '000000');
      expect(await store.reserveSend('w@x.com', IP)).toBe('OK');
    });

    it('groups IPv6 by /64 and maps IPv4-mapped addresses', () => {
      expect(ipBucket('2001:db8:1:2:aaaa::1')).toBe(ipBucket('2001:0db8:0001:0002:ffff:ffff:ffff:ffff'));
      expect(ipBucket('2001:db8:1:2::1')).not.toBe(ipBucket('2001:db8:1:3::1'));
      expect(ipBucket('::ffff:203.0.113.7')).toBe('203.0.113.7');
      expect(ipBucket(undefined)).toBe('unknown');
    });
  });

  describe('guesses', () => {
    it('5 wrong guesses void the code (even the right one is then MISSING); a new code works at once', async () => {
      await store.set('a@x.com', '111111', 300_000);
      for (let i = 0; i < OTP_MAX_ATTEMPTS - 1; i++) expect(await store.consume('a@x.com', '000000')).toBe('MISMATCH');
      expect(await store.consume('a@x.com', '000000')).toBe('LOCKED');
      expect(await store.consume('a@x.com', '111111')).toBe('MISSING');
      await store.set('a@x.com', '222222', 300_000);
      expect(await store.consume('a@x.com', '222222')).toBe('OK');
    });

    it('a new code replaces the old one and starts its own count', async () => {
      await store.set('a@x.com', '111111', 300_000);
      for (let i = 0; i < OTP_MAX_ATTEMPTS - 1; i++) await store.consume('a@x.com', '000000');
      await store.set('a@x.com', '222222', 300_000);
      expect(await store.consume('a@x.com', '111111')).toBe('MISMATCH'); // old code is void
      expect(await store.consume('a@x.com', '222222')).toBe('OK');
    });

    it('a right code is consumed by the check: it works once', async () => {
      await store.set('a@x.com', '123456', 300_000);
      const both = await Promise.all([store.consume('a@x.com', '123456'), store.consume('a@x.com', '123456')]);
      expect(both.sort()).toEqual(['MISSING', 'OK']);
    });

    it('accepts surrounding spaces, rejects wrong-length input', async () => {
      await store.set('a@x.com', '123456', 300_000);
      expect(await store.consume('a@x.com', '12345')).toBe('MISMATCH');
      expect(await store.consume('a@x.com', '1234567890')).toBe('MISMATCH');
      expect(await store.consume('a@x.com', ' 123456 ')).toBe('OK');
    });

    it('expires codes', async () => {
      await store.set('a@x.com', '123456', 1000);
      vi.advanceTimersByTime(2000);
      expect(await store.consume('a@x.com', '123456')).toBe('EXPIRED');
    });

    it('after a burst of wrong guesses the address waits at most one interval (18 min), then can use a code', async () => {
      for (let i = 0; i < OTP_GUESS_BURST; i++) {
        await store.set('b@x.com', '111111', 300_000);
        await store.consume('b@x.com', '000000');
      }
      await store.set('b@x.com', '111111', 300_000);
      expect(await store.consume('b@x.com', '111111')).toBe('LIMITED'); // not evaluated, not consumed
      vi.advanceTimersByTime(OTP_GUESS_INTERVAL_MS);
      await store.set('b@x.com', '222222', 300_000); // the owner asks for a fresh code
      expect(await store.consume('b@x.com', '222222')).toBe('OK');
      expect(OTP_GUESS_INTERVAL_MS).toBeLessThanOrEqual(18 * 60 * 1000);
    });

    it('bounds brute force: at most 90 wrong guesses evaluated per email in any 24 hours (<= 1e-4)', async () => {
      // The attacker guesses as fast as allowed for two days, with a fresh code whenever one is void.
      let evaluated = 0;
      const perDay: number[] = [];
      for (let minute = 0; minute < 2 * 24 * 60; minute++) {
        for (let k = 0; k < 20; k++) {
          await store.set('c@x.com', '999999', 300_000);
          const r = await store.consume('c@x.com', '000000');
          if (r === 'MISMATCH' || r === 'LOCKED') evaluated++;
          if (r === 'LIMITED') break;
        }
        if ((minute + 1) % (24 * 60) === 0) {
          perDay.push(evaluated);
          evaluated = 0;
        }
        vi.advanceTimersByTime(60_000);
      }
      expect(OTP_MAX_GUESSES_PER_DAY).toBe(90);
      for (const n of perDay) expect(n).toBeLessThanOrEqual(OTP_MAX_GUESSES_PER_DAY);
      expect(OTP_MAX_GUESSES_PER_DAY / OTP_CODE_SPACE).toBeLessThanOrEqual(1e-4);
    }, 30000);
  });
});

describe('OTP routes', () => {
  const lastCode = () => {
    const calls = mockGetOtpTemplate.mock.calls;
    return calls[calls.length - 1][0] as string;
  };
  let n = 0;
  const email = () => `user${++n}-${Date.now()}@example.com`;

  beforeEach(() => {
    mockFindUnique.mockReset();
    mockGetOtpTemplate.mockClear();
  });

  it('send-otp: 4th request for one email in 15 min gets 429', async () => {
    mockFindUnique.mockResolvedValue(null);
    const e = email();
    for (let i = 0; i < OTP_SENDS_PER_WINDOW; i++) {
      expect((await request(app).post('/api/auth/send-otp').send({ email: e })).status).toBe(200);
    }
    const res = await request(app).post('/api/auth/send-otp').send({ email: e });
    expect(res.status).toBe(429);
    // Case/whitespace variants share the same bucket.
    expect((await request(app).post('/api/auth/send-otp').send({ email: ` ${e.toUpperCase()} ` })).status).toBe(429);
  });

  it('forgot-password: same 429 for registered and unknown emails (no enumeration)', async () => {
    const known = email();
    const unknown = email();
    mockFindUnique.mockImplementation(async ({ where }: any) =>
      where.email === known ? { id: 'u1', email: known, role: 'STUDENT' } : null);
    const bodies: any[] = [];
    for (const e of [known, unknown]) {
      for (let i = 0; i < OTP_SENDS_PER_WINDOW; i++) {
        const r = await request(app).post('/api/auth/forgot-password').send({ email: e });
        expect(r.status).toBe(200);
      }
      const r = await request(app).post('/api/auth/forgot-password').send({ email: e });
      expect(r.status).toBe(429);
      bodies.push(r.body);
    }
    expect(bodies[0]).toEqual(bodies[1]);
  }, 20000);

  it('delete-account/send-otp: throttled per email too', async () => {
    mockFindUnique.mockResolvedValue(null);
    const e = email();
    for (let i = 0; i < OTP_SENDS_PER_WINDOW; i++) {
      expect((await request(app).post('/api/auth/delete-account/send-otp').send({ email: e })).status).toBe(200);
    }
    expect((await request(app).post('/api/auth/delete-account/send-otp').send({ email: e })).status).toBe(429);
  });

  it('reset-password: 5 bad guesses void the code; a new code is sent and works straight away', async () => {
    const e = email();
    mockFindUnique.mockResolvedValue({ id: 'u1', email: e, role: 'STUDENT', passwordHash: 'x' });
    await request(app).post('/api/auth/forgot-password').send({ email: e });
    const code1 = lastCode();
    const wrong = code1 === '000000' ? '000001' : '000000';
    const reset = (otp: string) =>
      request(app).post('/api/auth/reset-password').send({ email: e, otp, newPassword: 'longenough1' });

    for (let i = 0; i < OTP_MAX_ATTEMPTS - 1; i++) expect((await reset(wrong)).status).toBe(400);
    const locked = await reset(wrong);
    expect(locked.status).toBe(400);
    expect(locked.body.error).toMatch(/too many incorrect attempts/i);
    expect((await reset(code1)).status).toBe(400); // the voided code no longer works
    expect((await request(app).post('/api/auth/forgot-password').send({ email: e })).status).toBe(200);
    expect((await reset(lastCode())).status).toBe(200);
  });

  it('reset-password: the same code used twice at once succeeds only once', async () => {
    const e = email();
    mockFindUnique.mockResolvedValue({ id: 'u1', email: e, role: 'STUDENT', passwordHash: 'x' });
    await request(app).post('/api/auth/forgot-password').send({ email: e });
    const code = lastCode();
    const reset = () => request(app).post('/api/auth/reset-password').send({ email: e, otp: code, newPassword: 'longenough1' });
    const [a, b] = await Promise.all([reset(), reset()]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
  });
});
