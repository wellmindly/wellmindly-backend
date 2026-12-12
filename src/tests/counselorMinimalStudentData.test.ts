import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

// A fake Prisma that honours `select`, so the test sees what the route would really return
// from a fat database row (email, raw feedback answers, duplicate studentId fields).
function project(row: any, select: any): any {
  if (!select) return row;
  const out: any = {};
  for (const [k, v] of Object.entries(select)) {
    if (!v) continue;
    out[k] = v === true ? row[k] : Array.isArray(row[k]) ? row[k].map((r: any) => project(r, (v as any).select)) : row[k] ? project(row[k], (v as any).select) : row[k];
  }
  return out;
}

const fatNote = (i: number) => ({
  id: `n${i}`, sessionId: 's1', counselorId: 'p1', studentId: 'stu-1', title: 'T', content: 'C',
  isPrivate: true, isDraft: false, deletedAt: null, createdAt: new Date(), updatedAt: new Date(),
});
const fatSession = (id: string, start: Date) => ({
  id, counselorId: 'p1', studentId: 'stu-1', startTime: start, endTime: new Date(+start + 3600000),
  status: 'COMPLETED', meetingLink: 'https://meet.jit.si/room', cancellationReason: null, version: 1,
  deletedAt: null, createdAt: new Date(), updatedAt: new Date(),
  student: { id: 'stu-1', firstName: 'Alice', lastName: 'Smith', email: 'alice@example.test', passwordHash: 'x' },
  notes: [fatNote(1)],
  studentFeedback: { id: 'sf', sessionId: id, counselorId: 'p1', studentId: 'stu-1', rating: 5, comments: 'great', answers: { q1: 'private' }, createdAt: new Date() },
  counselorFeedback: { id: 'cf', sessionId: id, counselorId: 'p1', studentId: 'stu-1', rating: 4, summaryNote: 'ok', answers: { q: 1 }, createdAt: new Date() },
});

const db = vi.hoisted(() => ({
  counselorProfile: { findUnique: vi.fn() },
  counselorSession: { findMany: vi.fn() },
  sessionNote: { findMany: vi.fn() },
  user: { findFirst: vi.fn() },
  auditLog: { create: vi.fn().mockResolvedValue({ id: 'a' }) },
  $executeRawUnsafe: vi.fn().mockResolvedValue(0),
}));
vi.mock('../lib/prisma', () => ({ default: db }));

import app from '../app';
import { signToken } from '../lib/jwt';

const token = signToken({ sub: 'c-user-1', email: 'c@example.test', role: 'COUNSELOR', universityId: null });
const get = (url: string) => request(app).get(url).set('Authorization', `Bearer ${token}`);

const keysDeep = (v: any, acc = new Set<string>()): Set<string> => {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, acc));
  else if (v && typeof v === 'object' && !(v instanceof Date)) {
    for (const [k, x] of Object.entries(v)) { acc.add(k); keysDeep(x, acc); }
  }
  return acc;
};

describe('counselor student-data minimisation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.counselorProfile.findUnique.mockResolvedValue({ id: 'p1', userId: 'c-user-1', user: { id: 'c-user-1', firstName: 'K', lastName: 'S', email: 'c@example.test' } });
    db.counselorSession.findMany.mockImplementation(async (args: any) => [project(fatSession('s1', new Date()), args.select)]);
    db.sessionNote.findMany.mockImplementation(async (args: any) => [project(fatNote(1), args.select)]);
    db.user.findFirst.mockImplementation(async (args: any) => project(fatSession('s1', new Date()).student, args.select));
  });

  it('/me/sessions has no email, answers or duplicated studentId', async () => {
    const res = await get('/api/v1/counselors/me/sessions');
    expect(res.status).toBe(200);
    const keys = keysDeep(res.body);
    for (const bad of ['email', 'answers', 'studentId', 'counselorId', 'passwordHash']) expect(keys.has(bad)).toBe(false);
    const s = res.body.data[0];
    expect(s.student).toEqual({ id: 'stu-1', firstName: 'Alice', lastName: 'Smith' });
    expect(s.notes[0].content).toBe('C');
    expect(s.counselorFeedback.summaryNote).toBe('ok');
    expect(s.meetingLink).toContain('meet.jit.si/room');
  });

  it('/me/sessions carries the server clock as meta.serverTime (ISO)', async () => {
    const before = Date.now();
    const res = await get('/api/v1/counselors/me/sessions');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(Object.keys(res.body.meta)).toEqual(['serverTime']);
    const t = res.body.meta.serverTime;
    expect(t).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(t)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(t)).toBeLessThanOrEqual(Date.now());
  });

  it('/timeline has no email, answers or duplicated studentId', async () => {
    const res = await get('/api/v1/counselors/me/students/stu-1/timeline');
    expect(res.status).toBe(200);
    const keys = keysDeep(res.body);
    for (const bad of ['email', 'answers', 'studentId', 'counselorId']) expect(keys.has(bad)).toBe(false);
    expect(res.body.data.student.id).toBe('stu-1');
    expect(res.body.data.notes).toHaveLength(1);
  });

  it('default /me/sessions is unpaged; from/to/limit/before are applied', async () => {
    await get('/api/v1/counselors/me/sessions');
    let args = db.counselorSession.findMany.mock.calls[0][0];
    expect(args.take).toBeUndefined();
    expect(args.where).toEqual({ counselorId: 'p1', deletedAt: null });

    await get('/api/v1/counselors/me/sessions?from=2026-01-01&to=2026-02-01&before=2026-01-20&limit=20');
    args = db.counselorSession.findMany.mock.calls[1][0];
    expect(args.take).toBe(20);
    expect(args.where.startTime).toEqual({ gte: new Date('2026-01-01'), lte: new Date('2026-02-01'), lt: new Date('2026-01-20') });
  });

  it('rejects bad paging params', async () => {
    expect((await get('/api/v1/counselors/me/sessions?from=nope')).status).toBe(400);
    expect((await get('/api/v1/counselors/me/sessions?limit=0')).status).toBe(400);
    expect((await get('/api/v1/counselors/me/sessions?limit=9999')).status).toBe(400);
  });
});
