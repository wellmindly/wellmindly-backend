import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const h = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  userFindFirst: vi.fn(),
  userUpdate: vi.fn(),
  noteFindUnique: vi.fn(),
  noteFindMany: vi.fn(),
  noteCreate: vi.fn(),
  noteUpdateMany: vi.fn(),
  replyFindUnique: vi.fn(),
  replyCreate: vi.fn(),
  replyUpdateMany: vi.fn(),
  reportFindFirst: vi.fn(),
  reportFindMany: vi.fn(),
  reportCreate: vi.fn(),
}));

vi.mock('../lib/prisma', () => {
  const p: any = {
    user: { findUnique: h.userFindUnique, findFirst: h.userFindFirst, update: h.userUpdate },
    talkRoom: { findUnique: vi.fn().mockResolvedValue({ id: 'room-1', isActive: true }) },
    talkNote: {
      findUnique: h.noteFindUnique,
      findMany: h.noteFindMany,
      create: h.noteCreate,
      update: vi.fn(),
      updateMany: h.noteUpdateMany,
    },
    talkReply: { findUnique: h.replyFindUnique, create: h.replyCreate, updateMany: h.replyUpdateMany },
    talkReport: { findFirst: h.reportFindFirst, findMany: h.reportFindMany, create: h.reportCreate },
    auditLog: { findFirst: vi.fn().mockResolvedValue({ id: 'x' }), create: vi.fn() },
  };
  p.$transaction = (ops: Promise<unknown>[]) => Promise.all(ops);
  return { default: p };
});

import app from '../app';
import { validateNickname } from '../lib/nickname';
import { _resetNicknameChangesForTests } from '../routes/talk';

const sign = (sub: string) =>
  jwt.sign({ sub, email: `${sub}@example.test`, role: 'STUDENT', universityId: null }, process.env.JWT_SECRET || 'test-secret');
const auth = (sub = 'student-1') => ({ Authorization: `Bearer ${sign(sub)}` });

beforeEach(() => {
  vi.clearAllMocks();
  _resetNicknameChangesForTests();
  h.userFindUnique.mockResolvedValue({ id: 'student-1', talkTermsAccepted: true, talkNickname: 'Calm Fox', talkAvatar: 'fox' });
  h.userFindFirst.mockResolvedValue(null);
  h.userUpdate.mockImplementation(async ({ data }: any) => ({ talkNickname: 'Calm Fox', talkAvatar: 'fox', talkBio: null, talkTermsAccepted: true, ...data }));
  h.noteCreate.mockImplementation(async ({ data }: any) => ({
    id: 'n1', userId: 'student-1', meTooCount: 0, createdAt: new Date(), replies: [], reactions: [], ...data,
  }));
  h.replyCreate.mockImplementation(async ({ data }: any) => ({ id: 'r1', userId: 'student-1', createdAt: new Date(), ...data }));
  h.noteUpdateMany.mockResolvedValue({ count: 1 });
  h.replyUpdateMany.mockResolvedValue({ count: 1 });
  h.noteFindMany.mockResolvedValue([]);
  h.reportFindFirst.mockResolvedValue(null);
  h.reportFindMany.mockResolvedValue([{ userId: 'student-1' }]);
  h.reportCreate.mockResolvedValue({});
});

describe('validateNickname', () => {
  it.each(['Calm Fox', 'fox_22', 'Mia-Rose', 'a.b', 'Ñandú 7'])('accepts %s', (n) => {
    expect(validateNickname(n).ok).toBe(true);
  });
  it('trims and collapses spaces', () => {
    expect(validateNickname('  Calm   Fox ')).toEqual({ ok: true, value: 'Calm Fox' });
  });
  it.each([
    ['x', 'length'],
    ['a'.repeat(25), 'length'],
    ['qa+talk2@wellmindly.com', 'email'],
    ['@calmfox', 'handle'],
    ['visit www.foo', 'link'],
    ['https://x', 'link'],
    ['foo.com', 'link'],
    ['call 9876543210', 'phone'],
    ['98 76 54 32', 'phone'],
    ['fox!!', 'charset'],
    ['12345', 'letter'],
    ['fuck you', 'profanity'],
  ])('rejects %s (%s)', (n) => {
    const r = validateNickname(n);
    expect(r.ok).toBe(false);
  });
});

