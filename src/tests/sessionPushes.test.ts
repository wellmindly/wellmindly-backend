import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';

// Real database. Emails are queued (mocked), FCM is a fake client, and sendPush can be made to throw.
const queued = vi.hoisted(() => vi.fn());
vi.mock('../utils/emailQueue', () => ({ queueEmail: queued }));
vi.mock('../utils/mailer', async (orig) => ({
  ...(await orig<typeof import('../utils/mailer')>()),
  sendEmail: vi.fn().mockResolvedValue(true),
}));
const pushControl = vi.hoisted(() => ({
  throwIt: false,
  calls: [] as { userId: string; kind: string; dedupeKey: string }[],
  pending: [] as Promise<unknown>[], // every sendPush started, so a test can wait for them to finish
}));
vi.mock('../services/pushSender', async (orig) => {
  const real = await orig<typeof import('../services/pushSender')>();
  return {
    ...real,
    sendPush: vi.fn((input: Parameters<typeof real.sendPush>[0]) => {
      pushControl.calls.push({ userId: input.userId, kind: input.kind, dedupeKey: input.dedupeKey });
      const p = pushControl.throwIt ? Promise.reject(new Error('push exploded')) : real.sendPush(input);
      pushControl.pending.push(p.catch(() => undefined));
      return p;
    }),
  };
});
// Booking itself is covered elsewhere; here it only has to return a real session row.
vi.mock('../services/bookingService', async (orig) => {
  const real = await orig<typeof import('../services/bookingService')>();
  const { default: prisma } = await import('../lib/prisma');
  return {
    ...real,
    bookSessionTransaction: vi.fn(async (a: { studentId: string; counselorId: string; startTimeUtc: Date; endTimeUtc: Date }) =>
      prisma.counselorSession.create({
        data: { studentId: a.studentId, counselorId: a.counselorId, startTime: a.startTimeUtc, endTime: a.endTimeUtc, status: 'CONFIRMED', meetingLink: `https://meet.jit.si/wellmindly-counseling-qa-${a.startTimeUtc.getTime()}` },
        include: { counselor: { include: { user: true } }, student: true },
      })
    ),
  };
});

// Every pushSessionToStudent the routes fire (`void pushSessionToStudent(...)`) is recorded, so a test
// can wait for all of them to finish instead of sleeping a fixed time.
const sessionInFlight = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock('../services/sessionPushes', async (orig) => {
  const real = await orig<typeof import('../services/sessionPushes')>();
  return {
    ...real,
    pushSessionToStudent: (...args: Parameters<typeof real.pushSessionToStudent>) => {
      const p = real.pushSessionToStudent(...args);
      sessionInFlight.push(p);
      return p;
    },
  };
});

import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';
import { createReminderRunner, FEEDBACK_ASK_DELAY_MS } from '../utils/reminderService';
import { setFcmClientForTests, type FcmClient, type FcmMessage } from '../services/fcm';
import { anonymiseCounselor } from '../routes/auth';
import { pushSessionToStudent, sessionDedupeKey } from '../services/sessionPushes';

const MIN = 60_000;
const TICK = 5 * MIN;
const sfx = `sp${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const ids: Record<string, string> = {};
const tok: Record<string, string> = {};
let counselorProfileId = '';
// Far future, odd second, a fresh week per test so no other file's sessions share the windows.
let base = Date.UTC(2032, 4, 5, 9, 0, 11);

let fcmSent: FcmMessage[] = [];
const fake: FcmClient = { projectId: 'test', send: async (m) => { fcmSent.push(m); return { ok: true, prune: false }; } };

async function makeSession(startMs: number, over: Record<string, unknown> = {}) {
  return prisma.counselorSession.create({
    data: {
      counselorId: counselorProfileId,
      studentId: ids.student,
      startTime: new Date(startMs),
      endTime: new Date(startMs + 60 * MIN),
      meetingLink: `https://meet.jit.si/wellmindly-counseling-${sfx}-${startMs}`,
      status: 'CONFIRMED',
      ...over,
    },
  });
}

