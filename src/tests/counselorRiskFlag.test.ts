import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

const db = vi.hoisted(() => ({
  counselorProfile: { findUnique: vi.fn() },
  counselorSession: { findUnique: vi.fn() },
  counselorFeedback: { findUnique: vi.fn(), create: vi.fn() },
  auditLog: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
}));
vi.mock('../lib/prisma', () => ({ default: db }));

const mockSendEmail = vi.hoisted(() => vi.fn());
vi.mock('../utils/mailer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/mailer')>();
  return { ...actual, sendEmail: (a: any) => mockSendEmail(a) };
});

import app from '../app';
import { signToken } from '../lib/jwt';

const tok = (role: string, sub: string) =>
  signToken({ sub, email: `${sub}@example.test`, role, universityId: null } as any);

const NOTE = 'SECRET-NOTE-do-not-mail';
const STUDENT_NAME = 'Alice';
const STUDENT_EMAIL = 'alice.student@example.test';

const session = (counselorId = 'profile-1') => ({
  id: 'sess-1',
  counselorId,
  studentId: 'stu-1',
  status: 'COMPLETED',
  startTime: new Date(Date.now() - 2 * 3600_000),
  endTime: new Date(Date.now() - 3600_000),
  student: { email: STUDENT_EMAIL, firstName: STUDENT_NAME },
});

const flag = (t: string | null, body: any = {}, id = 'sess-1') => {
  const r = request(app).post(`/api/v1/counselors/me/sessions/${id}/flag-risk`);
  return (t ? r.set('Authorization', `Bearer ${t}`) : r).send(body);
};

beforeEach(() => {
  vi.clearAllMocks();
  mockSendEmail.mockResolvedValue(true);
  db.counselorProfile.findUnique.mockResolvedValue({ id: 'profile-1', userId: 'c-user-1' });
  db.counselorSession.findUnique.mockResolvedValue(session());
  db.auditLog.findFirst.mockResolvedValue(null);
  db.auditLog.create.mockImplementation(async ({ data }: any) => ({ id: 'audit-1', createdAt: new Date(), ...data }));
  db.auditLog.findMany.mockResolvedValue([]);
});