describe('POST /api/talk/profile nickname', () => {
  it('rejects an email nickname with a clear 400', async () => {
    h.userFindUnique.mockResolvedValue({ id: 'student-1', talkTermsAccepted: false, talkNickname: null, talkAvatar: null });
    const res = await request(app).post('/api/talk/profile').set(auth()).send({ nickname: 'qa+talk2@wellmindly.com', avatar: 'fox', acceptTerms: true });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/email/i);
    expect(h.userUpdate).not.toHaveBeenCalled();
  });

  it('first-time set keeps the existing call shape', async () => {
    h.userFindUnique.mockResolvedValue({ id: 'student-1', talkTermsAccepted: false, talkNickname: null, talkAvatar: null });
    const res = await request(app).post('/api/talk/profile').set(auth()).send({ nickname: 'Soft Panda', avatar: 'panda', acceptTerms: true });
    expect(res.status).toBe(200);
    expect(res.body.talkNickname).toBe('Soft Panda');
    expect(h.noteUpdateMany).not.toHaveBeenCalled();
  });

  it('acceptTerms alone still works for someone who already has a nickname', async () => {
    const res = await request(app).post('/api/talk/profile').set(auth()).send({ acceptTerms: true });
    expect(res.status).toBe(200);
  });

  it('re-sending the same nickname is a no-op, not an error', async () => {
    const res = await request(app).post('/api/talk/profile').set(auth()).send({ nickname: 'Calm Fox', acceptTerms: true });
    expect(res.status).toBe(200);
    expect(h.noteUpdateMany).not.toHaveBeenCalled();
  });

  it('allows a change and renames existing notes and replies', async () => {
    const res = await request(app).post('/api/talk/profile').set(auth()).send({ nickname: 'Quiet Owl' });
    expect(res.status).toBe(200);
    expect(res.body.talkNickname).toBe('Quiet Owl');
    expect(h.noteUpdateMany).toHaveBeenCalledWith({ where: { userId: 'student-1' }, data: { nickname: 'Quiet Owl' } });
    expect(h.replyUpdateMany).toHaveBeenCalledWith({ where: { userId: 'student-1' }, data: { nickname: 'Quiet Owl' } });
  });

  it('limits changes to 3 per day', async () => {
    for (const n of ['Owl One', 'Owl Two', 'Owl Three']) {
      const ok = await request(app).post('/api/talk/profile').set(auth()).send({ nickname: n });
      expect(ok.status).toBe(200);
    }
    const res = await request(app).post('/api/talk/profile').set(auth()).send({ nickname: 'Owl Four' });
    expect(res.status).toBe(429);
  });

  it('rejects a taken nickname', async () => {
    h.userFindFirst.mockResolvedValue({ id: 'someone-else' });
    const res = await request(app).post('/api/talk/profile').set(auth()).send({ nickname: 'Quiet Owl' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/taken/);
  });
});

describe('Talk size caps and crisis precedence', () => {
  const postNote = (content: string) => request(app).post('/api/talk/rooms/room-1/notes').set(auth()).send({ content });
  const postReply = (content: string) => request(app).post('/api/talk/notes/note-1/replies').set(auth()).send({ content });
  beforeEach(() => {
    h.noteFindUnique.mockResolvedValue({ id: 'note-1', status: 'APPROVED', userId: 'other' });
  });

  it('rejects a 281-char note', async () => {
    const res = await postNote('a'.repeat(281));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/280/);
    expect(h.noteCreate).not.toHaveBeenCalled();
  });

  it('accepts a 280-char note', async () => {
    expect((await postNote('a'.repeat(280))).status).toBe(201);
  });

  it('rejects a reply over 500 chars and accepts 500', async () => {
    const bad = await postReply('a'.repeat(501));
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/500/);
    expect(h.replyCreate).not.toHaveBeenCalled();
    expect((await postReply('a'.repeat(500))).status).toBe(201);
  });

  it('an over-long note that contains a crisis phrase is flagged, not rejected for size', async () => {
    const res = await postNote('I want to kill myself. ' + 'x'.repeat(2000));
    expect(res.status).toBe(201);
    expect(res.body.isCrisis).toBe(true);
    expect(h.noteCreate.mock.calls[0][0].data.status).toBe('FLAGGED');
  });

  it('an over-long reply with a crisis phrase is flagged, not rejected for size', async () => {
    const res = await postReply('I want to die. ' + 'x'.repeat(2000));
    expect(res.status).toBe(201);
    expect(res.body.isCrisis).toBe(true);
  });

  it('crisis content beyond the hard ceiling is cut, not refused', async () => {
    const res = await postNote('I want to kill myself. ' + 'x'.repeat(10000));
    expect(res.status).toBe(201);
    expect(h.noteCreate.mock.calls[0][0].data.content.length).toBe(4000);
  });

  it('a body over 256kb is refused before reaching the handler', async () => {
    const res = await postNote('a'.repeat(300_000));
    expect(res.status).toBe(413);
    expect(h.noteCreate).not.toHaveBeenCalled();
  });
});