const rowsFor = (userId: string, prefix: string) =>
  prisma.notification.findMany({ where: { userId, dedupeKey: { startsWith: prefix } } });
const studentEmailsQueued = () => queued.mock.calls.filter((c) => c[0].to === `${sfx}-student@example.test`);

beforeAll(async () => {
  const mk = async (k: string, role: 'STUDENT' | 'COUNSELOR' | 'ADMIN') => {
    const u = await prisma.user.create({ data: { email: `${sfx}-${k}@example.test`, firstName: 'QA', lastName: k, role } });
    ids[k] = u.id;
    tok[k] = signToken({ sub: u.id, email: u.email, role, universityId: role === 'STUDENT' ? 'uni-qa' : null } as any);
  };
  await mk('student', 'STUDENT');
  await mk('counselor', 'COUNSELOR');
  await mk('admin', 'ADMIN');
  counselorProfileId = (await prisma.counselorProfile.create({ data: { userId: ids.counselor, credentials: 'x', specializations: [], status: 'ACTIVE' } })).id;
  await prisma.deviceToken.create({ data: { userId: ids.student, token: `${sfx}:APA91b-${'z'.repeat(40)}`, platform: 'android' } });
});

afterAll(async () => {
  setFcmClientForTests(undefined);
  await prisma.auditLog.deleteMany({ where: { actorId: { in: Object.values(ids) } } });
  await prisma.counselorSession.deleteMany({ where: { counselorId: counselorProfileId } });
  await prisma.counselorProfile.deleteMany({ where: { id: counselorProfileId } });
  await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
});

/** Waits until every session push started so far, and every sendPush, has finished. */
async function settlePushes() {
  while (sessionInFlight.length || pushControl.pending.length) {
    await Promise.allSettled([...sessionInFlight.splice(0), ...pushControl.pending.splice(0)]);
  }
}

beforeEach(() => {
  sessionInFlight.length = 0;
  queued.mockClear();
  pushControl.throwIt = false;
  pushControl.calls = [];
  pushControl.pending = [];
  fcmSent = [];
  setFcmClientForTests(fake);
  base += 7 * 24 * 60 * MIN;
});
afterEach(() => setFcmClientForTests(undefined));

/** Runs the scheduler so `start - offset` falls inside the tick window. */
async function tickAt(runner: ReturnType<typeof createReminderRunner>, at: number) {
  await runner.check(new Date(at - TICK)); // establishes lastTickAt
  await runner.check(new Date(at));
}