describe('POST /api/v1/counselors/me/sessions/:id/flag-risk', () => {
  it('requires a token and forbids students', async () => {
    expect((await flag(null)).status).toBe(401);
    expect((await flag(tok('STUDENT', 'stu-1'))).status).toBe(403);
    expect(db.auditLog.create).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("404s for another counselor's session or an unknown one", async () => {
    db.counselorSession.findUnique.mockResolvedValue(session('profile-other'));
    expect((await flag(tok('COUNSELOR', 'c-user-1'))).status).toBe(404);
    db.counselorSession.findUnique.mockResolvedValue(null);
    expect((await flag(tok('COUNSELOR', 'c-user-1'))).status).toBe(404);
    expect(db.auditLog.create).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('writes the audit row and emails without student identity or the note', async () => {
    const res = await flag(tok('COUNSELOR', 'c-user-1'), { note: NOTE });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ alreadyFlagged: false, emailed: true });

    expect(db.auditLog.create.mock.calls[0][0].data).toMatchObject({
      actorId: 'c-user-1',
      action: 'COUNSELOR_RISK_FLAG',
      targetId: 'sess-1',
      details: { note: NOTE },
    });
    expect(JSON.stringify(db.auditLog.create.mock.calls[0][0].data)).not.toContain(STUDENT_EMAIL);

    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const mail = mockSendEmail.mock.calls[0][0];
    expect(mail.to).toBeTruthy();
    expect(mail.html).toContain('A counselor flagged a session for urgent follow-up');
    expect(mail.html).toContain('sess-1');
    expect(mail.html).toMatch(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/);
    expect(mail.html).toContain('admin.wellmindly.com');
    for (const secret of [NOTE, STUDENT_NAME, STUDENT_EMAIL, 'stu-1', 'c-user-1']) {
      expect(mail.html).not.toContain(secret);
      expect(mail.subject).not.toContain(secret);
    }
  });

  it('dedupes a repeat flag within an hour: 200 alreadyFlagged, no new row or email', async () => {
    db.auditLog.findFirst.mockResolvedValue({ id: 'old' });
    const res = await flag(tok('COUNSELOR', 'c-user-1'));
    expect(res.status).toBe(200);
    expect(res.body.data.alreadyFlagged).toBe(true);
    expect(db.auditLog.findFirst.mock.calls[0][0].where.createdAt.gte).toBeInstanceOf(Date);
    expect(db.auditLog.create).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it.each([[{ note: 'x'.repeat(1001) }], [{ note: 42 }]])('rejects invalid body %j', async (body) => {
    expect((await flag(tok('COUNSELOR', 'c-user-1'), body)).status).toBe(400);
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it('accepts a missing note and a 1000 character note', async () => {
    expect((await flag(tok('COUNSELOR', 'c-user-1'), {})).status).toBe(201);
    expect((await flag(tok('COUNSELOR', 'c-user-1'), { note: 'x'.repeat(1000) })).status).toBe(201);
  });

  it.each([
    ['returns false', () => mockSendEmail.mockResolvedValue(false)],
    ['throws', () => mockSendEmail.mockRejectedValue(new Error('smtp down'))],
  ])('a mail failure (%s) does not fail the request', async (_n, arrange) => {
    arrange();
    const res = await flag(tok('COUNSELOR', 'c-user-1'));
    expect(res.status).toBe(201);
    expect(res.body.data.emailed).toBe(false);
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it('rate-limits one counselor after 10 flags an hour', async () => {
    const t = tok('COUNSELOR', 'c-user-limit');
    db.counselorProfile.findUnique.mockResolvedValue({ id: 'profile-1', userId: 'c-user-limit' });
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await flag(t)).status;
    expect(last).toBe(429);
    expect(mockSendEmail).toHaveBeenCalledTimes(10);
  });
});

describe('counselor feedback rating 1 auto-flag', () => {
  const feedback = (rating?: number, t = tok('COUNSELOR', 'c-user-fb')) =>
    request(app)
      .post('/api/v1/counselors/me/sessions/sess-1/feedback')
      .set('Authorization', `Bearer ${t}`)
      .send({ rating, summaryNote: NOTE });

  beforeEach(() => {
    db.counselorProfile.findUnique.mockResolvedValue({ id: 'profile-1', userId: 'c-user-fb' });
    db.counselorFeedback.findUnique.mockResolvedValue(null);
    db.counselorFeedback.create.mockImplementation(async ({ data }: any) => ({ id: 'fb-1', ...data }));
  });

  it('flags the session once for a rating of 1, deduped by audit row', async () => {
    const res = await feedback(1);
    expect(res.status).toBe(201);
    expect(db.auditLog.findFirst.mock.calls[0][0].where).toEqual({ action: 'COUNSELOR_RISK_FLAG', targetId: 'sess-1' });
    expect(db.auditLog.create.mock.calls[0][0].data).toMatchObject({ actorId: 'c-user-fb', action: 'COUNSELOR_RISK_FLAG', targetId: 'sess-1' });
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockSendEmail.mock.calls[0][0].html).not.toContain(NOTE);
  });

  it('does not flag again when the session already has a flag row', async () => {
    db.auditLog.findFirst.mockResolvedValue({ id: 'old' });
    expect((await feedback(1)).status).toBe(201);
    expect(db.auditLog.create).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it.each([2, 5, undefined])('does not flag for rating %s', async (rating) => {
    expect((await feedback(rating as any)).status).toBe(201);
    expect(db.auditLog.create).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('still saves the feedback when the flag machinery fails', async () => {
    db.auditLog.findFirst.mockRejectedValue(new Error('db down'));
    const res = await feedback(1);
    expect(res.status).toBe(201);
    expect(db.counselorFeedback.create).toHaveBeenCalledTimes(1);
  });
});

describe('GET /api/admin/sessions/:id/flags', () => {
  const get = (t: string | null) => {
    const r = request(app).get('/api/admin/sessions/sess-1/flags');
    return t ? r.set('Authorization', `Bearer ${t}`) : r;
  };

  it('requires an admin role', async () => {
    expect((await get(null)).status).toBe(401);
    expect((await get(tok('STUDENT', 's'))).status).toBe(403);
    expect((await get(tok('COUNSELOR', 'c'))).status).toBe(403);
    expect(db.auditLog.findMany).not.toHaveBeenCalled();
  });

  it.each(['ADMIN', 'SUPER_ADMIN'])('returns the audit rows for %s', async (role) => {
    db.auditLog.findMany.mockResolvedValue([
      { id: 'a1', action: 'COUNSELOR_RISK_FLAG', actorId: 'c-1', actor: { firstName: 'Kriti', lastName: 'Sapra' }, details: { note: 'n' }, createdAt: new Date('2026-12-01T10:00:00Z') },
    ]);
    const res = await get(tok(role, 'adm'));
    expect(res.status).toBe(200);
    expect(db.auditLog.findMany.mock.calls[0][0].where).toEqual({ targetId: 'sess-1', action: 'COUNSELOR_RISK_FLAG' });
    expect(res.body.flags).toEqual([expect.objectContaining({ id: 'a1', note: 'n', actorName: 'Kriti Sapra' })]);
  });
});
