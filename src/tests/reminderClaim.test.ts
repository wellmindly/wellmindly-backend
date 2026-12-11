import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';

// Real database (columns from migration 20261211200000_session_reminder_sent_at).
// Emails are queued, not sent.
const queued = vi.hoisted(() => vi.fn());
vi.mock('../utils/emailQueue', () => ({ queueEmail: queued }));

import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';
import { claimReminder, createReminderRunner } from '../utils/reminderService';

const MIN = 60_000;
const sfx = `rem-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const studentEmail = `s-${sfx}@example.test`;
const counselorEmail = `c-${sfx}@example.test`;
// Far in the future and on an odd second, so no other test's session shares the windows.
let base = Date.UTC(2031, 2, 3, 9, 0, 7);
const userIds: string[] = [];
let counselorId = '';
let studentId = '';

async function makeSession(startMs: number, over: Record<string, unknown> = {}) {
  return prisma.counselorSession.create({
    data: {
      counselorId,
      studentId,
      startTime: new Date(startMs),
      endTime: new Date(startMs + 60 * MIN),
      meetingLink: `https://meet.jit.si/wellmindly-counseling-${sfx}-${startMs}`,
      status: 'CONFIRMED',
      ...over,
    },
  });
}

/** Emails queued for this file's two addresses whose subject mentions the window. */
const ours = (text: string) =>
  queued.mock.calls.filter((c) => [studentEmail, counselorEmail].includes(c[0].to) && String(c[0].subject).includes(`in ${text}`));

beforeAll(async () => {
  const cu = await prisma.user.create({ data: { email: counselorEmail, firstName: 'Rem', lastName: 'Counselor', role: 'COUNSELOR' } });
  const st = await prisma.user.create({ data: { email: studentEmail, firstName: 'Rem', lastName: 'Student' } });
  userIds.push(cu.id, st.id);
  studentId = st.id;
  const cp = await prisma.counselorProfile.create({ data: { userId: cu.id, credentials: 'x', specializations: [], status: 'ACTIVE' } });
  counselorId = cp.id;
});

afterAll(async () => {
  await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.counselorSession.deleteMany({ where: { counselorId } });
  await prisma.counselorProfile.deleteMany({ where: { id: counselorId } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});

beforeEach(() => {
  queued.mockClear();
  base += 7 * 24 * 60 * MIN; // a fresh week per test
});

describe('claimReminder (UPDATE ... WHERE reminder<kind>SentAt IS NULL RETURNING)', () => {
  it('concurrent claims: exactly one wins', async () => {
    const s = await makeSession(base);
    const results = await Promise.all(Array.from({ length: 10 }, () => claimReminder(s.id, '1h')));
    expect(results.filter(Boolean)).toHaveLength(1);
    const row = await prisma.counselorSession.findUnique({ where: { id: s.id } });
    expect(row?.reminder1hSentAt).toBeInstanceOf(Date);
    expect(row?.reminder24hSentAt).toBeNull();
    expect(row?.reminder10mSentAt).toBeNull();
  });

  it('each kind is claimed separately, and only once', async () => {
    const s = await makeSession(base);
    expect(await claimReminder(s.id, '24h')).toBe(true);
    expect(await claimReminder(s.id, '1h')).toBe(true);
    expect(await claimReminder(s.id, '10m')).toBe(true);
    expect(await claimReminder(s.id, '24h')).toBe(false);
    expect(await claimReminder(s.id, '1h')).toBe(false);
    expect(await claimReminder(s.id, '10m')).toBe(false);
  });

  it('does not claim a cancelled, deleted or unknown session, and does not touch updatedAt or version', async () => {
    const cancelled = await makeSession(base, { status: 'CANCELLED_BY_STUDENT' });
    const deleted = await makeSession(base + 2 * 60 * MIN, { deletedAt: new Date() });
    expect(await claimReminder(cancelled.id, '1h')).toBe(false);
    expect(await claimReminder(deleted.id, '1h')).toBe(false);
    expect(await claimReminder('00000000-0000-0000-0000-000000000000', '1h')).toBe(false);

    const s = await makeSession(base + 4 * 60 * MIN);
    await claimReminder(s.id, '1h');
    const after = await prisma.counselorSession.findUnique({ where: { id: s.id } });
    expect(after?.updatedAt.getTime()).toBe(s.updatedAt.getTime());
    expect(after?.version).toBe(s.version);
  });
});

describe('scheduler across instances and restarts', () => {
  it('two instances ticking at the same moment send the reminder once', async () => {
    const s = await makeSession(base);
    const tick = new Date(base - 58 * MIN); // first tick of a fresh runner covers starts in [tick + 55m, tick + 60m)
    const a = createReminderRunner();
    const b = createReminderRunner();
    await Promise.all([a.check(tick), b.check(tick)]);
    expect(ours('1 hour')).toHaveLength(2); // one student, one counselor email
    const row = await prisma.counselorSession.findUnique({ where: { id: s.id } });
    expect(row?.reminder1hSentAt?.getTime()).toBe(tick.getTime());
  });

  it('a restarted process (fresh runner) does not resend', async () => {
    await makeSession(base);
    const tick = new Date(base - 58 * MIN);
    await createReminderRunner().check(tick);
    expect(ours('1 hour')).toHaveLength(2);
    await createReminderRunner().check(tick); // "after the restart", same window again
    await createReminderRunner().check(new Date(tick.getTime() + 60_000));
    expect(ours('1 hour')).toHaveLength(2);
  });

  it('many instances in parallel: each of the three reminders goes out once', async () => {
    await makeSession(base);
    const runners = Array.from({ length: 4 }, () => createReminderRunner());
    for (const [offsetMin, text] of [[24 * 60, '24 hours'], [60, '1 hour'], [10, '10 minutes']] as const) {
      const tick = new Date(base - (offsetMin - 2) * MIN);
      await Promise.all(runners.map((r) => r.check(tick)));
      expect(ours(text)).toHaveLength(2);
    }
  });
});

describe('admin reschedule', () => {
  it('clears the sent flags when the time changes, so the new time is reminded', async () => {
    const s = await makeSession(base);
    await claimReminder(s.id, '24h');
    await claimReminder(s.id, '1h');
    const token = signToken({ sub: 'qa-admin', email: 'qa+admin@example.test', role: 'ADMIN', universityId: null });
    const newStart = base + 3 * 24 * 60 * MIN;
    const res = await request(app)
      .put(`/api/v1/admin/sessions/${s.id}/reschedule`)
      .set('Authorization', `Bearer ${token}`)
      .send({ startTime: new Date(newStart).toISOString(), endTime: new Date(newStart + 60 * MIN).toISOString() });
    expect(res.status).toBe(200);
    const row = await prisma.counselorSession.findUnique({ where: { id: s.id } });
    expect(row?.reminder24hSentAt).toBeNull();
    expect(row?.reminder1hSentAt).toBeNull();
    expect(await claimReminder(s.id, '1h')).toBe(true);
  });
});
