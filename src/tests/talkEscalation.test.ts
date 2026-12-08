import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

const mockSendEmail = vi.fn();
const mockAuditCreate = vi.fn();
const mockAuditFindFirst = vi.fn();
const mockAuditFindMany = vi.fn();
const mockNoteFind = vi.fn();
const mockReplyFind = vi.fn();

vi.mock('../utils/mailer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/mailer')>();
  return { ...actual, sendEmail: (a: any) => mockSendEmail(a) };
});

vi.mock('../lib/prisma', () => ({
  default: {
    user: { findUnique: vi.fn().mockResolvedValue({ talkTermsAccepted: true, talkNickname: 'Calm Fox', talkAvatar: 'fox' }) },
    talkRoom: { findUnique: vi.fn().mockResolvedValue({ id: 'room-1', isActive: true }) },
    talkNote: {
      create: vi.fn(async ({ data }: any) => ({
        id: 'note-new', userId: 'student-1', meTooCount: 0, createdAt: new Date('2026-12-01T10:00:00Z'), replies: [], reactions: [], ...data,
      })),
      findUnique: (a: any) => mockNoteFind(a),
      update: vi.fn().mockResolvedValue({}),
    },
    talkReply: {
      create: vi.fn(async ({ data }: any) => ({ id: 'reply-new', userId: 'student-1', createdAt: new Date(), ...data })),
      findUnique: (a: any) => mockReplyFind(a),
    },
    auditLog: {
      create: (a: any) => mockAuditCreate(a),
      findFirst: (a: any) => mockAuditFindFirst(a),
      findMany: (a: any) => mockAuditFindMany(a),
    },
  },
}));

import app from '../app';
import { signToken } from '../lib/jwt';

const tok = (role: string, sub = `${role.toLowerCase()}-1`) =>
  signToken({ sub, email: `${sub}@example.test`, role, universityId: null } as any);

const POST_TEXT = 'SECRET-POST-TEXT-do-not-mail';

beforeEach(() => {
  vi.clearAllMocks();
  mockSendEmail.mockResolvedValue(true);
  mockNoteFind.mockResolvedValue({ id: 'note-1' });
  mockReplyFind.mockResolvedValue(null);
  mockAuditFindFirst.mockResolvedValue(null);
  mockAuditCreate.mockImplementation(async ({ data }: any) => ({ id: 'audit-1', createdAt: new Date(), ...data }));
  mockAuditFindMany.mockResolvedValue([]);
});

