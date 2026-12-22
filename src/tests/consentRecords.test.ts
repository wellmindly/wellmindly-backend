import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';

// Real database. Consent records: sign-up, Google and Apple sign-in store which versions of the
// Terms and Privacy Policy were accepted; university staff accept their notice in the portal.

const tag = `consent${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const google = vi.hoisted(() => {
  process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'ci-google-client.apps.example.test';
  return { email: '' };
});
vi.mock('google-auth-library', () => ({
  OAuth2Client: class {
    async verifyIdToken() {
      return { getPayload: () => ({ sub: `g-${google.email}`, email: google.email, email_verified: true, given_name: 'Gia', family_name: 'Test' }) };
    }
  },
}));
vi.mock('../utils/emailQueue', () => ({ queueEmail: vi.fn() }));
vi.mock('../utils/mailer', async (orig) => ({ ...(await orig<object>()), sendEmail: vi.fn().mockResolvedValue(true) }));
// Registration needs a verified code; every code is accepted here.
vi.mock('../lib/otpStore', async (orig) => {
  const real = await orig<typeof import('../lib/otpStore')>();
  class AcceptingOtpStore extends real.OtpStore {
    async consume(): Promise<'OK'> {
      return 'OK';
    }
  }
  return { ...real, OtpStore: AcceptingOtpStore };
});

import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';
import { POLICY_VERSIONS } from '../lib/policyVersions';
import { __setAppleJwksFetcher } from '../lib/appleAuth';

const emails: string[] = [];
const email = (who: string) => {
  const e = `${tag}-${who}@example.test`;
  emails.push(e);
  return e;
};
const rowsFor = (userId: string) =>
  prisma.consentRecord.findMany({ where: { userId }, orderBy: { document: 'asc' }, select: { document: true, version: true, source: true } });

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { in: emails } } }); // consent rows cascade
});

describe('Terms and Privacy consent at sign-up and sign-in', () => {
  it('sign-up records the current Terms and Privacy versions, readable at GET /students/me/consents', async () => {
    const res = await request(app).post('/api/auth/register').send({
      email: email('signup'), password: 'QaConsent!2026', firstName: 'Sam', lastName: 'Up', otp: '123456',
    });
    expect(res.status).toBe(201);
    expect(await rowsFor(res.body.user.id)).toEqual([
      { document: 'privacy', version: POLICY_VERSIONS.privacy, source: 'signup' },
      { document: 'terms', version: POLICY_VERSIONS.terms, source: 'signup' },
    ]);
    const me = await request(app).get('/api/students/me/consents').set('Authorization', `Bearer ${res.body.token}`);
    expect(me.status).toBe(200);
    expect(me.body.current).toEqual({ terms: POLICY_VERSIONS.terms, privacy: POLICY_VERSIONS.privacy });
    expect(me.body.consents.map((c: any) => `${c.document}@${c.version}:${c.source}`).sort()).toEqual([
      `privacy@${POLICY_VERSIONS.privacy}:signup`,
      `terms@${POLICY_VERSIONS.terms}:signup`,
    ]);
    expect(typeof me.body.consents[0].acceptedAt).toBe('string');
  });

  it('a failed consent write never blocks sign-up, and the log names no one', async () => {
    const spy = vi.spyOn(prisma.consentRecord, 'createMany').mockRejectedValueOnce(Object.assign(new Error('db down for ci@example.test'), { code: 'P1001' }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const addr = email('signup-fail');
    const res = await request(app).post('/api/auth/register').send({
      email: addr, password: 'QaConsent!2026', firstName: 'Sam', lastName: 'Fail', otp: '123456',
    });
    expect(res.status).toBe(201);
    expect(res.body.token).toBeTruthy();
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('[consent] could not record terms+privacy (signup): P1001');
    expect(logged).not.toContain('@');
    spy.mockRestore();
    warn.mockRestore();
  });

  it('email and password sign-in records consent for students only', async () => {
    const bcrypt = require('bcrypt');
    const passwordHash = await bcrypt.hash('QaConsent!2026', 4);
    const stu = await prisma.user.create({ data: { email: email('signin'), firstName: 'Sig', lastName: 'In', role: 'STUDENT', passwordHash } });
    const uni = await prisma.user.create({ data: { email: email('signin-uni'), firstName: 'Uni', lastName: 'Staff', role: 'UNIVERSITY', passwordHash } });
    const res = await request(app).post('/api/auth/login').send({ email: stu.email, password: 'QaConsent!2026' });
    expect(res.status).toBe(200);
    expect(await rowsFor(stu.id)).toEqual([
      { document: 'privacy', version: POLICY_VERSIONS.privacy, source: 'signin' },
      { document: 'terms', version: POLICY_VERSIONS.terms, source: 'signin' },
    ]);
    // A second sign-in keeps one row per version.
    expect((await request(app).post('/api/auth/login').send({ email: stu.email, password: 'QaConsent!2026' })).status).toBe(200);
    expect(await rowsFor(stu.id)).toHaveLength(2);
    // The university portal signs in here too, without the student Terms on screen.
    const uniRes = await request(app).post('/api/auth/login').send({ email: uni.email, password: 'QaConsent!2026', role: 'UNIVERSITY' });
    expect(uniRes.status).toBe(200);
    expect(await rowsFor(uni.id)).toEqual([]);
    // A wrong password records nothing.
    const other = await prisma.user.create({ data: { email: email('signin-wrong'), firstName: 'W', lastName: 'Rong', role: 'STUDENT', passwordHash } });
    expect((await request(app).post('/api/auth/login').send({ email: other.email, password: 'wrong-password-1' })).status).toBe(401);
    expect(await rowsFor(other.id)).toEqual([]);
  });

  it('Google sign-in records consent once per version, however often the student signs in', async () => {
    google.email = email('google');
    const first = await request(app).post('/api/auth/google/callback').send({ idToken: 'ci-google-token' });
    expect(first.status).toBe(200);
    const again = await request(app).post('/api/auth/google/callback').send({ idToken: 'ci-google-token' });
    expect(again.status).toBe(200);
    expect(await rowsFor(first.body.user.id)).toEqual([
      { document: 'privacy', version: POLICY_VERSIONS.privacy, source: 'google' },
      { document: 'terms', version: POLICY_VERSIONS.terms, source: 'google' },
    ]);
  });

  it('a new policy version adds a row and keeps the earlier one', async () => {
    google.email = email('google-v2');
    const first = await request(app).post('/api/auth/google/callback').send({ idToken: 'ci-google-token' });
    const versions = POLICY_VERSIONS as unknown as Record<string, string>;
    const old = versions.privacy;
    versions.privacy = '2099-01-01';
    try {
      await request(app).post('/api/auth/google/callback').send({ idToken: 'ci-google-token' });
    } finally {
      versions.privacy = old;
    }
    const rows = await rowsFor(first.body.user.id);
    expect(rows.filter((r) => r.document === 'privacy').map((r) => r.version).sort()).toEqual([old, '2099-01-01']);
    expect(rows.filter((r) => r.document === 'terms')).toHaveLength(1);
  });

  it('Apple sign-in records consent', async () => {
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'kidc', alg: 'RS256', use: 'sig' };
    __setAppleJwksFetcher(async () => [jwk as any]);
    const addr = email('apple');
    const idToken = jwt.sign(
      { iss: 'https://appleid.apple.com', aud: 'com.wellmindly.app', sub: `apple-${tag}`, email: addr, email_verified: 'true', nonce: 'n1' },
      pair.privateKey,
      { algorithm: 'RS256', keyid: 'kidc', expiresIn: '5m' }
    );
    const res = await request(app).post('/api/auth/apple/callback').send({ idToken, nonce: 'n1', firstName: 'Ana', lastName: 'Pple' });
    expect(res.status).toBe(200);
    expect(await rowsFor(res.body.user.id)).toEqual([
      { document: 'privacy', version: POLICY_VERSIONS.privacy, source: 'apple' },
      { document: 'terms', version: POLICY_VERSIONS.terms, source: 'apple' },
    ]);
  });

  it('GET /students/me/consents is for students only', async () => {
    const uni = await prisma.user.create({ data: { email: email('uni-consents'), firstName: 'U', lastName: 'Staff', role: 'UNIVERSITY' } });
    const token = signToken({ sub: uni.id, email: uni.email, role: 'UNIVERSITY', universityId: null } as any);
    const res = await request(app).get('/api/students/me/consents').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
    expect((await request(app).get('/api/students/me/consents')).status).toBe(401);
  });
});

describe('university staff notice', () => {
  let token = '';
  let studentToken = '';
  let userId = '';
  beforeAll(async () => {
    const uni = await prisma.user.create({ data: { email: email('uni'), firstName: 'U', lastName: 'Staff', role: 'UNIVERSITY' } });
    userId = uni.id;
    token = signToken({ sub: uni.id, email: uni.email, role: 'UNIVERSITY', universityId: null } as any);
    const stu = await prisma.user.create({ data: { email: email('stu'), firstName: 'S', lastName: 'Tudent', role: 'STUDENT' } });
    studentToken = signToken({ sub: stu.id, email: stu.email, role: 'STUDENT', universityId: null } as any);
  });
  const get = (t = token) => request(app).get('/api/university/me/notice').set('Authorization', `Bearer ${t}`);
  const post = (body: object, t = token) => request(app).post('/api/university/me/notice').set('Authorization', `Bearer ${t}`).send(body);

  it('is not accepted until the user accepts the current version', async () => {
    expect((await get()).body).toEqual({ version: POLICY_VERSIONS.university_staff_notice, accepted: false });
    expect((await post({})).status).toBe(400);
    const stale = await post({ version: '2000-01-01' });
    expect(stale.status).toBe(409);
    expect(stale.body.version).toBe(POLICY_VERSIONS.university_staff_notice);
    expect((await get()).body.accepted).toBe(false);

    const ok = await post({ version: POLICY_VERSIONS.university_staff_notice });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ version: POLICY_VERSIONS.university_staff_notice, accepted: true });
    expect((await get()).body.accepted).toBe(true);
    // Accepting twice keeps one row with the first time.
    expect((await post({ version: POLICY_VERSIONS.university_staff_notice })).status).toBe(200);
    const rows = await prisma.consentRecord.findMany({ where: { userId, document: 'university_staff_notice' } });
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe('portal');
  });

  it('a new notice version asks again', async () => {
    const versions = POLICY_VERSIONS as unknown as Record<string, string>;
    const old = versions.university_staff_notice;
    versions.university_staff_notice = '2099-02-02';
    try {
      expect((await get()).body).toEqual({ version: '2099-02-02', accepted: false });
    } finally {
      versions.university_staff_notice = old;
    }
    expect((await get()).body.accepted).toBe(true);
  });

  it('a failed write is an error, never a silent "accepted"', async () => {
    const versions = POLICY_VERSIONS as unknown as Record<string, string>;
    const old = versions.university_staff_notice;
    versions.university_staff_notice = '2099-03-03';
    const spy = vi.spyOn(prisma.consentRecord, 'createMany').mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'P1001' }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await post({ version: '2099-03-03' });
      expect(res.status).toBe(500);
      expect((await get()).body.accepted).toBe(false);
    } finally {
      versions.university_staff_notice = old;
      spy.mockRestore();
      warn.mockRestore();
    }
  });

  it('is for university users only', async () => {
    expect((await get(studentToken)).status).toBe(403);
    expect((await post({ version: POLICY_VERSIONS.university_staff_notice }, studentToken)).status).toBe(403);
    expect((await request(app).get('/api/university/me/notice')).status).toBe(401);
  });
});
