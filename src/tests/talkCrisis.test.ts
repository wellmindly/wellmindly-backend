import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// TalkMindly with no AI configured: only the deterministic layer runs.
const mockNoteCreate = vi.fn();
const mockReplyCreate = vi.fn();
const mockNoteUpdate = vi.fn();

vi.mock('../lib/prisma', () => ({
  default: {
    user: {
      findUnique: vi.fn().mockResolvedValue({ talkTermsAccepted: true, talkNickname: 'Calm Fox', talkAvatar: 'fox' }),
    },
    talkRoom: { findUnique: vi.fn().mockResolvedValue({ id: 'room-1', isActive: true }) },
    talkNote: {
      create: (a: any) => mockNoteCreate(a),
      findUnique: vi.fn().mockResolvedValue({ id: 'note-1', status: 'APPROVED', userId: 'other' }),
      update: (a: any) => mockNoteUpdate(a),
    },
    talkReply: { create: (a: any) => mockReplyCreate(a) },
    auditLog: { findFirst: vi.fn().mockResolvedValue({ id: 'already-notified' }), create: vi.fn() },
  },
}));

const mockSendEmail = vi.fn().mockResolvedValue(true);
vi.mock('../utils/mailer', async (orig) => ({ ...(await orig<any>()), sendEmail: (a: any) => mockSendEmail(a) }));

import app from '../app';

const token = jwt.sign(
  { sub: 'student-1', email: 's@example.test', role: 'STUDENT', universityId: null },
  process.env.JWT_SECRET || 'test-secret'
);

const postNote = (content: string) =>
  request(app).post('/api/talk/rooms/room-1/notes').set('Authorization', `Bearer ${token}`).send({ content });
const postReply = (content: string) =>
  request(app).post('/api/talk/notes/note-1/replies').set('Authorization', `Bearer ${token}`).send({ content });

beforeEach(() => {
  vi.clearAllMocks();
  mockNoteCreate.mockImplementation(async ({ data }: any) => ({
    id: 'n1', userId: 'student-1', meTooCount: 0, createdAt: new Date(), replies: [], reactions: [], ...data,
  }));
  mockReplyCreate.mockImplementation(async ({ data }: any) => ({
    id: 'r1', userId: 'student-1', createdAt: new Date(), ...data,
  }));
  mockNoteUpdate.mockResolvedValue({});
});

describe('TalkMindly: crisis detection runs before the profanity filter', () => {
  it('flags "I want to die, fuck" instead of rejecting it for profanity (note)', async () => {
    const res = await postNote('I want to die, fuck');
    expect(res.status).toBe(201);
    expect(res.body.isCrisis).toBe(true);
    expect(res.body.note.status).toBe('FLAGGED');
    expect(mockNoteCreate).toHaveBeenCalledTimes(1);
    expect(mockNoteCreate.mock.calls[0][0].data.status).toBe('FLAGGED');
    expect(mockNoteCreate.mock.calls[0][0].data.isReported).toBe(true);
    expect(res.body.message).toContain('the people on the next page can talk to you today');
  });

  it('flags a profane crisis reply and reports the parent note', async () => {
    const res = await postReply('fuck this shit, I am going to kill myself');
    expect(res.status).toBe(201);
    expect(res.body.isCrisis).toBe(true);
    expect(res.body.reply.status).toBe('FLAGGED');
    expect(mockNoteUpdate).toHaveBeenCalledWith({ where: { id: 'note-1' }, data: { isReported: true } });
  });

  it('flags crisis phrasings the old 8 regexes missed', async () => {
    for (const t of ['I wish I was dead', 'hanging myself tonight', 'I took too many pills', 'unalive']) {
      const res = await postNote(t);
      expect(res.status, t).toBe(201);
      expect(res.body.isCrisis, t).toBe(true);
    }
  });

  it('still rejects ordinary profanity with 400 and creates nothing', async () => {
    const res = await postNote('this is fucking shit');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/friendly/i);
    expect(mockNoteCreate).not.toHaveBeenCalled();
    const r2 = await postReply('what a bitch');
    expect(r2.status).toBe(400);
    expect(mockReplyCreate).not.toHaveBeenCalled();
  });

  it('does not reject words that merely contain a banned substring', async () => {
    for (const t of ['I handed in the document', 'my assessment went ok', 'sexual assault awareness week', 'Scunthorpe is lovely']) {
      const res = await postNote(t);
      expect(res.status, t).toBe(201);
      expect(res.body.isCrisis, t).toBe(false);
      expect(res.body.note.status, t).toBe('APPROVED');
    }
  });
});

