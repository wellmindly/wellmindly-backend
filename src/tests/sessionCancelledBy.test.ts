import { describe, it, expect, vi, afterAll } from 'vitest';
import request from 'supertest';

// Real database (B-103). Every cancel path records who cancelled, so the counselor portal can
// tell an admin's cancel from a counselor's even with a custom reason. Mail and pushes are mocked.
vi.mock('../utils/emailQueue', () => ({ queueEmail: vi.fn() }));
vi.mock('../utils/mailer', async (orig) => ({
  ...(await orig<typeof import('../utils/mailer')>()),
  sendEmail: vi.fn().mockResolvedValue(true),
}));
vi.mock('../services/pushSender', async (orig) => ({
  ...(await orig<typeof import('../services/pushSender')>()),
  sendPush: vi.fn().mockResolvedValue(undefined),
}));

import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';
import { anonymiseCounselor } from '../routes/auth';
import { CANCELLED_BY } from '../lib/sessionCancel';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const tag = `ccb${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const userIds: string[] = [];
const profileIds: string[] = [];
let n = 0;

async function mkUser(role: 'STUDENT' | 'COUNSELOR' | 'ADMIN') {
  const u = await prisma.user.create({
    data: { email: `${tag}-${role.toLowerCase()}${++n}@example.test`, firstName: 'T', lastName: `${role}${n}`, role, passwordHash: 'x' },
  });
  userIds.push(u.id);
  return u;
}
async function mkCounselor() {
  const u = await mkUser('COUNSELOR');
  const p = await prisma.counselorProfile.create({ data: { userId: u.id, credentials: 'PhD', specializations: [], status: 'ACTIVE' } });
  profileIds.push(p.id);
  return { user: u, profileId: p.id, token: signToken({ sub: u.id, email: u.email, role: 'COUNSELOR', universityId: null }) };
}
let slot = 0;
const mkSession = (profileId: string, studentId: string, startMs: number, extra: Record<string, unknown> = {}) =>
  prisma.counselorSession.create({
    data: {
      counselorId: profileId, studentId, startTime: new Date(startMs), endTime: new Date(startMs + HOUR),
      status: 'CONFIRMED', meetingLink: `https://meet.jit.si/wellmindly-counseling-${tag}-${++slot}`, ...extra,
    },
  });
const cancelledBy = async (id: string) => (await prisma.counselorSession.findUnique({ where: { id }, select: { status: true, cancelledBy: true, cancellationReason: true } }))!;

