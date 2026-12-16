import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';

// Real database. The mail queue is mocked (so nothing is sent), FCM is a fake client, and both
// can be made to throw to prove a counselor deletion never depends on them.
const queued = vi.hoisted(() => ({ fn: null as any, throwIt: false }));
vi.mock('../utils/emailQueue', () => {
  queued.fn = vi.fn((_opts: { to: string; subject: string; html: string }) => {
    if (queued.throwIt) throw new Error('queue exploded');
  });
  return { queueEmail: queued.fn };
});
vi.mock('../utils/mailer', async (orig) => ({
  ...(await orig<typeof import('../utils/mailer')>()),
  sendEmail: vi.fn().mockResolvedValue(true),
}));
const pushControl = vi.hoisted(() => ({ throwIt: false, calls: [] as { userId: string; kind: string; dedupeKey: string }[] }));
vi.mock('../services/pushSender', async (orig) => {
  const real = await orig<typeof import('../services/pushSender')>();
  return {
    ...real,
    sendPush: vi.fn(async (input: Parameters<typeof real.sendPush>[0]) => {
      pushControl.calls.push({ userId: input.userId, kind: input.kind, dedupeKey: input.dedupeKey });
      if (pushControl.throwIt) throw new Error('push exploded');
      return real.sendPush(input);
    }),
  };
});

import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';
import { anonymiseCounselor } from '../routes/auth';
import { sessionDedupeKey } from '../services/sessionPushes';
import { setFcmClientForTests, type FcmClient, type FcmMessage } from '../services/fcm';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const tag = `cdn${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const userIds: string[] = [];
const profileIds: string[] = [];
let n = 0;
let fcmSent: FcmMessage[] = [];
const fake: FcmClient = { projectId: 'test', send: async (m) => { fcmSent.push(m); return { ok: true, prune: false }; } };

async function mkStudent(opts: { timezone?: string; sessionReminders?: boolean; deleted?: boolean } = {}) {
  const k = ++n;
  const u = await prisma.user.create({
    data: {
      email: `${tag}-s${k}@example.test`, firstName: `Stu${k}`, lastName: 'Dent', role: 'STUDENT',
      timezone: opts.timezone ?? 'UTC', deletedAt: opts.deleted ? new Date() : null,
    },
  });
  userIds.push(u.id);
  await prisma.deviceToken.create({ data: { userId: u.id, token: `${tag}:${k}:APA91b-${'z'.repeat(40)}`, platform: 'android' } });
  // Quiet hours placed away from the real clock (in the student's zone, which the preference
  // holds, as on a device), so the push outcome never depends on it. Emails use the same zone.
  const zone = opts.timezone ?? 'UTC';
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
  const hh = (x: number) => `${String(x % 24).padStart(2, '0')}:00`;
  await prisma.notificationPreference.create({
    data: { userId: u.id, timezone: zone, quietHoursStart: hh(h + 2), quietHoursEnd: hh(h + 3), sessionReminders: opts.sessionReminders ?? true },
  });
  return u;
}

async function mkCounselor() {
  const k = ++n;
  const u = await prisma.user.create({
    data: { email: `${tag}-c${k}@example.test`, firstName: 'Cora', lastName: `Private${k}`, role: 'COUNSELOR', passwordHash: 'x' },
  });
  userIds.push(u.id);
  const p = await prisma.counselorProfile.create({
    data: { userId: u.id, credentials: 'PhD', specializations: [], status: 'ACTIVE', bio: 'private bio', phone: '999' },
  });
  profileIds.push(p.id);
  return { user: u, profileId: p.id };
}

let slot = 0;
async function mkSession(profileId: string, studentId: string, startMs: number, status: string = 'CONFIRMED') {
  return prisma.counselorSession.create({
    data: {
      counselorId: profileId, studentId, startTime: new Date(startMs), endTime: new Date(startMs + HOUR),
      status: status as any, meetingLink: `https://meet.jit.si/wellmindly-counseling-${tag}-${++slot}`,
    },
  });
}

const mailsTo = (email: string) => queued.fn.mock.calls.map((c: any[]) => c[0]).filter((o: any) => o.to === email);
const cancelledRows = (userId: string) =>
  prisma.notification.findMany({ where: { userId, dedupeKey: { startsWith: 'session_changed:' } } });

