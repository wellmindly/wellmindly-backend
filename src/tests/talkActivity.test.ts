import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const mockNoteFindMany = vi.fn();
const mockReplyGroupBy = vi.fn();

vi.mock('../lib/prisma', () => ({
  default: {
    talkNote: { findMany: (a: any) => mockNoteFindMany(a) },
    talkReply: { groupBy: (a: any) => mockReplyGroupBy(a) },
  },
}));

import app from '../app';

const sign = (sub: string, role = 'STUDENT') =>
  jwt.sign({ sub, email: `${sub}@example.test`, role, universityId: null }, process.env.JWT_SECRET || 'test-secret');
const token = sign('student-1');
const get = (qs = '') => request(app).get(`/api/talk/me/activity${qs}`).set('Authorization', `Bearer ${token}`);

const note = (id: string, content = 'hello') => ({ id, roomId: 'room-1', content, room: { name: 'Exam Stress' } });

beforeEach(() => {
  vi.clearAllMocks();
  mockNoteFindMany.mockResolvedValue([]);
  mockReplyGroupBy.mockResolvedValue([]);
});

describe('GET /api/talk/me/activity', () => {
  it('requires a token', async () => {
    expect((await request(app).get('/api/talk/me/activity')).status).toBe(401);
  });

  it('rejects counselor tokens', async () => {
    const res = await request(app).get('/api/talk/me/activity').set('Authorization', `Bearer ${sign('c1', 'COUNSELOR')}`);
    expect(res.status).toBe(403);
  });

  it('rejects an invalid since', async () => {
    expect((await get('?since=not-a-date')).status).toBe(400);
    expect((await get('?since=')).status).toBe(400);
  });

  it('returns an empty result when the caller has no notes', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [], total: 0 });
    expect(mockReplyGroupBy).not.toHaveBeenCalled();
  });

  it('only looks at the caller\'s own APPROVED notes', async () => {
    await get();
    const arg = mockNoteFindMany.mock.calls[0][0];
    expect(arg.where).toEqual({ userId: 'student-1', status: 'APPROVED', authorDeletedAt: null });
    expect(arg.take).toBeLessThanOrEqual(100);
  });

  it('counts only APPROVED replies by other users after since', async () => {
    mockNoteFindMany.mockResolvedValue([note('n1')]);
    const since = new Date(Date.now() - 3600_000).toISOString();
    await get(`?since=${encodeURIComponent(since)}`);
    const where = mockReplyGroupBy.mock.calls[0][0].where;
    expect(where.status).toBe('APPROVED');
    expect(where.userId).toEqual({ not: 'student-1' });
    expect(where.noteId).toEqual({ in: ['n1'] });
    expect(where.createdAt).toEqual({ gt: new Date(since) });
  });

  it('clamps a very old since to 30 days', async () => {
    mockNoteFindMany.mockResolvedValue([note('n1')]);
    await get('?since=2001-01-01T00:00:00Z');
    const gt: Date = mockReplyGroupBy.mock.calls[0][0].where.createdAt.gt;
    const ageDays = (Date.now() - gt.getTime()) / 86400_000;
    expect(ageDays).toBeGreaterThan(29.9);
    expect(ageDays).toBeLessThan(30.1);
  });

  it('lists notes with new replies, newest first, and drops notes without any', async () => {
    mockNoteFindMany.mockResolvedValue([note('n1'), note('n2'), note('n3')]);
    mockReplyGroupBy.mockResolvedValue([
      { noteId: 'n1', _count: { _all: 2 }, _max: { createdAt: new Date('2026-01-02T00:00:00Z') } },
      { noteId: 'n3', _count: { _all: 1 }, _max: { createdAt: new Date('2026-01-03T00:00:00Z') } },
    ]);
    const res = await get('?since=2026-01-01T00:00:00Z');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.items.map((i: any) => i.noteId)).toEqual(['n3', 'n1']);
    expect(res.body.items[1]).toEqual({
      noteId: 'n1',
      roomId: 'room-1',
      roomName: 'Exam Stress',
      notePreview: 'hello',
      newReplies: 2,
      lastReplyAt: '2026-01-02T00:00:00.000Z',
    });
  });

  it('truncates the preview to 80 characters', async () => {
    mockNoteFindMany.mockResolvedValue([note('n1', 'x'.repeat(300))]);
    mockReplyGroupBy.mockResolvedValue([{ noteId: 'n1', _count: { _all: 1 }, _max: { createdAt: new Date() } }]);
    const res = await get();
    expect(res.body.items[0].notePreview).toHaveLength(80);
  });

  it('caps the list at 20 notes', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `n${i}`);
    mockNoteFindMany.mockResolvedValue(ids.map((id) => note(id)));
    mockReplyGroupBy.mockResolvedValue(
      ids.map((id, i) => ({ noteId: id, _count: { _all: 1 }, _max: { createdAt: new Date(2026, 0, 1, 0, i) } }))
    );
    const res = await get();
    expect(res.body.items).toHaveLength(20);
  });

  it('exposes nothing that identifies a replier', async () => {
    mockNoteFindMany.mockResolvedValue([note('n1')]);
    mockReplyGroupBy.mockResolvedValue([
      // Even if the data layer returned extra fields, the response is built from an allow-list.
      { noteId: 'n1', userId: 'replier-9', nickname: 'Soft Panda', email: 'r@example.test', _count: { _all: 1 }, _max: { createdAt: new Date() } },
    ]);
    const res = await get();
    const text = JSON.stringify(res.body);
    for (const leak of ['replier-9', 'Soft Panda', 'r@example.test', 'userId', 'nickname', 'email', 'avatar']) {
      expect(text).not.toContain(leak);
    }
    expect(Object.keys(res.body.items[0]).sort()).toEqual(
      ['lastReplyAt', 'newReplies', 'noteId', 'notePreview', 'roomId', 'roomName']
    );
    // the replier query never selects identity fields
    expect(mockReplyGroupBy.mock.calls[0][0].by).toEqual(['noteId']);
  });
});