afterAll(async () => {
  await prisma.counselorSession.deleteMany({ where: { counselorId: { in: profileIds } } });
  await prisma.counselorProfile.deleteMany({ where: { id: { in: profileIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});

describe('CounselorSession.cancelledBy is set on every cancel path', () => {
  it('student cancel -> STUDENT', async () => {
    const c = await mkCounselor();
    const s = await mkUser('STUDENT');
    const sess = await mkSession(c.profileId, s.id, Date.now() + 2 * DAY);
    const token = signToken({ sub: s.id, email: s.email, role: 'STUDENT', universityId: null });
    const res = await request(app).post(`/api/v1/students/sessions/${sess.id}/cancel`).set('Authorization', `Bearer ${token}`).send({ reason: 'Exam clash' });
    expect(res.status).toBe(200);
    expect(await cancelledBy(sess.id)).toEqual({ status: 'CANCELLED_BY_STUDENT', cancelledBy: 'STUDENT', cancellationReason: 'Exam clash' });
  });

  it('counselor cancel -> COUNSELOR, and the status response carries it', async () => {
    const c = await mkCounselor();
    const s = await mkUser('STUDENT');
    const sess = await mkSession(c.profileId, s.id, Date.now() + 2 * DAY);
    const res = await request(app)
      .patch(`/api/v1/counselors/me/sessions/${sess.id}/status`)
      .set('Authorization', `Bearer ${c.token}`)
      .send({ status: 'CANCELLED_BY_COUNSELOR', reason: 'Unwell' });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain('"cancelledBy":"COUNSELOR"');
    expect(await cancelledBy(sess.id)).toEqual({ status: 'CANCELLED_BY_COUNSELOR', cancelledBy: 'COUNSELOR', cancellationReason: 'Unwell' });
  });

  it('admin cancel -> ADMIN, with a custom reason or the default', async () => {
    const c = await mkCounselor();
    const s = await mkUser('STUDENT');
    const admin = await mkUser('ADMIN');
    const token = signToken({ sub: admin.id, email: admin.email, role: 'ADMIN', universityId: null });
    const custom = await mkSession(c.profileId, s.id, Date.now() + 2 * DAY);
    const plain = await mkSession(c.profileId, s.id, Date.now() + 3 * DAY);
    expect((await request(app).put(`/api/v1/admin/sessions/${custom.id}/cancel`).set('Authorization', `Bearer ${token}`).send({ reason: 'Counselor unavailable this week' })).status).toBe(200);
    expect((await request(app).put(`/api/v1/admin/sessions/${plain.id}/cancel`).set('Authorization', `Bearer ${token}`).send({})).status).toBe(200);
    // The status alone looks like a counselor's cancel; cancelledBy says who it was.
    expect(await cancelledBy(custom.id)).toEqual({ status: 'CANCELLED_BY_COUNSELOR', cancelledBy: 'ADMIN', cancellationReason: 'Counselor unavailable this week' });
    expect((await cancelledBy(plain.id)).cancelledBy).toBe('ADMIN');
  });

  it('counselor account deletion -> SYSTEM, only on the upcoming bookings it cancels', async () => {
    const c = await mkCounselor();
    const s = await mkUser('STUDENT');
    const upcoming = await mkSession(c.profileId, s.id, Date.now() + 2 * DAY);
    const done = await mkSession(c.profileId, s.id, Date.now() - 2 * DAY, { status: 'COMPLETED' });
    await (await anonymiseCounselor({ id: c.user.id, email: c.user.email }, c.profileId)).notified;
    expect(await cancelledBy(upcoming.id)).toEqual({ status: 'CANCELLED_BY_COUNSELOR', cancelledBy: 'SYSTEM', cancellationReason: 'Counselor account deleted' });
    expect((await cancelledBy(done.id)).cancelledBy).toBeNull();
  });
});

describe('counselor session payloads', () => {
  it('GET /me/sessions returns cancelledBy; rows cancelled before the column existed stay null', async () => {
    const c = await mkCounselor();
    const s = await mkUser('STUDENT');
    const byAdmin = await mkSession(c.profileId, s.id, Date.now() + 2 * DAY, { status: 'CANCELLED_BY_COUNSELOR', cancellationReason: 'Room booked', cancelledBy: 'ADMIN' });
    const old = await mkSession(c.profileId, s.id, Date.now() + 3 * DAY, { status: 'CANCELLED_BY_COUNSELOR', cancellationReason: 'Cancelled by Administrator from Master Calendar' });
    const live = await mkSession(c.profileId, s.id, Date.now() + 4 * DAY);
    const res = await request(app).get('/api/v1/counselors/me/sessions').set('Authorization', `Bearer ${c.token}`);
    expect(res.status).toBe(200);
    const rows: any[] = res.body.data ?? res.body;
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by[byAdmin.id].cancelledBy).toBe('ADMIN');
    expect(by[old.id].cancelledBy).toBeNull();
    expect(by[live.id].cancelledBy).toBeNull();
  });
});

describe('the database refuses any other value', () => {
  it('CHECK constraint', async () => {
    const c = await mkCounselor();
    const s = await mkUser('STUDENT');
    const sess = await mkSession(c.profileId, s.id, Date.now() + 5 * DAY);
    await expect(prisma.counselorSession.update({ where: { id: sess.id }, data: { cancelledBy: 'UNIVERSITY' } })).rejects.toThrow();
    for (const v of CANCELLED_BY) await prisma.counselorSession.update({ where: { id: sess.id }, data: { cancelledBy: v } });
  });
});
