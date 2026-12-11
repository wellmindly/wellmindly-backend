import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';

vi.unmock('../lib/authState');

// The per-IP limiter would answer 429 to these many sign-ins from one test process.
vi.hoisted(() => { process.env.AUTH_RATE_LIMIT_MAX = '0'; });
const h = vi.hoisted(() => ({ userFindUnique: vi.fn(), userUpdate: vi.fn(), sendEmail: vi.fn() }));
vi.mock('../lib/prisma', () => ({
  default: {
    user: { findUnique: (a: any) => h.userFindUnique(a), update: (a: any) => h.userUpdate(a), findFirst: vi.fn() },
    deviceToken: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    counselorProfile: { findUnique: vi.fn() },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
  },
}));
vi.mock('../utils/mailer', async (orig) => ({ ...(await orig<any>()), sendEmail: (a: any) => h.sendEmail(a) }));

import app from '../app';
import { signToken, verifyToken, passwordFingerprint } from '../lib/jwt';
import { isTokenStillValid, clearAuthStateCache, keepSessionAfterPasswordChange } from '../lib/authState';
import { loginFailures, counselorResetRequests, LOGIN_MAX_FAILURES, AttemptLimiter } from '../lib/attemptLimiter';
import { MemoryThrottleStore } from '../lib/authThrottleStore';

const SECRET = process.env.JWT_SECRET || 'test-secret';
const HASH = bcrypt.hashSync('correct-horse', 4);

beforeEach(async () => {
  vi.clearAllMocks();
  clearAuthStateCache();
  await loginFailures.reset();
  await counselorResetRequests.reset();
  h.sendEmail.mockResolvedValue(true);
});

describe('session revocation by password fingerprint', () => {
  const dbUser = (over: any = {}) => ({
    role: 'STUDENT', deletedAt: null, passwordHash: HASH, universityId: null, counselorProfile: null, ...over,
  });
  const tok = (over: any = {}) => ({ sub: 'u1', email: 'a@b.c', role: 'STUDENT', universityId: null, pv: passwordFingerprint(HASH), ...over });

  it('accepts a token whose fingerprint matches the stored hash', async () => {
    h.userFindUnique.mockResolvedValue(dbUser());
    expect(await isTokenStillValid(tok())).toBe(true);
  });

  it('rejects a token issued before the password changed', async () => {
    h.userFindUnique.mockResolvedValue(dbUser({ passwordHash: bcrypt.hashSync('new-password', 4) }));
    expect(await isTokenStillValid(tok())).toBe(false);
  });

  it('keeps tokens issued before the claim existed valid (no one is signed out by the rollout)', async () => {
    h.userFindUnique.mockResolvedValue(dbUser({ passwordHash: bcrypt.hashSync('new-password', 4) }));
    const { pv: _pv, ...legacy } = tok();
    expect(await isTokenStillValid(legacy)).toBe(true);
  });

  it('works for accounts with no password (Google or Apple sign-in)', async () => {
    h.userFindUnique.mockResolvedValue(dbUser({ passwordHash: null }));
    expect(await isTokenStillValid(tok({ pv: passwordFingerprint(null) }))).toBe(true);
    clearAuthStateCache();
    h.userFindUnique.mockResolvedValue(dbUser({ passwordHash: HASH }));
    expect(await isTokenStillValid(tok({ pv: passwordFingerprint(null) }))).toBe(false);
  });

  it('the fingerprint is keyed and short, and does not contain the hash', () => {
    const fp = passwordFingerprint(HASH);
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
    expect(HASH).not.toContain(fp);
    expect(passwordFingerprint('a')).not.toBe(passwordFingerprint('b'));
  });

  it('university staff must still belong to the university named in the token', async () => {
    h.userFindUnique.mockResolvedValue(dbUser({ role: 'UNIVERSITY', universityId: 'uni-1' }));
    expect(await isTokenStillValid(tok({ role: 'UNIVERSITY', universityId: 'uni-1' }))).toBe(true);
    expect(await isTokenStillValid(tok({ role: 'UNIVERSITY', universityId: 'uni-2' }))).toBe(false);
    expect(await isTokenStillValid(tok({ role: 'UNIVERSITY', universityId: null }))).toBe(false);
  });

  it('other roles are not tied to the university claim', async () => {
    h.userFindUnique.mockResolvedValue(dbUser({ universityId: 'uni-9' }));
    expect(await isTokenStillValid(tok({ universityId: 'uni-1' }))).toBe(true);
  });

  it('a session whose own holder changed the password carries on; another token does not', async () => {
    h.userFindUnique.mockResolvedValue(dbUser({ passwordHash: bcrypt.hashSync('new-password', 4) }));
    keepSessionAfterPasswordChange('raw-token-1', Date.now() + 60_000);
    expect(await isTokenStillValid(tok(), 'raw-token-1')).toBe(true);
    expect(await isTokenStillValid(tok(), 'raw-token-2')).toBe(false);
    keepSessionAfterPasswordChange('raw-token-3', Date.now() - 1);
    expect(await isTokenStillValid(tok(), 'raw-token-3')).toBe(false);
  });

  it('end to end: an old token stops working at the middleware, a new one works', async () => {
    h.userFindUnique.mockResolvedValue(dbUser({ role: 'ADMIN', passwordHash: bcrypt.hashSync('new-password', 4) }));
    const oldTok = signToken({ sub: 'u1', email: 'a@b.c', role: 'ADMIN', universityId: null, pv: passwordFingerprint(HASH) });
    const newTok = signToken({ sub: 'u1', email: 'a@b.c', role: 'ADMIN', universityId: null, pv: passwordFingerprint(bcrypt.hashSync('new-password', 4)) });
    // fingerprints of two separate hashes of the same password differ, so use the stored hash itself
    const stored = bcrypt.hashSync('new-password', 4);
    h.userFindUnique.mockResolvedValue(dbUser({ role: 'ADMIN', passwordHash: stored }));
    const goodTok = signToken({ sub: 'u1', email: 'a@b.c', role: 'ADMIN', universityId: null, pv: passwordFingerprint(stored) });
    const bad = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${oldTok}`);
    expect(bad.status).toBe(401);
    expect(newTok).toBeTruthy();
    clearAuthStateCache();
    h.userFindUnique.mockResolvedValue(dbUser({ role: 'ADMIN', passwordHash: stored, email: 'a@b.c', firstName: 'A', lastName: 'B' }));
    const good = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${goodTok}`);
    expect(good.status).not.toBe(401);
  });
});

