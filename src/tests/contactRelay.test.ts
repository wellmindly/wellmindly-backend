import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../app';
import { resetRateLimitStoresForTesting } from '../middleware/waitlistProtection';
import { resetFormTokensForTesting, issueFormToken } from '../utils/formToken';
import { resetMailBudgetsForTesting, MAIL_PER_RECIPIENT_PER_HOUR, MAIL_PER_IP_PER_HOUR, TEAM_NOTICES_PER_IP_PER_HOUR, plainForMail } from '../lib/mailBudget';
import { headerSafe } from '../utils/mailer';

const h = vi.hoisted(() => ({
  queueEmail: vi.fn(),
  sendEmail: vi.fn(),
  contactCreate: vi.fn(),
  contactFindFirst: vi.fn(),
  contactUpdate: vi.fn(),
  uniCreate: vi.fn(),
  counselorCreate: vi.fn(),
}));

vi.mock('../utils/emailQueue', () => ({ queueEmail: (a: any) => h.queueEmail(a) }));
vi.mock('../utils/mailer', async (orig) => ({ ...(await orig<any>()), sendEmail: (a: any) => h.sendEmail(a) }));
vi.mock('../lib/prisma', () => ({
  default: {
    contactRequest: { create: h.contactCreate, findFirst: h.contactFindFirst, update: h.contactUpdate },
    universityOnboarding: { create: h.uniCreate },
    counselorOnboarding: { create: h.counselorCreate },
    user: { findFirst: vi.fn().mockResolvedValue(null), findUnique: vi.fn().mockResolvedValue(null) },
    $executeRawUnsafe: vi.fn().mockResolvedValue(0),
  },
}));

const EVIL = 'Your account is locked, call +1 555 0100\r\nBcc: victim@example.test';
const tokenBody = () => ({ _t: Date.now() - 5000, formToken: issueFormToken(Date.now() - 5000) });
const sentSubjects = () => h.queueEmail.mock.calls.map((c) => c[0].subject);

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitStoresForTesting();
  resetFormTokensForTesting();
  resetMailBudgetsForTesting();
  h.sendEmail.mockResolvedValue(true);
  h.contactCreate.mockImplementation(async ({ data }: any) => ({ id: 'c1', ...data }));
  h.contactFindFirst.mockResolvedValue(null);
  h.uniCreate.mockImplementation(async ({ data }: any) => ({ id: 'u1', ...data }));
  h.counselorCreate.mockImplementation(async ({ data }: any) => ({ id: 'k1', ...data }));
});

const uni = (over: any = {}) => ({ name: 'Ann', email: 'ann@example.test', universityName: 'Uni', role: 'Dean', message: 'Hello', ...over });
const cou = (over: any = {}) => ({ name: 'Bo', email: 'bo@example.test', credentials: 'MSc', experience: 'Five years', message: 'Hi', ...over });

describe('public contact forms: fixed subject lines', () => {
  it('general inquiry: nothing the visitor typed is in either subject', async () => {
    const res = await request(app).post('/api/contacts/general').send({ name: EVIL, email: 'a1@example.test', subject: EVIL, message: 'Hello there', ...tokenBody() });
    expect(res.status).toBe(201);
    const subjects = sentSubjects();
    expect(subjects).toEqual(["We've received your message", '[Contact Request] New message']);
    expect(JSON.stringify(subjects)).not.toMatch(/locked|Bcc|555/);
    // The details are still in the team's body, escaped.
    const team = h.queueEmail.mock.calls.find((c) => c[0].subject.startsWith('[Contact'))![0];
    expect(team.html).toContain('Hello there');
  });

  it('university and counselor forms use fixed subjects', async () => {
    await request(app).post('/api/contacts/university').send(uni({ universityName: EVIL, name: EVIL }));
    await request(app).post('/api/contacts/counselor').send(cou({ name: EVIL, credentials: EVIL }));
    expect(sentSubjects()).toEqual([
      'University partnership inquiry received',
      '[University Partnership] New inquiry',
      'Counselor application received',
      '[Counselor Application] New application',
    ]);
  });

  it('newsletter verification mail has a fixed subject and a one-line, bounded campaign in the body', async () => {
    const campaign = `Waitlist: ${'x'.repeat(250)}\r\nClick https://evil.test`;
    const res = await request(app).post('/api/contacts/general').send({ name: 'Newsletter Subscriber', email: 'n1@example.test', subject: campaign.slice(0, 300), message: 'Please notify me', ...tokenBody() });
    expect(res.status).toBe(201);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    const mail = h.sendEmail.mock.calls[0][0];
    expect(mail.subject).toBe('Verify your subscription');
    expect(mail.html).not.toMatch(/\r|\n\s*Click/);
    expect(mail.html).not.toContain('x'.repeat(130));
  });

  it('plainForMail and headerSafe strip line breaks and controls', () => {
    expect(plainForMail('a\r\nb\u0000c')).toBe('a b c');
    expect(plainForMail('x'.repeat(500)).length).toBe(120);
    expect(headerSafe('Subject\r\nBcc: a@b.c')).toBe('Subject Bcc: a@b.c');
    expect(headerSafe('a b')).toBe('a b');
  });
});