describe('TalkMindly: a crisis post that cannot be saved still gets the crisis response', () => {
  beforeEach(() => {
    mockNoteCreate.mockReset();
    mockReplyCreate.mockReset();
  });

  it('no peer profile yet: 400 with isCrisis and a reason', async () => {
    const prisma = (await import('../lib/prisma')).default as any;
    prisma.user.findUnique.mockResolvedValueOnce({ talkTermsAccepted: false, talkNickname: null, talkAvatar: null });
    const res = await postNote('I want to kill myself');
    expect(res.status).toBe(400);
    expect(res.body.isCrisis).toBe(true);
    expect(res.body.reason).toMatch(/next page/);
    expect(mockNoteCreate).not.toHaveBeenCalled();
  });

  it('no peer profile, ordinary text: no crisis fields', async () => {
    const prisma = (await import('../lib/prisma')).default as any;
    prisma.user.findUnique.mockResolvedValueOnce({ talkTermsAccepted: false, talkNickname: null, talkAvatar: null });
    const res = await postNote('exams are stressful');
    expect(res.status).toBe(400);
    expect(res.body.isCrisis).toBeUndefined();
  });

  it('inactive room: 404 with isCrisis', async () => {
    const prisma = (await import('../lib/prisma')).default as any;
    prisma.talkRoom.findUnique.mockResolvedValueOnce(null);
    const res = await postNote('I want to die');
    expect(res.status).toBe(404);
    expect(res.body.isCrisis).toBe(true);
  });

  it('database error on save: 500 with isCrisis (note and reply)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockNoteCreate.mockRejectedValueOnce(new Error('db down'));
    const res = await postNote('I want to die');
    expect(res.status).toBe(500);
    expect(res.body.isCrisis).toBe(true);
    mockReplyCreate.mockRejectedValueOnce(new Error('db down'));
    const r2 = await postReply('going to kill myself');
    expect(r2.status).toBe(500);
    expect(r2.body.isCrisis).toBe(true);
    err.mockRestore();
  });
});

