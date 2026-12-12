import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

// Real database. FCM is a fake client; emails from the reminder runner are mocked.
vi.mock('../utils/emailQueue', () => ({ queueEmail: vi.fn() }));

import prisma from '../lib/prisma';
import { setFcmClientForTests, type FcmClient, type FcmMessage } from '../services/fcm';
import { runQuizNudges, quizNudgeDedupeKey, QUIZ_NUDGE_DELAY_MS, QUIZ_NUDGE_CATCH_UP_MS } from '../services/quizNudges';
import { createReminderRunner } from '../utils/reminderService';
import { PUSH_TEMPLATES } from '../services/pushSender';

const tag = `qn${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const DAY = 24 * 60 * 60 * 1000;
const userIds: string[] = [];
const quizIds: string[] = [];
let wellbeingQuizId = '';
let otherQuizId = '';
let n = 0;
// A fresh far-future week per test, at 12:00 UTC (outside the default 22:00-08:00 quiet hours).
let base = Date.UTC(2033, 0, 3, 12, 0, 0);
let fcmSent: FcmMessage[] = [];
const fake: FcmClient = { projectId: 'test', send: async (m) => { fcmSent.push(m); return { ok: true, prune: false }; } };

async function mkStudent(opts: { optIn?: boolean | null; role?: 'STUDENT' | 'ADMIN'; pref?: Record<string, unknown> } = {}) {
  const k = ++n;
  const u = await prisma.user.create({ data: { email: `${tag}-${k}@example.test`, firstName: 'QA', lastName: `s${k}`, role: opts.role ?? 'STUDENT', timezone: 'UTC' } });
  userIds.push(u.id);
  await prisma.deviceToken.create({ data: { userId: u.id, token: `${tag}:${k}:APA91b-${'w'.repeat(40)}`, platform: 'android' } });
  const optIn = opts.optIn === undefined ? true : opts.optIn;
  if (optIn !== null) await prisma.notificationPreference.create({ data: { userId: u.id, quizNudges: optIn, ...(opts.pref ?? {}) } });
  return u;
}
const mkResult = (userId: string, at: number, extra: Record<string, unknown> = {}) =>
  prisma.quizResult.create({
    data: {
      userId,
      quizId: wellbeingQuizId,
      overallScore: 6,
      classification: JSON.stringify({ classification: 'Some rough patches', aiFeedback: null, answers: [1, 1, 2, 1, 1] }),
      completedAt: new Date(at),
      ...extra,
    },
  });
const dueAt = (completedAt: number) => new Date(completedAt + QUIZ_NUDGE_DELAY_MS + 60_000);
const rows = (userId: string) => prisma.notification.findMany({ where: { userId, type: 'quiz_nudge' } });
const statusOf = (out: { resultId: string; status: string }[], id: string) => out.find((o) => o.resultId === id)?.status;

beforeAll(async () => {
  const mkQuiz = async (title: string, category: string, maxScore: number) => {
    const q = await prisma.quiz.create({ data: { title, category, maxScore, totalQuestions: 5 } });
    quizIds.push(q.id);
    return q.id;
  };
  wellbeingQuizId = await mkQuiz('Wellbeing check-in', 'Self-check', 15);
  otherQuizId = await mkQuiz('Signature strengths', 'Strengths', 100);
});
afterAll(async () => {
  setFcmClientForTests(undefined);
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.quiz.deleteMany({ where: { id: { in: quizIds } } });
});
beforeEach(() => {
  fcmSent = [];
  setFcmClientForTests(fake);
  base += 7 * DAY;
});
afterEach(() => setFcmClientForTests(undefined));

describe('copy', () => {
  it('neutral lock-screen text that opens the check-in', () => {
    const t = PUSH_TEMPLATES.quiz_nudge;
    expect(t).toMatchObject({ group: 'quizNudges', priority: false, route: '/dashboard?tab=phq9', title: 'A quick check-in is ready', body: 'Two weeks on: see how things compare.' });
    expect(`${t.title} ${t.body}`).not.toMatch(/score|mood|stress|mental|crisis|counsel|therap|wellness|journey/i);
  });
});

describe('eligibility', () => {
  it('sends once, 14 days after a Wellbeing check-in, to an opted-in student', async () => {
    const u = await mkStudent();
    const r = await mkResult(u.id, base);
    expect(statusOf(await runQuizNudges(new Date(base + QUIZ_NUDGE_DELAY_MS - 60 * 60 * 1000)), r.id)).toBeUndefined(); // day 13.96
    expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('SENT');
    const [row] = await rows(u.id);
    expect(row).toMatchObject({ dedupeKey: quizNudgeDedupeKey(r.id), pushStatus: 'SENT', title: 'A quick check-in is ready' });
    expect(fcmSent).toHaveLength(1);
    expect(fcmSent[0]).toMatchObject({ channelId: 'quizNudges', data: { kind: 'quiz_nudge', route: '/dashboard?tab=phq9' } });
    expect(statusOf(await runQuizNudges(new Date(dueAt(base).getTime() + 5 * 60_000)), r.id)).toBe('ALREADY_DONE');
    expect(fcmSent).toHaveLength(1);
  });

  it('only for the Wellbeing check-in (also under its older title), not other quizzes', async () => {
    const legacy = await prisma.quiz.create({ data: { title: 'PHQ-9 Screening', category: 'Clinical', maxScore: 15, totalQuestions: 5 } });
    quizIds.push(legacy.id);
    const u = await mkStudent();
    const old = await mkResult(u.id, base, { quizId: legacy.id });
    const v = await mkStudent();
    const other = await mkResult(v.id, base, { quizId: otherQuizId, overallScore: 40 });
    const out = await runQuizNudges(dueAt(base));
    expect(statusOf(out, old.id)).toBe('SENT');
    expect(statusOf(out, other.id)).toBeUndefined();
    expect(await rows(v.id)).toHaveLength(0);
  });

  it('runs on the reminder scheduler', async () => {
    const u = await mkStudent();
    await mkResult(u.id, base);
    const runner = createReminderRunner();
    await runner.check(dueAt(base));
    expect(await rows(u.id)).toHaveLength(1);
  });
});

describe('exclusions', () => {
  it('not when the student took the check-in again since', async () => {
    const u = await mkStudent();
    const first = await mkResult(u.id, base);
    await mkResult(u.id, base + 3 * DAY);
    expect(statusOf(await runQuizNudges(dueAt(base)), first.id)).toBe('RETAKEN');
    expect(await rows(u.id)).toHaveLength(0);
  });

  it('not for a result in the heaviest band', async () => {
    const u = await mkStudent();
    const r = await mkResult(u.id, base, { overallScore: 14 });
    expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('EXCLUDED_SUPPORT');
    expect(await rows(u.id)).toHaveLength(0);
  });

  it('not when the stored result holds crisis text', async () => {
    const u = await mkStudent();
    const r = await mkResult(u.id, base, {
      classification: JSON.stringify({ classification: 'Some rough patches', aiFeedback: null, answers: { note: 'I want to end my life' } }),
    });
    expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('EXCLUDED_SUPPORT');
    expect(await rows(u.id)).toHaveLength(0);
  });

  it('not for a deleted account or a non-student', async () => {
    const gone = await mkStudent();
    const r1 = await mkResult(gone.id, base);
    await prisma.user.update({ where: { id: gone.id }, data: { deletedAt: new Date(base) } });
    const admin = await mkStudent({ role: 'ADMIN' });
    const r2 = await mkResult(admin.id, base);
    const out = await runQuizNudges(dueAt(base));
    expect(statusOf(out, r1.id)).toBeUndefined();
    expect(statusOf(out, r2.id)).toBeUndefined();
    expect(await prisma.notification.count({ where: { userId: { in: [gone.id, admin.id] } } })).toBe(0);
  });

  it('not once the catch-up window has passed', async () => {
    const u = await mkStudent();
    const r = await mkResult(u.id, base);
    expect(statusOf(await runQuizNudges(new Date(base + QUIZ_NUDGE_DELAY_MS + QUIZ_NUDGE_CATCH_UP_MS + 60_000)), r.id)).toBeUndefined();
  });
});

describe('preference', () => {
  it('off by default: no preference row means nothing is sent or recorded', async () => {
    const u = await mkStudent({ optIn: null });
    const r = await mkResult(u.id, base);
    expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBeUndefined();
    expect(await rows(u.id)).toHaveLength(0);
  });

  it('switched off: nothing is sent or recorded', async () => {
    const u = await mkStudent({ optIn: false });
    const r = await mkResult(u.id, base);
    expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBeUndefined();
    expect(await rows(u.id)).toHaveLength(0);
  });
});

describe('claim race', () => {
  it('concurrent passes and two scheduler instances send it once', async () => {
    const u = await mkStudent();
    const r = await mkResult(u.id, base);
    const at = dueAt(base);
    const a = createReminderRunner();
    const b = createReminderRunner();
    const outs = await Promise.all([runQuizNudges(at), runQuizNudges(at), runQuizNudges(at), a.check(at), b.check(at)]);
    const statuses = outs.slice(0, 3).map((o) => statusOf(o as { resultId: string; status: string }[], r.id));
    expect(statuses.filter((s) => s === 'SENT').length).toBeLessThanOrEqual(1);
    expect(await rows(u.id)).toHaveLength(1);
    expect(fcmSent).toHaveLength(1);
  });
});

describe('deferral', () => {
  it('quiet hours defer it (nothing claimed); it goes out once they end', async () => {
    const u = await mkStudent({ pref: { quietHoursStart: '11:00', quietHoursEnd: '13:00' } });
    const r = await mkResult(u.id, base);
    expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('DEFERRED_QUIET_HOURS'); // 12:01 UTC
    expect(await rows(u.id)).toHaveLength(0);
    expect(statusOf(await runQuizNudges(new Date(base + QUIZ_NUDGE_DELAY_MS + 61 * 60_000)), r.id)).toBe('SENT'); // 13:01
  });

  it("in the student's own timezone", async () => {
    const u = await mkStudent({ pref: { timezone: 'Asia/Kolkata' } }); // 12:01 UTC is 17:31 IST: allowed
    const r = await mkResult(u.id, base);
    expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('SENT');
    const v = await mkStudent({ pref: { timezone: 'Pacific/Auckland' } }); // 12:01 UTC is 01:01 NZDT: quiet
    const r2 = await mkResult(v.id, base);
    expect(statusOf(await runQuizNudges(dueAt(base)), r2.id)).toBe('DEFERRED_QUIET_HOURS');
  });

  it('a used-up daily cap defers it to the next day', async () => {
    const u = await mkStudent();
    const r = await mkResult(u.id, base);
    const at = dueAt(base);
    for (const i of [1, 2]) {
      await prisma.notification.create({ data: { userId: u.id, type: 'session_1h', title: 't', message: 'm', dedupeKey: `${tag}-cap-${i}`, pushStatus: 'SENT', pushedAt: new Date(at.getTime() - i * 60 * 60 * 1000) } });
    }
    expect(statusOf(await runQuizNudges(at), r.id)).toBe('DEFERRED_DAILY_CAP');
    expect(await rows(u.id)).toHaveLength(0);
    expect(statusOf(await runQuizNudges(new Date(at.getTime() + DAY)), r.id)).toBe('SENT');
  });
});
