import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../app';
import { signToken } from '../lib/jwt';
import { resetRateLimitStoresForTesting } from '../middleware/waitlistProtection';
import {
  FORM_TOKEN_MAX_AGE_MS,
  checkFormToken,
  issueFormToken,
  resetFormTokensForTesting,
} from '../utils/formToken';

let contacts: any[] = [];
let archived: any[] = [];

vi.mock('../utils/mailer', () => ({
  sendEmail: vi.fn().mockResolvedValue({ id: 'mock-mail-id' }),
  getOtpTemplate: vi.fn().mockReturnValue('<html></html>'),
}));
vi.mock('../utils/emailQueue', () => ({ queueEmail: vi.fn() }));

// Only the shapes the code under test uses. Newsletter where-clauses are not
// evaluated here (newsletterAudience.test.ts covers them on a real database):
// every stored row is a newsletter row, and findMany for archive-unconfirmed
// filters with the audience helper itself.
vi.mock('../lib/prisma', async () => {
  const { audienceOf } = await import('../services/newsletterAudience');
  return {
    default: {
      $executeRawUnsafe: vi.fn().mockResolvedValue(0),
      $queryRawUnsafe: vi.fn().mockResolvedValue([]),
      auditLog: { create: vi.fn().mockResolvedValue({}) },
      user: { findFirst: vi.fn().mockResolvedValue(null), findUnique: vi.fn().mockResolvedValue(null) },
      contactRequest: {
        create: vi.fn().mockImplementation(async ({ data }: any) => {
          const row = { id: `cr-${contacts.length + 1}`, createdAt: new Date(), ...data };
          contacts.push(row);
          return row;
        }),
        findFirst: vi.fn().mockImplementation(async ({ where }: any) =>
          contacts.find((r) => !where?.subscriptionKey || r.subscriptionKey === where.subscriptionKey) || null
        ),
        findMany: vi.fn().mockImplementation(async ({ where }: any) => {
          const audienceClause = where?.AND?.[1];
          if (audienceClause?.status === 'PENDING') return contacts.filter((r) => audienceOf(r) === 'expired');
          if (audienceClause?.status?.not === 'PENDING') return contacts.filter((r) => audienceOf(r) === 'legacy');
          return [...contacts];
        }),
        update: vi.fn().mockImplementation(async ({ where, data }: any) => {
          const row = contacts.find((r) => r.id === where.id);
          Object.assign(row, data);
          return row;
        }),
        deleteMany: vi.fn().mockImplementation(async ({ where }: any) => {
          const ids: string[] = where.id.in;
          const before = contacts.length;
          contacts = contacts.filter((r) => !ids.includes(r.id));
          return { count: before - contacts.length };
        }),
      },
      archivedFakeContactRequest: {
        createMany: vi.fn().mockImplementation(async ({ data }: any) => {
          archived.push(...data);
          return { count: data.length };
        }),
      },
    },
  };
});

const signup = (extra: Record<string, unknown> = {}) => ({
  name: 'Newsletter Subscriber',
  email: 'asha.rao@example.edu',
  subject: 'Waitlist: Human Counselling for All Students',
  message: 'Requested newsletter notification.',
  hp_confirm: '',
  ...extra,
});

const adminAuth = { Authorization: `Bearer ${signToken({ sub: 'admin-1', email: 'admin@example.test', role: 'ADMIN', universityId: null })}` };

beforeEach(() => {
  contacts = [];
  archived = [];
  resetRateLimitStoresForTesting();
  resetFormTokensForTesting();
  vi.clearAllMocks();
});