describe('JWT algorithm is pinned to HS256', () => {
  const payload = { sub: 'u1', email: 'a@b.c', role: 'STUDENT', universityId: null };
  it('accepts HS256', () => {
    expect(verifyToken(jwt.sign(payload, SECRET, { algorithm: 'HS256' })).sub).toBe('u1');
  });
  it('rejects HS512 and HS384 signed with the same secret', () => {
    expect(() => verifyToken(jwt.sign(payload, SECRET, { algorithm: 'HS512' }))).toThrow();
    expect(() => verifyToken(jwt.sign(payload, SECRET, { algorithm: 'HS384' }))).toThrow();
  });
  it('rejects alg none', () => {
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.`;
    expect(() => verifyToken(none)).toThrow();
  });
  it('issued tokens are HS256', () => {
    const t = signToken({ ...payload, pv: 'x' });
    expect(JSON.parse(Buffer.from(t.split('.')[0], 'base64url').toString()).alg).toBe('HS256');
  });
});

describe('per-email sign-in lockout', () => {
  const user = (email: string, role = 'STUDENT') => ({ id: 'u-1', email, role, passwordHash: HASH, firstName: 'A', lastName: 'B', universityId: null, university: null, counselorProfile: null });
  const login = (email: string, password = 'wrong') => request(app).post('/api/auth/login').send({ email, password });

  it('locks after 10 failures with a Retry-After header, without saying whether the account exists', async () => {
    h.userFindUnique.mockResolvedValue(null); // unknown address
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) expect((await login('ghost@example.test')).status).toBe(401);
    const locked = await login('ghost@example.test');
    expect(locked.status).toBe(429);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);

    // A real account answers the same way.
    h.userFindUnique.mockResolvedValue(user('real@example.test'));
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) expect((await login('real@example.test')).status).toBe(401);
    const lockedReal = await login('real@example.test');
    expect(lockedReal.status).toBe(429);
    expect(lockedReal.body).toEqual(locked.body);
  }, 30000);

  it('even the right password is refused while locked, and the lock does not touch other addresses', async () => {
    h.userFindUnique.mockResolvedValue(user('a1@example.test'));
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) await login('a1@example.test');
    expect((await login('a1@example.test', 'correct-horse')).status).toBe(429);
    h.userFindUnique.mockResolvedValue(user('b1@example.test'));
    expect((await login('b1@example.test', 'correct-horse')).status).toBe(200);
  }, 30000);

  it('is case-insensitive on the address', async () => {
    h.userFindUnique.mockResolvedValue(null);
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) await login(i % 2 ? 'Case@Example.test' : 'case@example.test');
    expect((await login(' CASE@example.test ')).status).toBe(429);
  }, 30000);

  it('a successful sign-in clears the count', async () => {
    h.userFindUnique.mockResolvedValue(user('c1@example.test'));
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await login('c1@example.test');
    expect((await login('c1@example.test', 'correct-horse')).status).toBe(200);
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) expect((await login('c1@example.test')).status).toBe(401);
  }, 30000);

  it('counselor sign-in shares the lockout and uses its own error envelope', async () => {
    h.userFindUnique.mockResolvedValue(null);
    const cl = (e: string) => request(app).post('/api/v1/counselors/login').send({ email: e, password: 'x' });
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) expect((await cl('cg@example.test')).status).toBe(401);
    const locked = await cl('cg@example.test');
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
  }, 30000);

  it('the emailed reset still works while the address is locked, and clears the lock', async () => {
    const e = 'locked-reset@example.test';
    h.userFindUnique.mockResolvedValue(user(e));
    h.userUpdate.mockResolvedValue({ id: 'u-1' });
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) await login(e);
    expect((await login(e, 'correct-horse')).status).toBe(429);

    expect((await request(app).post('/api/auth/forgot-password').send({ email: e })).status).toBe(200);
    const html = String(h.sendEmail.mock.calls[h.sendEmail.mock.calls.length - 1][0].html);
    const code = html.match(/\b\d{6}\b/)?.[0];
    expect(code).toBeTruthy();
    const reset = await request(app).post('/api/auth/reset-password').send({ email: e, otp: code, newPassword: 'brand-new-pass' });
    expect(reset.status).toBe(200);
    // The mocked user still carries the old hash, so the old password proves the lock is gone.
    expect((await login(e, 'correct-horse')).status).toBe(200);
  }, 30000);

  it('window expiry lets attempts through again', async () => {
    const l = new AttemptLimiter('test_window', 2, 1000, new MemoryThrottleStore());
    await l.record('k', 0);
    await l.record('k', 10);
    expect(await l.retryAfterSeconds('k', 500)).toBeGreaterThan(0);
    expect(await l.retryAfterSeconds('k', 1001)).toBe(0);
  });
});

describe('unknown email costs a password check too', () => {
  it('runs bcrypt.compare for an unknown address on both logins', async () => {
    const spy = vi.spyOn(bcrypt, 'compare');
    h.userFindUnique.mockResolvedValue(null);
    await request(app).post('/api/auth/login').send({ email: 'nobody1@example.test', password: 'x' });
    expect(spy).toHaveBeenCalledTimes(1);
    await request(app).post('/api/v1/counselors/login').send({ email: 'nobody2@example.test', password: 'x' });
    expect(spy).toHaveBeenCalledTimes(2);
    // A student account on the counselor login, and a passwordless account, do the same work.
    h.userFindUnique.mockResolvedValue({ id: 'u', role: 'STUDENT', passwordHash: HASH, counselorProfile: null });
    await request(app).post('/api/v1/counselors/login').send({ email: 'nobody3@example.test', password: 'x' });
    expect(spy).toHaveBeenCalledTimes(3);
    h.userFindUnique.mockResolvedValue({ id: 'u', role: 'STUDENT', passwordHash: null, university: null });
    await request(app).post('/api/auth/login').send({ email: 'nobody4@example.test', password: 'x' });
    expect(spy).toHaveBeenCalledTimes(4);
    spy.mockRestore();
  });
});

describe('counselor passwords: 8 characters for new ones', () => {
  it('reset-password refuses 7 characters, accepts the length check at 8', async () => {
    const short = await request(app).post('/api/v1/counselors/reset-password').send({ token: 't', newPassword: '1234567' });
    expect(short.status).toBe(400);
    expect(short.body.error.message).toMatch(/8 characters/);
    h.userFindUnique.mockResolvedValue(null);
    const ok = await request(app).post('/api/v1/counselors/reset-password').send({ token: 't', newPassword: '12345678', email: 'x@example.test' });
    expect(ok.body.error.code).toBe('INVALID_TOKEN'); // got past the length check
  });

  const counselorToken = (pv?: string) => signToken({ sub: 'c1', email: 'c@example.test', role: 'COUNSELOR', universityId: null, ...(pv ? { pv } : {}) });
  const counselorRow = () => ({ id: 'c1', email: 'c@example.test', role: 'COUNSELOR', deletedAt: null, passwordHash: HASH, universityId: null, counselorProfile: { status: 'ACTIVE', deletedAt: null } });

  it('/me/account refuses a 7 character new password but still signs the holder in with the old rules otherwise', async () => {
    h.userFindUnique.mockResolvedValue(counselorRow());
    const res = await request(app).put('/api/v1/counselors/me/account').set('Authorization', `Bearer ${counselorToken()}`).send({ currentPassword: 'correct-horse', newPassword: '1234567' });
    expect(res.status).toBe(400);
    expect(h.userUpdate).not.toHaveBeenCalled();
  });

  it('changing the password keeps the calling session alive, ends other sessions, and returns a fresh token', async () => {
    const oldPv = passwordFingerprint(HASH);
    h.userFindUnique.mockResolvedValue(counselorRow());
    let newHash = '';
    h.userUpdate.mockImplementation(async ({ data }: any) => {
      newHash = data.passwordHash;
      // From now on the database holds the new hash.
      h.userFindUnique.mockResolvedValue({ ...counselorRow(), passwordHash: newHash });
      return { id: 'c1', email: 'c@example.test', firstName: 'C', lastName: 'D', role: 'COUNSELOR', timezone: 'UTC' };
    });
    const mine = counselorToken(oldPv);
    const res = await request(app).put('/api/v1/counselors/me/account').set('Authorization', `Bearer ${mine}`).send({ currentPassword: 'correct-horse', newPassword: 'a-new-password' });
    expect(res.status).toBe(200);
    expect(res.body.data.token).toBeTruthy();
    expect(verifyToken(res.body.data.token).pv).toBe(passwordFingerprint(newHash));

    // The caller's own token and the fresh token still work; a different old-fingerprint token does not.
    const other = jwt.sign({ sub: 'c1', email: 'c@example.test', role: 'COUNSELOR', universityId: null, pv: oldPv, jti: 'other' }, SECRET, { algorithm: 'HS256' });
    const get = (t: string) => request(app).get('/api/v1/counselors/me/exceptions').set('Authorization', `Bearer ${t}`);
    expect((await get(mine)).status).not.toBe(401);
    expect((await get(res.body.data.token)).status).not.toBe(401);
    expect((await get(other)).status).toBe(401);
  });
});

describe('counselor forgot-password throttle', () => {
  it('sends at most 3 links per address per window and answers the same each time', async () => {
    h.userFindUnique.mockResolvedValue({ id: 'c1', email: 'ft@example.test', role: 'COUNSELOR', firstName: 'F', lastName: 'T', passwordHash: HASH, counselorProfile: { status: 'ACTIVE' } });
    const bodies: any[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await request(app).post('/api/v1/counselors/forgot-password').send({ email: i % 2 ? 'FT@example.test' : 'ft@example.test' });
      expect(res.status).toBe(200);
      bodies.push(res.body.data?.message ?? res.body.message);
    }
    expect(h.sendEmail).toHaveBeenCalledTimes(3);
    expect(new Set(bodies).size).toBe(1);
  }, 30000);
});

describe('request bodies and errors', () => {
  it('malformed JSON is a 400, not a 500', async () => {
    const res = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{"email": "a@b.c", ');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
    const res2 = await request(app).post('/api/quizzes/submit').set('Content-Type', 'application/json').send('{nope');
    expect(res2.status).toBe(400);
  });

  it('/api/auth/* refuses a body over 32 KB before any handler runs', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: 'a@example.test', password: 'x'.repeat(40 * 1024) });
    expect(res.status).toBe(413);
    expect(h.userFindUnique).not.toHaveBeenCalled();
  });

  it('a normal login body is still accepted', async () => {
    h.userFindUnique.mockResolvedValue(null);
    const res = await request(app).post('/api/auth/login').send({ email: 'ok@example.test', password: 'x'.repeat(200) });
    expect(res.status).toBe(401);
  });

  describe('database errors in the global handler', () => {
    let spy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => { spy = vi.spyOn(console, 'error').mockImplementation(() => {}); });
    afterEach(() => spy.mockRestore());

    it('logs the code and model, not the failed query with its values', async () => {
      const tokenRow = { role: 'COUNSELOR', deletedAt: null, passwordHash: HASH, universityId: null, counselorProfile: { status: 'ACTIVE', deletedAt: null } };
      h.userFindUnique.mockResolvedValue(tokenRow);
      const { default: prisma } = await import('../lib/prisma');
      (prisma.counselorProfile.findUnique as any).mockRejectedValue(
        Object.assign(new Error('Invalid `prisma.counselorProfile.findUnique()` invocation: where: { userId: "secret-student@example.test" }'), {
          name: 'PrismaClientKnownRequestError', code: 'P2010', clientVersion: '7', meta: { modelName: 'CounselorProfile', target: 'secret-student@example.test' },
        })
      );
      const t = signToken({ sub: 'c1', email: 'c@example.test', role: 'COUNSELOR', universityId: null });
      const res = await request(app).get('/api/v1/counselors/me/exceptions').set('Authorization', `Bearer ${t}`);
      expect(res.status).toBe(500);
      const logged = JSON.stringify(spy.mock.calls);
      expect(logged).not.toContain('secret-student');
      expect(logged).toContain('P2010');
      expect(logged).toContain('CounselorProfile');
    });
  });
});