describe('reminder pushes on the scheduler', () => {
  it('1 h and 10 min reminders push once each, after the emails', async () => {
    const s = await makeSession(base);
    const runner = createReminderRunner();
    await tickAt(runner, base - 60 * MIN + MIN);
    await runner.check(new Date(base - 10 * MIN + MIN));
    const rows = await prisma.notification.findMany({ where: { userId: ids.student, dedupeKey: { contains: s.id } } });
    expect(rows.map((r) => r.type).sort()).toEqual(['session_10m', 'session_1h']);
    expect(rows.every((r) => r.pushStatus === 'SENT')).toBe(true);
    expect(fcmSent.map((m) => m.data.kind).sort()).toEqual(['session_10m', 'session_1h']);
    expect(studentEmailsQueued().length).toBe(2);
  });

  it('is idempotent across runs and across two runners (instances)', async () => {
    const s = await makeSession(base);
    const at = base - 60 * MIN + MIN;
    const a = createReminderRunner();
    const b = createReminderRunner();
    await Promise.all([tickAt(a, at), tickAt(b, at)]);
    await a.check(new Date(at + 1000)); // overlapping re-run
    await b.check(new Date(at + 2000));
    expect(await rowsFor(ids.student, `session_1h:${s.id}:${s.startTime.getTime()}:`)).toHaveLength(1);
    expect(fcmSent.filter((m) => m.data.kind === 'session_1h')).toHaveLength(1);
    expect(studentEmailsQueued().length).toBe(1);
  });

  it('a cancelled session gets no reminders and no feedback ask', async () => {
    const s = await makeSession(base, { status: 'CANCELLED_BY_COUNSELOR' });
    const runner = createReminderRunner();
    await tickAt(runner, base - 60 * MIN + MIN);
    await runner.check(new Date(base - 10 * MIN + MIN));
    await tickAt(runner, base + 60 * MIN + FEEDBACK_ASK_DELAY_MS + MIN);
    expect(await prisma.notification.count({ where: { userId: ids.student, dedupeKey: { contains: s.id } } })).toBe(0);
    expect(fcmSent).toHaveLength(0);
    expect(studentEmailsQueued()).toHaveLength(0);
  });

  it('reminder emails still go out when the push throws', async () => {
    pushControl.throwIt = true;
    const s = await makeSession(base);
    const runner = createReminderRunner();
    await expect(tickAt(runner, base - 60 * MIN + MIN)).resolves.toBeUndefined();
    expect(pushControl.calls.some((c) => c.dedupeKey.startsWith(`session_1h:${s.id}:${s.startTime.getTime()}:`))).toBe(true);
    expect(queued.mock.calls.filter((c) => String(c[0].subject).includes('in 1 hour')).length).toBeGreaterThanOrEqual(2); // student + counselor
    expect((await prisma.counselorSession.findUnique({ where: { id: s.id } }))?.reminder1hSentAt).toBeInstanceOf(Date);
  });

  it('a moved session gets reminders for its new time', async () => {
    const s = await makeSession(base);
    const runner = createReminderRunner();
    await tickAt(runner, base - 60 * MIN + MIN);
    const newStart = base + 2 * 24 * 60 * MIN;
    await prisma.counselorSession.update({ where: { id: s.id }, data: { startTime: new Date(newStart), endTime: new Date(newStart + 60 * MIN), reminder1hSentAt: null } });
    const r2 = createReminderRunner();
    await tickAt(r2, newStart - 60 * MIN + MIN);
    expect(fcmSent.filter((m) => m.data.kind === 'session_1h')).toHaveLength(2);
  });

  it('a session moved away and back to the same time is reminded again', async () => {
    const s = await makeSession(base);
    await tickAt(createReminderRunner(), base - 60 * MIN + MIN);
    // Moved away (claims reset) and back to the same start, as the reschedule route does.
    await prisma.counselorSession.update({ where: { id: s.id }, data: { reminder1hSentAt: null } });
    await tickAt(createReminderRunner(), base - 60 * MIN + 2 * MIN);
    expect(await rowsFor(ids.student, `session_1h:${s.id}:${s.startTime.getTime()}:`)).toHaveLength(2);
  });
});

describe('feedback ask, 1 h after the end', () => {
  it('fires once per ended session, across runs and instances', async () => {
    const s = await makeSession(base, { status: 'COMPLETED' });
    const at = base + 60 * MIN + FEEDBACK_ASK_DELAY_MS + MIN;
    const a = createReminderRunner();
    const b = createReminderRunner();
    await Promise.all([tickAt(a, at), tickAt(b, at)]);
    await a.check(new Date(at + 1000));
    expect(await rowsFor(ids.student, sessionDedupeKey.feedback(s.id))).toHaveLength(1);
    expect(fcmSent.filter((m) => m.data.kind === 'session_feedback')).toHaveLength(1);
  });

  it('not before the hour, and not for missed or already rated sessions', async () => {
    const early = await makeSession(base, { status: 'COMPLETED' });
    const runner = createReminderRunner();
    await tickAt(runner, base + 60 * MIN + 30 * MIN); // only 30 min after the end
    expect(await rowsFor(ids.student, sessionDedupeKey.feedback(early.id))).toHaveLength(0);

    base += 24 * 60 * MIN;
    const missed = await makeSession(base, { status: 'NO_SHOW' });
    const rated = await makeSession(base + 2 * 60 * MIN, { status: 'COMPLETED' });
    await prisma.studentFeedback.create({ data: { sessionId: rated.id, counselorId: counselorProfileId, studentId: ids.student, rating: 5 } });
    const r2 = createReminderRunner();
    await tickAt(r2, base + 60 * MIN + FEEDBACK_ASK_DELAY_MS + MIN);
    await tickAt(createReminderRunner(), base + 3 * 60 * MIN + FEEDBACK_ASK_DELAY_MS + MIN);
    expect(await rowsFor(ids.student, sessionDedupeKey.feedback(missed.id))).toHaveLength(0);
    expect(await rowsFor(ids.student, sessionDedupeKey.feedback(rated.id))).toHaveLength(0);
  });
});