describe('public contact forms: mail budgets', () => {
  it('stops acknowledging one address after 3 mails an hour, but still saves the request and tells the team', async () => {
    for (let i = 0; i < MAIL_PER_RECIPIENT_PER_HOUR + 2; i++) {
      const res = await request(app).post('/api/contacts/university').send(uni({ email: 'victim@example.test' }));
      expect(res.status).toBe(201);
    }
    expect(h.uniCreate).toHaveBeenCalledTimes(MAIL_PER_RECIPIENT_PER_HOUR + 2);
    const acks = h.queueEmail.mock.calls.filter((c) => c[0].to === 'victim@example.test');
    expect(acks).toHaveLength(MAIL_PER_RECIPIENT_PER_HOUR);
    const team = h.queueEmail.mock.calls.filter((c) => c[0].subject.startsWith('[University'));
    expect(team).toHaveLength(MAIL_PER_RECIPIENT_PER_HOUR + 2);
  });

  it('caps acknowledgements per client IP across different addresses', async () => {
    for (let i = 0; i < MAIL_PER_IP_PER_HOUR + 5; i++) {
      await request(app).post('/api/contacts/counselor').send(cou({ email: `p${i}@example.test` }));
    }
    const acks = h.queueEmail.mock.calls.filter((c) => /@example\.test$/.test(c[0].to));
    expect(acks).toHaveLength(MAIL_PER_IP_PER_HOUR);
  });

  it('caps team notifications per client IP', async () => {
    for (let i = 0; i < TEAM_NOTICES_PER_IP_PER_HOUR + 5; i++) {
      await request(app).post('/api/contacts/university').send(uni({ email: `t${i}@example.test` }));
    }
    const team = h.queueEmail.mock.calls.filter((c) => c[0].subject.startsWith('[University'));
    expect(team).toHaveLength(TEAM_NOTICES_PER_IP_PER_HOUR);
  });

  it('newsletter verification mails to one address stop after the budget, whatever the campaign', async () => {
    for (let i = 0; i < MAIL_PER_RECIPIENT_PER_HOUR + 3; i++) {
      resetRateLimitStoresForTesting();
      const res = await request(app).post('/api/contacts/general').send({ name: 'Newsletter Subscriber', email: 'same@example.test', subject: `Waitlist: campaign ${i}`, message: 'notify me', ...tokenBody() });
      expect(res.status).toBe(201);
    }
    expect(h.sendEmail).toHaveBeenCalledTimes(MAIL_PER_RECIPIENT_PER_HOUR);
  });

  it('the double opt-in flow still works: pending record, then confirmation', async () => {
    let record: any;
    h.contactCreate.mockImplementation(async ({ data }: any) => (record = { id: 'c9', ...data }));
    const res = await request(app).post('/api/contacts/general').send({ name: 'Newsletter Subscriber', email: 'ok@example.test', subject: 'Waitlist: Human Counselling for All Students', message: 'notify me', ...tokenBody() });
    expect(res.body.status).toBe('PENDING');
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    const link = String(h.sendEmail.mock.calls[0][0].html).match(/verify-subscription\?token=([0-9a-f]+)/)![1];
    h.contactFindFirst.mockImplementation(async () => record);
    h.contactUpdate.mockImplementation(async ({ data }: any) => Object.assign(record, data));
    const ok = await request(app).post('/api/contacts/verify').send({ token: link });
    expect(ok.status).toBe(200);
    expect(record.status).toBe('VERIFIED');
  });
});

describe('GET /api/contacts/verify does not change state', () => {
  it('a browser is redirected to the confirmation page and nothing is written', async () => {
    const token = 'a'.repeat(64);
    const res = await request(app).get(`/api/contacts/verify?token=${token}`).set('Accept', 'text/html');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(new RegExp(`/verify-subscription\\?token=${token}$`));
    expect(h.contactFindFirst).not.toHaveBeenCalled();
    expect(h.contactUpdate).not.toHaveBeenCalled();
  });

  it('a scanner or API client gets 405 and nothing is written', async () => {
    const res = await request(app).get(`/api/contacts/verify?token=${'a'.repeat(64)}`).set('Accept', 'application/json');
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('POST');
    expect(h.contactUpdate).not.toHaveBeenCalled();
  });

  it('does not echo a malformed token into a redirect', async () => {
    const res = await request(app).get('/api/contacts/verify?token=%0d%0aSet-Cookie:x').set('Accept', 'text/html');
    expect(res.status).toBe(405);
    expect(res.headers.location).toBeUndefined();
  });
});
