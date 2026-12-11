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
  default: { user: { findUnique: (a: any) => mockFindUnique(a), update: vi.fn() } },
}));

import app from '../app';
import {
  OtpStore,
  OTP_SENDS_PER_WINDOW,
  OTP_SENDS_PER_DAY,
  OTP_SEND_WINDOW_MS,
  OTP_DAY_MS,
  OTP_MAX_ATTEMPTS,
  OTP_LOCK_MS,
} from '../lib/otpStore';
import { MemoryThrottleStore } from '../lib/authThrottleStore';

describe('OtpStore', () => {
  let store: OtpStore;
  beforeEach(() => {
    vi.useFakeTimers();
    store = new OtpStore(new MemoryThrottleStore());
  });
  afterEach(() => vi.useRealTimers());

  it('allows 3 sends per 15 minutes, then limits, then recovers', async () => {
    for (let i = 0; i < OTP_SENDS_PER_WINDOW; i++) expect(await store.reserveSend('a@x.com')).toBe('OK');
    expect(await store.reserveSend('a@x.com')).toBe('RATE_LIMITED');
    expect(await store.reserveSend('b@x.com')).toBe('OK'); // other emails unaffected
    vi.advanceTimersByTime(OTP_SEND_WINDOW_MS + 1000);
    expect(await store.reserveSend('a@x.com')).toBe('OK');
  });

  it('enforces exactly 10 per rolling day (spaced to stay under the 15 min cap)', async () => {
    const s3 = new OtpStore(new MemoryThrottleStore());
    const r3: string[] = [];
    for (let i = 0; i < 12; i++) {
      r3.push(await s3.reserveSend('e@x.com'));
      vi.advanceTimersByTime(OTP_SEND_WINDOW_MS + 1000);
    }
    expect(r3.filter((r) => r === 'OK').length).toBe(OTP_SENDS_PER_DAY);
    expect(r3.slice(OTP_SENDS_PER_DAY)).toEqual(['RATE_LIMITED', 'RATE_LIMITED']);
  });

  it('keeps the attempt counter when a new code is issued', async () => {
    await store.reserveSend('a@x.com');
    await store.set('a@x.com', '111111', 300_000);
    for (let i = 0; i < OTP_MAX_ATTEMPTS - 1; i++) expect(await store.check('a@x.com', '000000')).toBe('MISMATCH');
    await store.reserveSend('a@x.com');
    await store.set('a@x.com', '222222', 300_000); // new code must NOT reset the counter
    expect(await store.check('a@x.com', '000000')).toBe('LOCKED');
  });

  it('locks for 15 minutes after 5 bad attempts, even for the right code and for new sends', async () => {
    await store.reserveSend('a@x.com');
    await store.set('a@x.com', '111111', 300_000);
    for (let i = 0; i < OTP_MAX_ATTEMPTS; i++) await store.check('a@x.com', '000000');
    expect(await store.check('a@x.com', '111111')).toBe('LOCKED');
    expect(await store.reserveSend('a@x.com')).toBe('RATE_LIMITED');
    vi.advanceTimersByTime(OTP_LOCK_MS + 1000);
    expect(await store.reserveSend('a@x.com')).toBe('OK');
    await store.set('a@x.com', '333333', 300_000);
    expect(await store.check('a@x.com', '333333')).toBe('OK');
  });

  it('accepts the right code, rejects wrong-length input, and success clears failures', async () => {
    await store.reserveSend('a@x.com');
    await store.set('a@x.com', '123456', 300_000);
    expect(await store.check('a@x.com', '12345')).toBe('MISMATCH');
    expect(await store.check('a@x.com', '1234567890')).toBe('MISMATCH');
    expect(await store.check('a@x.com', ' 123456 ')).toBe('OK');
    await store.delete('a@x.com');
    expect(await store.check('a@x.com', '123456')).toBe('MISSING');
  });

  it('expires codes', async () => {
    await store.set('a@x.com', '123456', 1000);
    vi.advanceTimersByTime(2000);
    expect(await store.check('a@x.com', '123456')).toBe('EXPIRED');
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

  it('reset-password: attempts survive a new code and the email locks after 5 bad guesses', async () => {
    const e = email();
    mockFindUnique.mockResolvedValue({ id: 'u1', email: e, role: 'STUDENT', passwordHash: 'x' });
    await request(app).post('/api/auth/forgot-password').send({ email: e });
    const code1 = lastCode();
    const wrong = code1 === '000000' ? '000001' : '000000';
    const reset = (otp: string) =>
      request(app).post('/api/auth/reset-password').send({ email: e, otp, newPassword: 'longenough1' });

    for (let i = 0; i < OTP_MAX_ATTEMPTS - 2; i++) expect((await reset(wrong)).status).toBe(400);
    await request(app).post('/api/auth/forgot-password').send({ email: e }); // new code
    const code2 = lastCode();
    const wrong2 = code2 === '000000' ? '000001' : '000000';
    expect((await reset(wrong2)).status).toBe(400); // 4th failure overall
    const locked = await reset(wrong2); // 5th failure overall -> lock
    expect(locked.status).toBe(400);
    expect(locked.body.error).toMatch(/too many incorrect attempts/i);
    // Even the correct code is refused while locked, and new codes are not sent.
    expect((await reset(code2)).status).toBe(400);
    const again = await request(app).post('/api/auth/forgot-password').send({ email: e });
    expect(again.status).toBe(429);
  });
});