describe('booked, cancelled and moved', () => {
  const waitRows = (prefix: string, n = 1) =>
    vi.waitFor(async () => expect(await rowsFor(ids.student, prefix)).toHaveLength(n), { timeout: 3000, interval: 25 });

  it('booking pushes "booked" once', async () => {
    const start = base + 3 * 24 * 60 * MIN;
    const res = await request(app)
      .post('/api/v1/students/sessions/book')
      .set('Authorization', `Bearer ${tok.student}`)
      .send({ counselorId: counselorProfileId, startTime: new Date(start).toISOString(), endTime: new Date(start + 60 * MIN).toISOString() });
    expect(res.status).toBe(201);
    await waitRows(sessionDedupeKey.booked(res.body.data.id));
    // The Notification row is written before the FCM send, so wait for the send too.
    await vi.waitFor(() => expect(fcmSent.filter((m) => m.data.kind === 'session_booked')).toHaveLength(1), { timeout: 3000, interval: 25 });
  });

  it('booking still succeeds when the push throws', async () => {
    pushControl.throwIt = true;
    const start = base + 4 * 24 * 60 * MIN;
    const res = await request(app)
      .post('/api/v1/students/sessions/book')
      .set('Authorization', `Bearer ${tok.student}`)
      .send({ counselorId: counselorProfileId, startTime: new Date(start).toISOString(), endTime: new Date(start + 60 * MIN).toISOString() });
    expect(res.status).toBe(201);
    await vi.waitFor(() => expect(pushControl.calls.some((c) => c.kind === 'session_booked')).toBe(true));
  });

  it('counselor cancel pushes once, and the email still goes out when the push throws', async () => {
    const s = await makeSession(base);
    pushControl.throwIt = true;
    const res = await request(app)
      .patch(`/api/v1/counselors/me/sessions/${s.id}/status`)
      .set('Authorization', `Bearer ${tok.counselor}`)
      .send({ status: 'CANCELLED_BY_COUNSELOR' });
    expect(res.status).toBe(200);
    expect(studentEmailsQueued()).toHaveLength(1);
    await vi.waitFor(() => expect(pushControl.calls.filter((c) => c.dedupeKey === sessionDedupeKey.cancelled(s.id))).toHaveLength(1));

    pushControl.throwIt = false;
    const s2 = await makeSession(base + 24 * 60 * MIN);
    await request(app).patch(`/api/v1/counselors/me/sessions/${s2.id}/status`).set('Authorization', `Bearer ${tok.counselor}`).send({ status: 'CANCELLED_BY_COUNSELOR' });
    await waitRows(sessionDedupeKey.cancelled(s2.id));
    await settlePushes(); // the row is written before the FCM send
    expect(fcmSent.filter((m) => m.data.kind === 'session_changed')).toHaveLength(1);
  });

  it('admin cancel pushes once; cancelling again does not push again', async () => {
    const s = await makeSession(base);
    const cancel = () => request(app).put(`/api/v1/admin/sessions/${s.id}/cancel`).set('Authorization', `Bearer ${tok.admin}`).send({});
    expect((await cancel()).status).toBe(200);
    await waitRows(sessionDedupeKey.cancelled(s.id));
    expect((await cancel()).status).toBe(200);
    // Wait for any push the second cancel started to finish (no fixed sleep).
    await settlePushes();
    expect(await rowsFor(ids.student, sessionDedupeKey.cancelled(s.id))).toHaveLength(1);
    expect(fcmSent.filter((m) => m.data.kind === 'session_changed')).toHaveLength(1);
  });

  it('admin reschedule pushes "changed" once per move', async () => {
    const s = await makeSession(base);
    const newStart = new Date(base + 26 * 60 * MIN);
    const move = () =>
      request(app).put(`/api/v1/admin/sessions/${s.id}/reschedule`).set('Authorization', `Bearer ${tok.admin}`).send({ startTime: newStart.toISOString(), endTime: new Date(newStart.getTime() + 60 * MIN).toISOString() });
    const res = await move();
    expect(res.status).toBe(200);
    await waitRows(`session_changed:${s.id}:moved:${newStart.getTime()}:${counselorProfileId}:`);
    expect(studentEmailsQueued().length).toBeGreaterThanOrEqual(1);
  });

  it('moving A -> B -> A pushes each move (no false duplicate)', async () => {
    const s = await makeSession(base);
    const a = new Date(base + 30 * 60 * MIN);
    const b = new Date(base + 34 * 60 * MIN);
    const move = (to: Date) =>
      request(app).put(`/api/v1/admin/sessions/${s.id}/reschedule`).set('Authorization', `Bearer ${tok.admin}`).send({ startTime: to.toISOString(), endTime: new Date(to.getTime() + 60 * MIN).toISOString() });
    for (const to of [a, b, a]) {
      expect((await move(to)).status).toBe(200);
      await new Promise((r) => setTimeout(r, 30));
    }
    await waitRows(`session_changed:${s.id}:moved:`, 3);
  });

  it('counselor account deletion pushes each affected student, one at a time', async () => {
    const cu = await prisma.user.create({ data: { email: `${sfx}-c2@example.test`, firstName: 'QA', lastName: 'c2', role: 'COUNSELOR' } });
    ids.c2 = cu.id;
    const cp = await prisma.counselorProfile.create({ data: { userId: cu.id, credentials: 'x', specializations: [], status: 'ACTIVE' } });
    const s = await prisma.counselorSession.create({ data: { counselorId: cp.id, studentId: ids.student, startTime: new Date(base), endTime: new Date(base + 60 * MIN), status: 'CONFIRMED', meetingLink: `https://meet.jit.si/wellmindly-counseling-${sfx}-del` } });
    await anonymiseCounselor({ id: cu.id, email: cu.email }, cp.id);
    await waitRows(sessionDedupeKey.cancelled(s.id));
    await prisma.counselorSession.deleteMany({ where: { counselorId: cp.id } });
    await prisma.counselorProfile.delete({ where: { id: cp.id } });
  });
});

describe('recipients and configuration', () => {
  it('pushes students only', async () => {
    await pushSessionToStudent(ids.counselor, 'session_booked', `${sfx}-c`);
    await pushSessionToStudent(ids.admin, 'session_booked', `${sfx}-a`);
    expect(pushControl.calls).toHaveLength(0);
    expect(await prisma.notification.count({ where: { userId: { in: [ids.counselor, ids.admin] } } })).toBe(0);
  });

  it('with FCM unset nothing is sent; only the in-app row is written', async () => {
    setFcmClientForTests(null);
    const s = await makeSession(base);
    const runner = createReminderRunner();
    await tickAt(runner, base - 10 * MIN + MIN);
    const rows = await rowsFor(ids.student, `session_10m:${s.id}:${s.startTime.getTime()}:`);
    expect(rows).toHaveLength(1);
    expect(rows[0].pushStatus).toBe('NOT_CONFIGURED');
    expect(fcmSent).toHaveLength(0);
  });
});