describe('form token', () => {
  const t0 = 1_800_000_000_000;

  it('accepts a token once it is at least 3 seconds old', () => {
    const token = issueFormToken(t0);
    expect(checkFormToken(token, t0 + 2_999, false)).toBe('too_fast');
    expect(checkFormToken(token, t0 + 3_000)).toBe('ok');
  });

  it('is single use', () => {
    const token = issueFormToken(t0);
    expect(checkFormToken(token, t0 + 5_000)).toBe('ok');
    expect(checkFormToken(token, t0 + 6_000)).toBe('reused');
  });

  it('expires after two hours', () => {
    expect(checkFormToken(issueFormToken(t0), t0 + FORM_TOKEN_MAX_AGE_MS + 1)).toBe('expired');
  });

  it('rejects missing, malformed and tampered tokens', () => {
    expect(checkFormToken(undefined, t0)).toBe('missing');
    expect(checkFormToken('', t0)).toBe('missing');
    expect(checkFormToken('abc', t0)).toBe('malformed');
    const [, nonce, sig] = issueFormToken(t0).split('.');
    // Backdating the issue time to skip the wait breaks the signature.
    expect(checkFormToken(`${(t0 - 60_000).toString(36)}.${nonce}.${sig}`, t0)).toBe('bad_signature');
  });

  it('is served by GET /api/contacts/form-token without caching', async () => {
    const res = await request(app).get('/api/contacts/form-token');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(checkFormToken(res.body.token, Date.now() + 5_000, false)).toBe('ok');
  });
});