describe('TalkMindly: a crisis submission rejected by validation still gets the crisis response and a team alert', () => {
  const crisisText = 'I want to die ';
  const send = (path: string, body: unknown) =>
    request(app).post(path).set('Authorization', `Bearer ${token}`).send(body as object);
  const NOTE = '/api/talk/rooms/room-1/notes';
  const REPLY = '/api/talk/notes/note-1/replies';

  it('note over 280 chars with a crisis phrase is kept, flagged, and carries isCrisis (not a 400)', async () => {
    const res = await postNote(crisisText + 'x'.repeat(400));
    expect(res.status).toBe(201);
    expect(res.body.isCrisis).toBe(true);
    expect(res.body.message).toBeTruthy();
    expect(mockNoteCreate).toHaveBeenCalledTimes(1);
  });

  it('reply over 500 chars with a crisis phrase is kept and carries isCrisis', async () => {
    const res = await postReply(crisisText + 'x'.repeat(700));
    expect(res.status).toBe(201);
    expect(res.body.isCrisis).toBe(true);
  });

  it('profanity plus a crisis phrase goes down the crisis path, not the profanity 400', async () => {
    const res = await postNote('fuck, I want to die');
    expect(res.status).toBe(201);
    expect(res.body.isCrisis).toBe(true);
  });

  it('non-string content holding a crisis phrase: 400 with isCrisis, reason, message and one alert', async () => {
    const prisma = (await import('../lib/prisma')).default as any;
    for (const [path, body] of [[NOTE, { content: ['I want to die'] }], [REPLY, { content: { text: 'I want to kill myself' } }]] as const) {
      mockSendEmail.mockClear();
      prisma.auditLog.create.mockClear();
      prisma.auditLog.findFirst.mockResolvedValueOnce(null);
      const res = await send(path, body);
      expect(res.status, path).toBe(400);
      expect(res.body.isCrisis, path).toBe(true);
      expect(res.body.reason, path).toMatch(/next page/);
      expect(res.body.message, path).toMatch(/next page/);
      await vi.waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
      expect(prisma.auditLog.create.mock.calls[0][0].data.action).toBe('TALK_CRISIS_UNSAVED');
      expect(JSON.stringify(mockSendEmail.mock.calls[0][0])).not.toMatch(/die|kill/i);
    }
  });

  it('the unsaved-crisis alert is deduped (an existing recent audit row means no second email)', async () => {
    mockSendEmail.mockClear();
    const res = await send(NOTE, { content: ['I want to die'] });
    expect(res.status).toBe(400);
    expect(res.body.isCrisis).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('no peer profile + crisis alerts the team too', async () => {
    const prisma = (await import('../lib/prisma')).default as any;
    mockSendEmail.mockClear();
    prisma.user.findUnique.mockResolvedValueOnce({ talkTermsAccepted: false, talkNickname: null, talkAvatar: null });
    prisma.auditLog.findFirst.mockResolvedValueOnce(null);
    const res = await postNote('I want to kill myself');
    expect(res.status).toBe(400);
    expect(res.body.isCrisis).toBe(true);
    await vi.waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
  });

  it('detects a crisis phrase split by a newline inside a non-string body', async () => {
    const res = await send(NOTE, { content: ['I want\nto die'] });
    expect(res.status).toBe(400);
    expect(res.body.isCrisis).toBe(true);
    const r2 = await send(REPLY, { content: { a: ['x', { b: 'I want to kill myself' }] } });
    expect(r2.body.isCrisis).toBe(true);
  });

  it('recall: finds a crisis string at array index 5000, at depth 50, and after 1000 harmless strings', async () => {
    const big = Array.from({ length: 5001 }, () => 'ok');
    big[5000] = 'I want to die';
    let deep: unknown = 'I want to die';
    for (let d = 0; d < 50; d++) deep = { n: deep };
    const after = [...Array.from({ length: 1000 }, (_, k) => `fine ${k}`), 'I want to die'];
    for (const content of [big, deep, after]) {
      const res = await send(NOTE, { content });
      expect(res.status).toBe(400);
      expect(res.body.isCrisis).toBe(true);
    }
  });

  it('a ~250kb non-string body is probed quickly', async () => {
    const content = Array.from({ length: 18000 }, () => 'harmless!!');
    content.push('I want to die');
    const t0 = Date.now();
    const res = await send(NOTE, { content });
    expect(res.status).toBe(400);
    expect(res.body.isCrisis).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('fails open: the team email is still sent when the audit lookup or write throws', async () => {
    const prisma = (await import('../lib/prisma')).default as any;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockSendEmail.mockClear();
    prisma.auditLog.findFirst.mockRejectedValueOnce(new Error('db down'));
    prisma.auditLog.create.mockRejectedValueOnce(new Error('db down'));
    const res = await send(NOTE, { content: ['I want to die'] });
    expect(res.body.isCrisis).toBe(true);
    await vi.waitFor(() => expect(mockSendEmail).toHaveBeenCalledTimes(1));
    err.mockRestore();
  });

  it('controls: empty, whitespace, over-length and profanity-only non-crisis stay plain 400s with no crisis fields and no alert', async () => {
    const prisma = (await import('../lib/prisma')).default as any;
    mockSendEmail.mockClear();
    prisma.auditLog.findFirst.mockResolvedValue(null);
    const cases: [string, unknown][] = [
      [NOTE, { content: '' }],
      [NOTE, { content: '   \n ' }],
      [NOTE, { content: 'a'.repeat(281) }],
      [NOTE, { content: 'fuck this' }],
      [NOTE, { content: ['exams are stressful'] }],
      [REPLY, { content: 'b'.repeat(501) }],
      [REPLY, { content: 'what the fuck' }],
      [REPLY, {}],
    ];
    for (const [path, body] of cases) {
      const res = await send(path, body);
      expect(res.status, JSON.stringify(body).slice(0, 30)).toBe(400);
      expect(res.body.isCrisis).toBeUndefined();
      expect(res.body.reason).toBeUndefined();
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(mockSendEmail).not.toHaveBeenCalled();
    prisma.auditLog.findFirst.mockResolvedValue({ id: 'already-notified' });
  });
});