beforeAll(() => setFcmClientForTests(fake));
afterAll(async () => {
  setFcmClientForTests(undefined);
  await prisma.counselorSession.deleteMany({ where: { counselorId: { in: profileIds } } });
  await prisma.counselorProfile.deleteMany({ where: { id: { in: profileIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});
beforeEach(() => {
  queued.fn.mockClear();
  queued.throwIt = false;
  pushControl.throwIt = false;
  pushControl.calls = [];
  fcmSent = [];
  setFcmClientForTests(fake);
});
afterEach(() => setFcmClientForTests(fake));

describe('students are told when a deleted counselor cancels their upcoming sessions', () => {
  it('each upcoming PENDING or CONFIRMED booking gets one email and one neutral push; others get nothing', async () => {
    const { user: cu, profileId } = await mkCounselor();
    const a = await mkStudent();
    const b = await mkStudent({ timezone: 'Asia/Kolkata' });
    const now = Date.now();
    const confirmed = await mkSession(profileId, a.id, now + 3 * DAY);
    const pending = await mkSession(profileId, b.id, now + 4 * DAY, 'PENDING');
    const past = await mkSession(profileId, a.id, now - 3 * DAY);
    const done = await mkSession(profileId, a.id, now - 5 * DAY, 'COMPLETED');
    const studentCancelled = await mkSession(profileId, b.id, now + 5 * DAY, 'CANCELLED_BY_STUDENT');

    const out = await anonymiseCounselor({ id: cu.id, email: cu.email }, profileId);
    await out.notified;

    const status = async (id: string) => (await prisma.counselorSession.findUnique({ where: { id } }))!.status;
    expect(await status(confirmed.id)).toBe('CANCELLED_BY_COUNSELOR');
    expect(await status(pending.id)).toBe('CANCELLED_BY_COUNSELOR');
    expect(await status(past.id)).toBe('CONFIRMED');
    expect(await status(done.id)).toBe('COMPLETED');
    expect(await status(studentCancelled.id)).toBe('CANCELLED_BY_STUDENT');

    const [ma, mb] = [mailsTo(a.email), mailsTo(b.email)];
    expect(ma).toHaveLength(1);
    expect(mb).toHaveLength(1);
    expect(ma[0].subject).toBe('Your session has been cancelled');
    expect(ma[0].html).toContain('has been cancelled because the counselor is no longer available. You can book another counselor in Wellmindly.');
    // The student's own time zone, as in the other booking emails.
    expect(mb[0].html).toContain('(Asia/Kolkata)');
    expect(ma[0].html).toContain('UTC');
    for (const m of [...ma, ...mb]) {
      // Nothing about the counselor, and no reason beyond "no longer available".
      expect(m.html).not.toMatch(/Cora|Private|PhD|private bio|deleted/i);
      expect(m.html).not.toContain(cu.email);
      expect(`${m.subject} ${m.html}`).not.toMatch(/counseling|therapy|coach/i);
    }

    expect((await cancelledRows(a.id)).map((r) => r.dedupeKey)).toEqual([sessionDedupeKey.cancelled(confirmed.id)]);
    expect((await cancelledRows(b.id)).map((r) => r.dedupeKey)).toEqual([sessionDedupeKey.cancelled(pending.id)]);
    expect(fcmSent).toHaveLength(2);
    for (const m of fcmSent) expect(JSON.stringify(m)).not.toMatch(/counsel|therapy|mental|crisis|Cora/i);
  });

  it('re-running the deletion does not notify anyone again', async () => {
    const { user: cu, profileId } = await mkCounselor();
    const s = await mkStudent();
    await mkSession(profileId, s.id, Date.now() + 2 * DAY);
    await (await anonymiseCounselor({ id: cu.id, email: cu.email }, profileId)).notified;
    expect(mailsTo(s.email)).toHaveLength(1);
    expect(pushControl.calls).toHaveLength(1);

    queued.fn.mockClear();
    pushControl.calls = [];
    await (await anonymiseCounselor({ id: cu.id, email: `deleted-${cu.id}@deleted.invalid` }, profileId)).notified;
    expect(mailsTo(s.email)).toHaveLength(0);
    expect(pushControl.calls).toHaveLength(0);
    expect(await cancelledRows(s.id)).toHaveLength(1);
  });

  it('two deletions racing each other notify each student once', async () => {
    const { user: cu, profileId } = await mkCounselor();
    const s = await mkStudent();
    await mkSession(profileId, s.id, Date.now() + 2 * DAY);
    await mkSession(profileId, s.id, Date.now() + 3 * DAY);
    const runs = await Promise.allSettled([
      anonymiseCounselor({ id: cu.id, email: cu.email }, profileId),
      anonymiseCounselor({ id: cu.id, email: cu.email }, profileId),
    ]);
    await Promise.all(runs.map((r) => (r.status === 'fulfilled' ? r.value.notified : undefined)));
    expect(runs.some((r) => r.status === 'fulfilled')).toBe(true);
    expect(mailsTo(s.email)).toHaveLength(2); // one per session
    expect(pushControl.calls).toHaveLength(2);
    expect(await cancelledRows(s.id)).toHaveLength(2);
  });

  it('push preferences apply: switched-off session pushes still get the email but no push', async () => {
    const { user: cu, profileId } = await mkCounselor();
    const s = await mkStudent({ sessionReminders: false });
    await mkSession(profileId, s.id, Date.now() + 2 * DAY);
    await (await anonymiseCounselor({ id: cu.id, email: cu.email }, profileId)).notified;
    expect(mailsTo(s.email)).toHaveLength(1);
    expect(fcmSent).toHaveLength(0);
  });

  it('a deleted student account is not emailed or pushed', async () => {
    const { user: cu, profileId } = await mkCounselor();
    const s = await mkStudent({ deleted: true });
    await mkSession(profileId, s.id, Date.now() + 2 * DAY);
    await (await anonymiseCounselor({ id: cu.id, email: cu.email }, profileId)).notified;
    expect(mailsTo(s.email)).toHaveLength(0);
    expect(fcmSent).toHaveLength(0);
  });

  it('the deletion succeeds even when the mail queue and the push both throw', async () => {
    queued.throwIt = true;
    pushControl.throwIt = true;
    const { user: cu, profileId } = await mkCounselor();
    const s = await mkStudent();
    const sess = await mkSession(profileId, s.id, Date.now() + 2 * DAY);
    const token = signToken({ sub: cu.id, email: cu.email, role: 'COUNSELOR', universityId: null } as any);
    const res = await request(app).delete('/api/auth/account').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect((await prisma.counselorSession.findUnique({ where: { id: sess.id } }))!.status).toBe('CANCELLED_BY_COUNSELOR');
    expect((await prisma.user.findUnique({ where: { id: cu.id } }))!.deletedAt).not.toBeNull();
    await vi.waitFor(() => expect(pushControl.calls).toHaveLength(1));
    expect(fcmSent).toHaveLength(0);
  });

  it('removal from the admin console notifies the student too', async () => {
    const admin = await prisma.user.create({ data: { email: `${tag}-admin@example.test`, firstName: 'A', lastName: 'D', role: 'ADMIN' } });
    userIds.push(admin.id);
    const { profileId } = await mkCounselor();
    const s = await mkStudent();
    const sess = await mkSession(profileId, s.id, Date.now() + 2 * DAY);
    const token = signToken({ sub: admin.id, email: admin.email, role: 'ADMIN', universityId: null } as any);
    const res = await request(app).delete(`/api/v1/admin/counselors/${profileId}`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    await vi.waitFor(async () => expect(await cancelledRows(s.id)).toHaveLength(1));
    expect(mailsTo(s.email)).toHaveLength(1);
    expect((await cancelledRows(s.id))[0].dedupeKey).toBe(sessionDedupeKey.cancelled(sess.id));
    // A second removal is refused and tells nobody again.
    queued.fn.mockClear();
    const again = await request(app).delete(`/api/v1/admin/counselors/${profileId}`).set('Authorization', `Bearer ${token}`);
    expect(again.status).toBe(404);
    expect(mailsTo(s.email)).toHaveLength(0);
  });
});