describe('Talk report abuse', () => {
  const reportNote = (reason?: string, sub = 'student-1') =>
    request(app).post('/api/talk/notes/note-1/report').set(auth(sub)).send(reason ? { reason } : {});
  beforeEach(() => {
    h.noteFindUnique.mockResolvedValue({ id: 'note-1', status: 'APPROVED', userId: 'author' });
  });

  it('one report hides it for the reporter only: no FLAGGED status', async () => {
    const res = await reportNote();
    expect(res.status).toBe(200);
    expect(res.body.hiddenForYou).toBe(true);
    expect(h.reportCreate).toHaveBeenCalledTimes(1);
    expect(h.noteUpdateMany).toHaveBeenCalledWith({ where: { id: 'note-1', status: 'APPROVED' }, data: { isReported: true } });
  });

  it('a second distinct reporter hides it for everyone', async () => {
    h.reportFindMany.mockResolvedValue([{ userId: 'a' }, { userId: 'b' }]);
    await reportNote(undefined, 'b');
    expect(h.noteUpdateMany).toHaveBeenCalledWith({
      where: { id: 'note-1', status: 'APPROVED' },
      data: { isReported: true, status: 'FLAGGED' },
    });
  });

  it('a safety reason hides it for everyone at once', async () => {
    await reportNote('self-harm');
    expect(h.noteUpdateMany.mock.calls[0][0].data.status).toBe('FLAGGED');
  });

  it('a suicide reason hides it for everyone', async () => {
    await reportNote('suicidal post');
    expect(h.noteUpdateMany.mock.calls[0][0].data.status).toBe('FLAGGED');
  });

  it('is deduped per reporter and note', async () => {
    h.reportFindFirst.mockResolvedValue({ id: 'old' });
    const res = await reportNote();
    expect(res.status).toBe(200);
    expect(h.reportCreate).not.toHaveBeenCalled();
  });

  it('cannot report a note you cannot see', async () => {
    h.noteFindUnique.mockResolvedValue({ id: 'note-1', status: 'PENDING', userId: 'author' });
    expect((await reportNote()).status).toBe(404);
    h.noteFindUnique.mockResolvedValue({ id: 'note-1', status: 'FLAGGED', userId: 'author' });
    expect((await reportNote()).status).toBe(404);
    h.noteFindUnique.mockResolvedValue(null);
    expect((await reportNote()).status).toBe(404);
    expect(h.reportCreate).not.toHaveBeenCalled();
  });

  it('cannot report your own note', async () => {
    h.noteFindUnique.mockResolvedValue({ id: 'note-1', status: 'APPROVED', userId: 'student-1' });
    expect((await reportNote()).status).toBe(400);
  });

  it('the notes list excludes notes and replies the viewer reported', async () => {
    await request(app).get('/api/talk/rooms/room-1/notes').set(auth());
    const args = h.noteFindMany.mock.calls[0][0];
    expect(args.where.reports).toEqual({ none: { userId: 'student-1' } });
    expect(args.select.replies.where.reports).toEqual({ none: { userId: 'student-1' } });
  });

  it('reply report: needs a visible reply, dedupes, hides at 2 reporters', async () => {
    h.replyFindUnique.mockResolvedValue({ id: 'r1', status: 'APPROVED', userId: 'other', note: { status: 'APPROVED', userId: 'author' } });
    let res = await request(app).post('/api/talk/replies/r1/report').set(auth()).send({});
    expect(res.status).toBe(200);
    expect(h.replyUpdateMany).not.toHaveBeenCalled();

    h.reportFindMany.mockResolvedValue([{ userId: 'a' }, { userId: 'b' }]);
    await request(app).post('/api/talk/replies/r1/report').set(auth()).send({});
    expect(h.replyUpdateMany).toHaveBeenCalledWith({ where: { id: 'r1', status: 'APPROVED' }, data: { status: 'FLAGGED' } });

    h.replyFindUnique.mockResolvedValue({ id: 'r1', status: 'PENDING', userId: 'other', note: { status: 'APPROVED', userId: 'author' } });
    res = await request(app).post('/api/talk/replies/r1/report').set(auth()).send({});
    expect(res.status).toBe(404);
  });
});