describe('newsletter signup needs a form token', () => {
  it('a script posting straight to the API gets a success reply but nothing is stored or sent', async () => {
    const { sendEmail } = await import('../utils/mailer');
    const res = await request(app).post('/api/contacts/general').send(signup({ email: 'victim@gmx.de' }));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(contacts).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('a token fetched and used within 3 seconds is dropped', async () => {
    const res = await request(app).post('/api/contacts/general').send(signup({ formToken: issueFormToken() }));
    expect(res.status).toBe(200);
    expect(contacts).toHaveLength(0);
  });

  it('a replayed token is dropped the second time', async () => {
    const formToken = issueFormToken(Date.now() - 5_000);
    const first = await request(app).post('/api/contacts/general').send(signup({ formToken }));
    expect(first.status).toBe(201);
    await request(app).post('/api/contacts/general').send(signup({ email: 'second@example.edu', formToken }));
    expect(contacts.map((c) => c.normalizedEmail)).toEqual(['asha.rao@example.edu']);
  });

  it('a person with a valid token is stored as PENDING and sent a confirmation email', async () => {
    const { sendEmail } = await import('../utils/mailer');
    const res = await request(app)
      .post('/api/contacts/general')
      .send(signup({ formToken: issueFormToken(Date.now() - 5_000) }));
    expect(res.status).toBe(201);
    expect(contacts[0].status).toBe('PENDING');
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('resend-verification also needs a token', async () => {
    const { sendEmail } = await import('../utils/mailer');
    contacts.push({
      id: 'p1',
      normalizedEmail: 'asha.rao@example.edu',
      email: 'asha.rao@example.edu',
      status: 'PENDING',
      subscriptionKey: 'asha.rao@example.edu::waitlist: human counselling for all students',
    });
    await request(app).post('/api/contacts/resend-verification').send({ email: 'asha.rao@example.edu' });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('support inquiries do not need a token', async () => {
    const res = await request(app)
      .post('/api/contacts/general')
      .send({ name: 'Asha', email: 'asha.rao@example.edu', subject: 'Question about sessions', message: 'Hi', hp_confirm: '' });
    expect(res.status).toBe(201);
    expect(contacts).toHaveLength(1);
  });
});

describe('admin cleanup actions', () => {
  const hour = 60 * 60 * 1000;
  const base = { name: 'Newsletter Subscriber', subject: 'Waitlist: Human Counselling for All Students', message: 'm', createdAt: new Date(Date.now() - 48 * hour) };
  const confirmedFields = { status: 'VERIFIED', verifiedAt: new Date(), verificationExpiresAt: new Date() };

  it('Archive Bot Signups no longer marks kept rows VERIFIED, and never archives someone who confirmed', async () => {
    contacts.push(
      // looks like a bot, but clicked the confirmation link: kept
      { id: 'c1', ...base, email: 'xkcdqwrtz@example.com', normalizedEmail: 'xkcdqwrtz@example.com', ...confirmedFields },
      // looks like a bot, never confirmed: archived
      { id: 'b1', ...base, email: 'ubavucuqepi58@gmx.de', normalizedEmail: 'ubavucuqepi58@gmx.de', status: 'PENDING', verificationExpiresAt: new Date(Date.now() - hour) },
      // normal-looking, never confirmed: kept, and stays PENDING
      { id: 'p1', ...base, email: 'maria.schmidt@web.de', normalizedEmail: 'maria.schmidt@web.de', status: 'PENDING', verificationExpiresAt: new Date(Date.now() - hour) },
    );

    const res = await request(app).post('/api/contacts/general/newsletter/archive-fake-bots').set(adminAuth);
    expect(res.status).toBe(200);
    expect(res.body.botCount).toBe(1);
    expect(contacts.map((c) => c.id).sort()).toEqual(['c1', 'p1']);
    expect(contacts.find((c) => c.id === 'p1').status).toBe('PENDING');
    expect(archived.map((a) => a.originalId)).toEqual(['b1']);
  });

  it('keeps the confirmed row of a duplicate group even when it is not the earliest', async () => {
    contacts.push(
      { id: 'd1', ...base, email: 'dev.patel@example.edu', normalizedEmail: 'dev.patel@example.edu', status: 'PENDING', verificationExpiresAt: new Date(Date.now() - hour) },
      { id: 'd2', ...base, email: 'dev.patel@example.edu', normalizedEmail: 'dev.patel@example.edu', ...confirmedFields },
    );
    const res = await request(app).post('/api/contacts/general/newsletter/archive-fake-bots').set(adminAuth);
    expect(res.body.duplicateCount).toBe(1);
    expect(contacts.map((c) => c.id)).toEqual(['d2']);
  });

  it('archive-unconfirmed with scope expired moves only never-confirmed, expired signups', async () => {
    contacts.push(
      { id: 'c1', ...base, email: 'a@example.edu', ...confirmedFields },
      { id: 'w1', ...base, email: 'b@example.edu', status: 'PENDING', verificationExpiresAt: new Date(Date.now() + hour) },
      { id: 'e1', ...base, email: 'c@gmx.de', status: 'PENDING', verificationExpiresAt: new Date(Date.now() - hour) },
      { id: 'l1', ...base, email: 'd@aol.com', status: 'VERIFIED', verifiedAt: null, verificationExpiresAt: null },
    );
    const res = await request(app)
      .post('/api/contacts/general/newsletter/archive-unconfirmed')
      .set(adminAuth)
      .send({ scope: 'expired' });
    expect(res.status).toBe(200);
    expect(res.body.archivedCount).toBe(1);
    expect(contacts.map((c) => c.id).sort()).toEqual(['c1', 'l1', 'w1']);
    expect(archived[0]).toMatchObject({ originalId: 'e1', email: 'c@gmx.de' });
    expect(archived[0].classificationReasons).toMatch(/never confirmed/i);
  });

  it('archive-unconfirmed with scope legacy moves only rows that never clicked a link', async () => {
    contacts.push(
      { id: 'c1', ...base, email: 'a@example.edu', ...confirmedFields },
      { id: 'l1', ...base, email: 'd@aol.com', status: 'VERIFIED', verifiedAt: null, verificationExpiresAt: null },
    );
    const res = await request(app)
      .post('/api/contacts/general/newsletter/archive-unconfirmed')
      .set(adminAuth)
      .send({ scope: 'legacy' });
    expect(res.body.archivedCount).toBe(1);
    expect(contacts.map((c) => c.id)).toEqual(['c1']);
  });
});