describe('POST /api/admin/talk/:id/escalate', () => {
  const escalate = (t: string | null, body: any, id = 'note-1') => {
    const r = request(app).post(`/api/admin/talk/${id}/escalate`);
    return (t ? r.set('Authorization', `Bearer ${t}`) : r).send(body);
  };

  it('requires a token', async () => {
    expect((await escalate(null, { kind: 'crisis' })).status).toBe(401);
    expect(mockAuditCreate).not.toHaveBeenCalled();
  });

  it.each(['STUDENT', 'COUNSELOR', 'UNIVERSITY'])('forbids %s', async (role) => {
    const res = await escalate(tok(role), { kind: 'crisis' });
    expect(res.status).toBe(403);
    expect(mockAuditCreate).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it.each(['ADMIN', 'SUPER_ADMIN'])('lets %s escalate: audit row written, email has no post text', async (role) => {
    const res = await escalate(tok(role, `esc-${role}`), { kind: 'crisis', note: 'Please look today' });
    expect(res.status).toBe(201);
    expect(res.body.emailed).toBe(true);

    const data = mockAuditCreate.mock.calls[0][0].data;
    expect(data).toMatchObject({
      actorId: `esc-${role}`,
      action: 'TALK_ESCALATE_CRISIS',
      targetEntity: 'TalkNote',
      targetId: 'note-1',
      details: { kind: 'crisis', note: 'Please look today' },
    });

    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const mail = mockSendEmail.mock.calls[0][0];
    expect(mail.to).toBeTruthy();
    expect(mail.html).toContain('note-1');
    expect(mail.html).toContain('crisis');
    expect(mail.html).toContain('Please look today');
    expect(mail.html).toContain('admin.wellmindly.com');
    expect(mail.html).not.toContain(POST_TEXT);
    // The post is never even read.
    expect(mockNoteFind.mock.calls[0][0].select).toEqual({ id: true });
  });

  it('uses the counselor action and escapes the note in the email', async () => {
    const res = await escalate(tok('ADMIN', 'esc-c'), { kind: 'counselor', note: '<b>x</b>' });
    expect(res.status).toBe(201);
    expect(mockAuditCreate.mock.calls[0][0].data.action).toBe('TALK_ESCALATE_COUNSELOR');
    expect(mockSendEmail.mock.calls[0][0].html).not.toContain('<b>x</b>');
  });

  it('escalates a reply id too', async () => {
    mockNoteFind.mockResolvedValue(null);
    mockReplyFind.mockResolvedValue({ id: 'reply-1' });
    const res = await escalate(tok('ADMIN', 'esc-r'), { kind: 'crisis' }, 'reply-1');
    expect(res.status).toBe(201);
    expect(mockAuditCreate.mock.calls[0][0].data.targetEntity).toBe('TalkReply');
  });

  it('404s for an unknown post and writes nothing', async () => {
    mockNoteFind.mockResolvedValue(null);
    const res = await escalate(tok('ADMIN', 'esc-404'), { kind: 'crisis' }, 'nope');
    expect(res.status).toBe(404);
    expect(mockAuditCreate).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it.each([
    [{}],
    [{ kind: 'urgent' }],
    [{ kind: 'crisis', note: 'x'.repeat(1001) }],
    [{ kind: 'crisis', note: 42 }],
  ])('rejects invalid body %j', async (body) => {
    const res = await escalate(tok('ADMIN', 'esc-val'), body);
    expect(res.status).toBe(400);
    expect(mockAuditCreate).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('accepts a note of exactly 1000 characters', async () => {
    const res = await escalate(tok('ADMIN', 'esc-max'), { kind: 'counselor', note: 'x'.repeat(1000) });
    expect(res.status).toBe(201);
  });

  it('still records the escalation when the email cannot be sent', async () => {
    mockSendEmail.mockResolvedValue(false);
    const res = await escalate(tok('ADMIN', 'esc-fail'), { kind: 'crisis' });
    expect(res.status).toBe(201);
    expect(res.body.emailed).toBe(false);
    expect(mockAuditCreate).toHaveBeenCalledTimes(1);
  });

  it('rate-limits one admin after 20 escalations', async () => {
    const t = tok('ADMIN', 'esc-limit');
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await escalate(t, { kind: 'counselor' })).status;
    expect(last).toBe(429);
    expect(mockSendEmail).toHaveBeenCalledTimes(20);
  });
});

describe('GET /api/admin/talk/:id/escalations', () => {
  it('requires auth and an admin role', async () => {
    expect((await request(app).get('/api/admin/talk/note-1/escalations')).status).toBe(401);
    const res = await request(app).get('/api/admin/talk/note-1/escalations').set('Authorization', `Bearer ${tok('STUDENT')}`);
    expect(res.status).toBe(403);
    expect(mockAuditFindMany).not.toHaveBeenCalled();
  });

  it('returns the audit rows for the post', async () => {
    mockAuditFindMany.mockResolvedValue([
      { id: 'a1', action: 'TALK_ESCALATE_CRISIS', actorId: 'admin-1', actor: { firstName: 'Ada', lastName: 'Lee' }, details: { kind: 'crisis', note: 'n' }, createdAt: new Date('2026-12-01T10:00:00Z') },
      { id: 'a0', action: 'TALK_CRISIS_AUTO_FLAGGED', actorId: null, actor: null, details: { source: 'automated crisis detection' }, createdAt: new Date('2026-12-01T09:00:00Z') },
    ]);
    const res = await request(app).get('/api/admin/talk/note-1/escalations').set('Authorization', `Bearer ${tok('ADMIN')}`);
    expect(res.status).toBe(200);
    expect(mockAuditFindMany.mock.calls[0][0].where.targetId).toBe('note-1');
    expect(res.body.escalations).toEqual([
      expect.objectContaining({ id: 'a1', kind: 'crisis', note: 'n', actorName: 'Ada Lee' }),
      expect.objectContaining({ id: 'a0', kind: 'auto', note: null, actorName: null }),
    ]);
  });
});

describe('automatic crisis-flag email', () => {
  const studentTok = tok('STUDENT', 'student-1');
  const postNote = (content: string) =>
    request(app).post('/api/talk/rooms/room-1/notes').set('Authorization', `Bearer ${studentTok}`).send({ content });
  const postReply = (content: string) =>
    request(app).post('/api/talk/notes/note-1/replies').set('Authorization', `Bearer ${studentTok}`).send({ content });

  it('emails once for a crisis note, with only id, time and the detector line', async () => {
    mockNoteFind.mockResolvedValue({ id: 'note-1', status: 'APPROVED', userId: 'other' });
    const res = await postNote(`I want to kill myself ${POST_TEXT}`);
    expect(res.status).toBe(201);
    expect(res.body.isCrisis).toBe(true);
    await vi.waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));

    expect(mockAuditCreate.mock.calls[0][0].data).toMatchObject({
      actorId: null, action: 'TALK_CRISIS_AUTO_FLAGGED', targetEntity: 'TalkNote', targetId: 'note-new',
    });
    const html = mockSendEmail.mock.calls[0][0].html as string;
    expect(html).toContain('note-new');
    expect(html).toContain('2026-12-01T10:00:00.000Z');
    expect(html).toContain('Flagged by automated crisis detection');
    expect(html).toContain('admin.wellmindly.com');
    expect(html).not.toContain(POST_TEXT);
    expect(html).not.toContain('Calm Fox');
    expect(html).not.toContain('student-1');
  });

  it('emails for a crisis reply', async () => {
    mockNoteFind.mockResolvedValue({ id: 'note-1', status: 'APPROVED', userId: 'other' });
    const res = await postReply('I am going to kill myself');
    expect(res.body.isCrisis).toBe(true);
    await vi.waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
    expect(mockAuditCreate.mock.calls[0][0].data.targetEntity).toBe('TalkReply');
  });

  it('does not email again when an audit row already exists for the post', async () => {
    mockNoteFind.mockResolvedValue({ id: 'note-1', status: 'APPROVED', userId: 'other' });
    mockAuditFindFirst.mockResolvedValue({ id: 'old' });
    await postNote('I want to kill myself');
    await vi.waitFor(() => expect(mockAuditFindFirst).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockAuditCreate).not.toHaveBeenCalled();
  });

  it('does not email for an ordinary post', async () => {
    const res = await postNote('Exams are stressing me out');
    expect(res.body.isCrisis).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('a failing email or audit write never fails the student request', async () => {
    mockAuditCreate.mockRejectedValue(new Error('db down'));
    const res = await postNote('I want to kill myself');
    expect(res.status).toBe(201);
    expect(res.body.isCrisis).toBe(true);
  });
});

describe('notifyAutoCrisisFlag: a failed email is retried', () => {
  it('sends again in the background when the first send fails', async () => {
    const { notifyAutoCrisisFlag } = await import('../services/talkEscalation');
    vi.useFakeTimers();
    try {
      mockAuditFindFirst.mockResolvedValue(null);
      mockAuditCreate.mockResolvedValue({ id: 'audit-1' });
      mockSendEmail.mockReset();
      mockSendEmail.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      await notifyAutoCrisisFlag({ entity: 'TalkNote', postId: 'note-retry' });
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockSendEmail).toHaveBeenCalledTimes(2);
      expect(mockSendEmail.mock.calls[1][0].subject).toContain('note-retry');
      warn.mockRestore();
      info.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});
