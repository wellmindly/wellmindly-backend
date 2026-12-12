import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

// Real database. FCM is a fake client; emails from the reminder runner are mocked.
vi.mock('../utils/emailQueue', () => ({ queueEmail: vi.fn() }));

import prisma from '../lib/prisma';
import { setFcmClientForTests, type FcmClient, type FcmMessage } from '../services/fcm';
import { runQuizNudges, quizNudgeDedupeKey, QUIZ_NUDGE_DELAY_MS, QUIZ_NUDGE_CATCH_UP_MS } from '../services/quizNudges';
import { createReminderRunner } from '../utils/reminderService';
import { randomUUID } from 'crypto';
import { PUSH_TEMPLATES } from '../services/pushSender';

const tag = `qn${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const DAY = 24 * 60 * 60 * 1000;
const userIds: string[] = [];
const quizIds: string[] = [];
let wellbeingQuizId = '';
let roomId = '';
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
/** The shape POST /api/quizzes/submit stores: per-dimension percents in answers.scores. */
const stored = (label: string, scores: Record<string, number>) =>
  JSON.stringify({ classification: label, aiFeedback: null, answers: { scores, summary: label } });
const mkResult = (userId: string, at: number, extra: Record<string, unknown> = {}) =>
  prisma.quizResult.create({
    data: {
      userId,
      quizId: wellbeingQuizId,
      overallScore: 6,
      classification: stored('Some rough patches', { Interest: 33, Mood: 33, Sleep: 67, Energy: 33, Appetite: 33 }),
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
  roomId = (await prisma.talkRoom.create({ data: { name: `QA room ${tag}` } })).id;
});
afterAll(async () => {
  setFcmClientForTests(undefined);
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { details: { path: ['qa'], equals: tag } }] } });
  await prisma.talkRoom.deleteMany({ where: { id: roomId } });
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
    // Claimed: the next pass does not even select it.
    expect(statusOf(await runQuizNudges(new Date(dueAt(base).getTime() + 5 * 60_000)), r.id)).toBeUndefined();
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

  it('not for a result in the demanding band (score 9): the app shows it support-first', async () => {
    const u = await mkStudent();
    const r = await mkResult(u.id, base, { overallScore: 9, classification: stored('A demanding stretch', { Interest: 67, Mood: 67, Sleep: 67, Energy: 67, Appetite: 33 }) });
    expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('EXCLUDED_SUPPORT');
    expect(await rows(u.id)).toHaveLength(0);
  });

  it('not when the Mood support floor applies (Mood at step 3, every other item 0, total 3)', async () => {
    const u = await mkStudent();
    const r = await mkResult(u.id, base, { overallScore: 3, classification: stored('Some rough patches', { Interest: 0, Mood: 100, Sleep: 0, Energy: 0, Appetite: 0 }) });
    expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('EXCLUDED_SUPPORT');
    // Control: the same total without the frequent Mood answer is reminded.
    const v = await mkStudent();
    const ok = await mkResult(v.id, base, { overallScore: 3, classification: stored('A steady couple of weeks', { Interest: 33, Mood: 0, Sleep: 33, Energy: 33, Appetite: 0 }) });
    expect(statusOf(await runQuizNudges(dueAt(base)), ok.id)).toBe('SENT');
  });

  it('not when the stored result holds crisis text', async () => {
    const u = await mkStudent();
    const r = await mkResult(u.id, base, {
      classification: JSON.stringify({ classification: 'Some rough patches', aiFeedback: null, answers: { note: 'I want to end my life' } }),
    });
    expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('EXCLUDED_SUPPORT');
    expect(await rows(u.id)).toHaveLength(0);
  });

  describe('a TalkMindly crisis path in the last 14 days', () => {
    const audit = (data: Record<string, unknown>, at: number) =>
      prisma.auditLog.create({ data: { action: 'X', ...data, details: { qa: tag }, createdAt: new Date(at) } as any });
    const note = (userId: string, at: number, extra: Record<string, unknown> = {}) =>
      prisma.talkNote.create({ data: { roomId, userId, nickname: 'QA', avatar: 'fox', content: 'Long week.', createdAt: new Date(at), ...extra } });

    it('an unsaved crisis post or crisis profile bio (keyed to the student)', async () => {
      for (const action of ['TALK_CRISIS_UNSAVED', 'TALK_CRISIS_PROFILE_BIO']) {
        const u = await mkStudent();
        const r = await mkResult(u.id, base);
        await audit({ actorId: u.id, action, targetEntity: 'User', targetId: u.id }, base + 5 * DAY);
        expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('EXCLUDED_CRISIS');
      }
    });

    it("an auto-flag or crisis escalation of one of the student's posts", async () => {
      for (const action of ['TALK_CRISIS_AUTO_FLAGGED', 'TALK_ESCALATE_CRISIS']) {
        const u = await mkStudent();
        const r = await mkResult(u.id, base);
        const n1 = await note(u.id, base - 30 * DAY); // an old post, escalated recently
        await audit({ action, targetEntity: 'TalkNote', targetId: n1.id }, base + 3 * DAY);
        expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('EXCLUDED_CRISIS');
      }
    });

    it('a recent post the moderation code counts as crisis-flagged', async () => {
      const u = await mkStudent();
      const r = await mkResult(u.id, base);
      await note(u.id, base + 2 * DAY, { status: 'FLAGGED', moderationReason: 'Safety alert: Crisis content detected.' });
      expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('EXCLUDED_CRISIS');
    });

    it('older than 14 days does not block; an ordinary post does not block', async () => {
      const u = await mkStudent();
      const r = await mkResult(u.id, base);
      const at = dueAt(base).getTime();
      await audit({ actorId: u.id, action: 'TALK_CRISIS_UNSAVED', targetEntity: 'User', targetId: u.id }, at - 15 * DAY);
      await note(u.id, at - 15 * DAY, { status: 'FLAGGED', moderationReason: 'Safety alert: Crisis content detected.' });
      await note(u.id, base + DAY);
      expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('SENT');
    });

    it('if the lookup fails, it is skipped (recall wins)', async () => {
      const u = await mkStudent();
      const r = await mkResult(u.id, base);
      const spy = vi.spyOn(prisma.auditLog, 'findFirst').mockRejectedValueOnce(new Error('db down'));
      try {
        expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('EXCLUDED_CRISIS');
      } finally {
        spy.mockRestore();
      }
      expect(await rows(u.id)).toHaveLength(0);
    });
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

describe('no stall on a large window', () => {
  const bulkResults = async (userId: string, count: number, extra: Record<string, unknown> = {}) => {
    const ids: string[] = Array.from({ length: count }, () => randomUUID());
    await prisma.quizResult.createMany({
      data: ids.map((id, i) => ({
        id,
        userId,
        quizId: wellbeingQuizId,
        overallScore: 6,
        classification: stored('Some rough patches', { Interest: 33, Mood: 33, Sleep: 67, Energy: 33, Appetite: 33 }),
        completedAt: new Date(base + i * 1000),
        ...extra,
      })),
    });
    return ids;
  };

  it('more than 200 already-claimed results in the window: a newer due result is still sent', async () => {
    const bulk = await mkStudent();
    const ids = await bulkResults(bulk.id, 205);
    await prisma.notification.createMany({
      data: ids.map((id) => ({ userId: bulk.id, type: 'quiz_nudge', title: 't', message: 'm', dedupeKey: `quiz_nudge:${id}`, pushStatus: 'SENT' })),
    });
    const u = await mkStudent();
    const r = await mkResult(u.id, base + 10 * 60_000);
    const out = await runQuizNudges(dueAt(base + 10 * 60_000));
    expect(statusOf(out, r.id)).toBe('SENT');
    expect(out.filter((o) => ids.includes(o.resultId))).toHaveLength(0); // claimed ones are not even read
  });

  it('more than 200 excluded (unclaimed) results ahead of it: the cursor pages past them', async () => {
    const bulk = await mkStudent();
    const ids = await bulkResults(bulk.id, 205, { overallScore: 14 }); // heavy band: excluded, never claimed
    const u = await mkStudent();
    const r = await mkResult(u.id, base + 10 * 60_000);
    const out = await runQuizNudges(dueAt(base + 10 * 60_000));
    expect(statusOf(out, r.id)).toBe('SENT');
    expect(out.filter((o) => ids.includes(o.resultId)).length).toBe(205);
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

  it('a deferred candidate does not run the support or crisis checks', async () => {
    const u = await mkStudent({ pref: { quietHoursStart: '11:00', quietHoursEnd: '13:00' } });
    const r = await mkResult(u.id, base);
    const audit = vi.spyOn(prisma.auditLog, 'findFirst');
    const notes = vi.spyOn(prisma.talkNote, 'findMany');
    try {
      expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('DEFERRED_QUIET_HOURS');
      expect(audit).not.toHaveBeenCalled();
      expect(notes).not.toHaveBeenCalled();
    } finally {
      audit.mockRestore();
      notes.mockRestore();
    }
  });

  it('a crisis exclusion still wins on the tick that would otherwise send', async () => {
    const u = await mkStudent({ pref: { quietHoursStart: '11:00', quietHoursEnd: '13:00' } });
    const r = await mkResult(u.id, base);
    await prisma.auditLog.create({
      data: { actorId: u.id, action: 'TALK_CRISIS_UNSAVED', targetEntity: 'User', targetId: u.id, details: { qa: tag }, createdAt: new Date(base + 5 * DAY) } as any,
    });
    expect(statusOf(await runQuizNudges(dueAt(base)), r.id)).toBe('DEFERRED_QUIET_HOURS'); // 12:01, quiet
    expect(statusOf(await runQuizNudges(new Date(base + QUIZ_NUDGE_DELAY_MS + 61 * 60_000)), r.id)).toBe('EXCLUDED_CRISIS'); // 13:01
    expect(await rows(u.id)).toHaveLength(0);
    expect(fcmSent).toHaveLength(0);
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
