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
