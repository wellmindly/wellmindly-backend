import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';

// Real database. Content safety: crisis text goes through the real (deterministic) detector,
// everything else gets the outcome the test sets. FCM is a fake client; mail is mocked.
const safety = vi.hoisted(() => ({ outcome: 'safe' as 'safe' | 'unavailable' | 'unsafe' }));
vi.mock('../utils/ai', async (orig) => {
  const real = await orig<typeof import('../utils/ai')>();
  const { detectCrisis } = await import('../lib/crisisDetection');
  return {
    ...real,
    evaluateContentSafety: vi.fn(async (text: string) => {
      if (detectCrisis(text).isCrisis) return real.evaluateContentSafety(text);
      if (safety.outcome === 'unavailable') return { isSafe: true, isCrisis: false, inputTokens: 0, outputTokens: 0, aiUnavailable: true };
      if (safety.outcome === 'unsafe') return { isSafe: false, isCrisis: false, reason: 'Not allowed', inputTokens: 0, outputTokens: 0 };
      return { isSafe: true, isCrisis: false, inputTokens: 0, outputTokens: 0 };
    }),
  };
});
vi.mock('../utils/mailer', async (orig) => ({
  ...(await orig<typeof import('../utils/mailer')>()),
  sendEmail: vi.fn().mockResolvedValue(true),
}));
const pushControl = vi.hoisted(() => ({ throwIt: false }));
vi.mock('../services/pushSender', async (orig) => {
  const real = await orig<typeof import('../services/pushSender')>();
  return {
    ...real,
    sendPush: vi.fn(async (input: Parameters<typeof real.sendPush>[0]) => {
      if (pushControl.throwIt) throw new Error('push exploded');
      return real.sendPush(input);
    }),
  };
});

// Every pushTalkReply the routes fire (`void pushTalkReply(...)`) is recorded, so a test can wait for
// all of them to finish instead of sleeping a fixed time.
const inFlight = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock('../services/talkPushes', async (orig) => {
  const real = await orig<typeof import('../services/talkPushes')>();
  return {
    ...real,
    pushTalkReply: (...args: Parameters<typeof real.pushTalkReply>) => {
      const p = real.pushTalkReply(...args);
      inFlight.push(p);
      return p;
    },
  };
});

import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';
import { setFcmClientForTests, type FcmClient, type FcmMessage } from '../services/fcm';
import { pushTalkReply, TALK_REPLY_INTERVAL_MS } from '../services/talkPushes';
import { isCrisisFlagged } from '../services/talkModeration';

const tag = `trp${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const userIds: string[] = [];
let roomId = '';
let adminToken = '';
let n = 0;
let fcmSent: FcmMessage[] = [];
const fake: FcmClient = { projectId: 'test', send: async (m) => { fcmSent.push(m); return { ok: true, prune: false }; } };
const OUTREACH = 'Called the student, shared a helpline, they are safe tonight.';

async function mkUser(role: 'STUDENT' | 'ADMIN' = 'STUDENT') {
  const k = ++n;
  const u = await prisma.user.create({
    data: { email: `${tag}-${k}@example.test`, firstName: 'QA', lastName: `u${k}`, role, talkTermsAccepted: true, talkNickname: `QA${k}${tag}`.slice(0, 24), talkAvatar: 'fox' },
  });
  userIds.push(u.id);
  // Quiet hours set well away from the real clock, so the run does not depend on the time of day.
  const hh = (h: number) => `${String((new Date().getUTCHours() + h) % 24).padStart(2, '0')}:00`;
  await prisma.notificationPreference.create({ data: { userId: u.id, timezone: 'UTC', quietHoursStart: hh(4), quietHoursEnd: hh(6) } });
  await prisma.deviceToken.create({ data: { userId: u.id, token: `${tag}:${k}:APA91b-${'q'.repeat(40)}`, platform: 'android' } });
  return { id: u.id, auth: { Authorization: `Bearer ${signToken({ sub: u.id, email: u.email, role, universityId: null } as any)}` } };
}
const mkNote = (userId: string, extra: Record<string, unknown> = {}) =>
  prisma.talkNote.create({ data: { roomId, userId, nickname: 'QA', avatar: 'fox', content: 'Exams are stressing me out this week.', status: 'APPROVED', ...extra } });
const reply = (auth: Record<string, string>, noteId: string, content = 'Same here, you are not alone.') =>
  request(app).post(`/api/talk/notes/${noteId}/replies`).set(auth).send({ content });
const talkRows = (userId: string) => prisma.notification.findMany({ where: { userId, type: 'talk_reply' } });
/** Waits until every push attempt fired so far has finished (no fixed sleep). */
const settle = async () => {
  while (inFlight.length) await Promise.allSettled(inFlight.splice(0));
};
const waitRows = (userId: string, count: number) =>
  vi.waitFor(async () => expect(await talkRows(userId)).toHaveLength(count), { timeout: 3000, interval: 25 });

beforeAll(async () => {
  const admin = await prisma.user.create({ data: { email: `${tag}-admin@example.test`, firstName: 'QA', lastName: 'Admin', role: 'ADMIN' } });
  userIds.push(admin.id);
  adminToken = signToken({ sub: admin.id, email: admin.email, role: 'ADMIN', universityId: null } as any);
  roomId = (await prisma.talkRoom.create({ data: { name: `QA room ${tag}` } })).id;
});
afterAll(async () => {
  setFcmClientForTests(undefined);
  const notes = await prisma.talkNote.findMany({ where: { roomId }, select: { id: true, replies: { select: { id: true } } } });
  const postIds = notes.flatMap((x) => [x.id, ...x.replies.map((r) => r.id)]);
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { targetId: { in: postIds } }] } });
  await prisma.talkRoom.deleteMany({ where: { id: roomId } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});
beforeEach(() => {
  inFlight.length = 0;
  safety.outcome = 'safe';
  pushControl.throwIt = false;
  fcmSent = [];
  setFcmClientForTests(fake);
});
afterEach(() => setFcmClientForTests(undefined));

describe('TalkMindly reply push', () => {
  it("a reply to someone's note pushes the author once, with neutral text", async () => {
    const author = await mkUser();
    const other = await mkUser();
    const note = await mkNote(author.id);
    const res = await reply(other.auth, note.id);
    expect(res.status).toBe(201);
    expect(res.body.reply.status, JSON.stringify(res.body)).toBe('APPROVED');
    await waitRows(author.id, 1);
    const [row] = await talkRows(author.id);
    expect(row.title).toBe('New reply in TalkMindly');
    expect(row.message).not.toContain('Same here');
    await vi.waitFor(() => expect(fcmSent).toHaveLength(1), { timeout: 3000, interval: 25 });
    expect(fcmSent[0]).toMatchObject({ title: 'New reply in TalkMindly', data: { kind: 'talk_reply', route: '/dashboard?tab=talkmindly' } });
    expect(await talkRows(other.id)).toHaveLength(0);
  });

  it('batches: at most one per student per hour, across notes, even concurrently', async () => {
    const author = await mkUser();
    const others = await Promise.all([mkUser(), mkUser(), mkUser()]);
    const n1 = await mkNote(author.id);
    const n2 = await mkNote(author.id);
    const results = await Promise.all([reply(others[0].auth, n1.id), reply(others[1].auth, n2.id), reply(others[2].auth, n1.id)]);
    for (const r of results) expect(r.status, JSON.stringify(r.body)).toBe(201);
    await vi.waitFor(async () => {
      expect(await talkRows(author.id)).toHaveLength(1);
      expect(fcmSent).toHaveLength(1);
    }, { timeout: 3000, interval: 25 });
    // All three attempts have finished: still exactly one row and one send (a second would fail here).
    await settle();
    expect(await talkRows(author.id)).toHaveLength(1);
    expect(fcmSent).toHaveLength(1);

  });

  // The times below are fixed, not taken from the real clock. The dedupe key is the clock hour
  // (talkReplyDedupeKey). If a test measures from a push made in the first minute of an hour,
  // "59 minutes later" falls in that same hour, and the answer is DUPLICATE, not BATCHED. That
  // made this test fail about once in 60 runs. Neither answer sends anything.
  it('batches: 59 minutes after a push nothing is sent, 61 minutes after a new push goes out', async () => {
    const author = await mkUser();
    const other = await mkUser();
    const note = await mkNote(author.id);
    expect((await reply(other.auth, note.id)).status).toBe(201);
    await settle();
    // Start from a clean history so the daily cap (two a day) does not count the push above.
    await prisma.notification.deleteMany({ where: { userId: author.id, type: 'talk_reply' } });
    const replyId = (await prisma.talkReply.findFirstOrThrow({ where: { noteId: note.id } })).id;

    // Half past the hour, two hours ahead: away from the quiet hours mkUser sets (4 to 6 hours ahead).
    const t0 = (Math.floor(Date.now() / TALK_REPLY_INTERVAL_MS) + 2) * TALK_REPLY_INTERVAL_MS + 30 * 60_000;
    expect(await pushTalkReply(replyId, new Date(t0))).toBe('SENT');
    expect(await pushTalkReply(replyId, new Date(t0 + TALK_REPLY_INTERVAL_MS - 60_000))).toBe('BATCHED');
    expect(await pushTalkReply(replyId, new Date(t0 + TALK_REPLY_INTERVAL_MS + 60_000))).toBe('SENT');
    expect(await talkRows(author.id)).toHaveLength(2);
  });

  it('a second attempt in the same clock hour is a DUPLICATE (the case behind the old flake); nothing is sent', async () => {
    const author = await mkUser();
    const other = await mkUser();
    const note = await mkNote(author.id);
    expect((await reply(other.auth, note.id)).status).toBe(201);
    await settle();
    await prisma.notification.deleteMany({ where: { userId: author.id, type: 'talk_reply' } });
    const replyId = (await prisma.talkReply.findFirstOrThrow({ where: { noteId: note.id } })).id;
    fcmSent = [];

    // The first push lands 10 seconds into the hour; 59 minutes later is still the same hour.
    const t0 = (Math.floor(Date.now() / TALK_REPLY_INTERVAL_MS) + 2) * TALK_REPLY_INTERVAL_MS + 10_000;
    expect(await pushTalkReply(replyId, new Date(t0))).toBe('SENT');
    expect(await pushTalkReply(replyId, new Date(t0 + TALK_REPLY_INTERVAL_MS - 60_000))).toBe('DUPLICATE');
    expect(await talkRows(author.id)).toHaveLength(1);
    expect(fcmSent).toHaveLength(1);
  });

  it('no push for replying to your own note', async () => {
    const author = await mkUser();
    const note = await mkNote(author.id);
    expect((await reply(author.auth, note.id)).status).toBe(201);
    await settle();
    expect(await talkRows(author.id)).toHaveLength(0);
  });

  it('no push while the reply is held; one when a moderator approves it, and only once', async () => {
    const author = await mkUser();
    const other = await mkUser();
    const note = await mkNote(author.id);
    safety.outcome = 'unavailable';
    const res = await reply(other.auth, note.id);
    expect(res.body.reply.status).toBe('PENDING');
    await settle();
    expect(await talkRows(author.id)).toHaveLength(0);

    const approve = () => request(app).post(`/api/talk/moderation/reply/${res.body.reply.id}/resolve`).set('Authorization', `Bearer ${adminToken}`).send({ action: 'approve' });
    expect((await approve()).status).toBe(200);
    await waitRows(author.id, 1);
    // Approving an already published reply does not push again (and would be batched anyway).
    await prisma.notification.deleteMany({ where: { userId: author.id, type: 'talk_reply' } });
    expect((await approve()).status).toBe(200);
    await settle();
    expect(await talkRows(author.id)).toHaveLength(0);
  });

  it('the admin console approve route pushes too', async () => {
    const author = await mkUser();
    const other = await mkUser();
    const note = await mkNote(author.id);
    safety.outcome = 'unavailable';
    const res = await reply(other.auth, note.id);
    const ok = await request(app).post(`/api/admin/talk/flagged/reply/${res.body.reply.id}/resolve`).set('Authorization', `Bearer ${adminToken}`).send({ action: 'APPROVE' });
    expect(ok.status).toBe(200);
    await waitRows(author.id, 1);
  });

  it('no push for a rejected reply, or a reply on a note that is not approved', async () => {
    const author = await mkUser();
    const other = await mkUser();
    const note = await mkNote(author.id);
    safety.outcome = 'unsafe';
    expect((await reply(other.auth, note.id)).body.reply.status).toBe('REJECTED');
    // A note held for review (only its author can see and reply, so build the reply directly).
    const held = await mkNote(author.id, { status: 'PENDING' });
    const r = await prisma.talkReply.create({ data: { noteId: held.id, userId: other.id, nickname: 'QA', avatar: 'fox', content: 'hi', status: 'APPROVED' } });
    expect(await pushTalkReply(r.id)).toBeNull();
    const gone = await mkNote(author.id, { authorDeletedAt: new Date() });
    const r2 = await prisma.talkReply.create({ data: { noteId: gone.id, userId: other.id, nickname: 'QA', avatar: 'fox', content: 'hi', status: 'APPROVED' } });
    expect(await pushTalkReply(r2.id)).toBeNull();
    await settle();
    expect(await talkRows(author.id)).toHaveLength(0);
  });

  it('a crisis reply never pushes, not even after a moderator approves it', async () => {
    const author = await mkUser();
    const other = await mkUser();
    const note = await mkNote(author.id);
    const res = await reply(other.auth, note.id, 'I want to kill myself tonight');
    expect(res.status).toBe(201);
    expect(res.body.isCrisis).toBe(true);
    await settle();
    expect(await talkRows(author.id)).toHaveLength(0);
    const ok = await request(app).post(`/api/talk/moderation/reply/${res.body.reply.id}/resolve`).set('Authorization', `Bearer ${adminToken}`).send({ action: 'approve', outreachNote: OUTREACH });
    expect(ok.status).toBe(200);
    expect(await pushTalkReply(res.body.reply.id)).toBeNull();
    await settle();
    expect(await talkRows(author.id)).toHaveLength(0);
    expect(fcmSent).toHaveLength(0);
  });

  it('replies in a crisis-flagged thread never push', async () => {
    const author = await mkUser();
    const other = await mkUser();
    // An approved note that crisis moderation marked (a crisis reply sets isReported with no student report).
    const marked = await mkNote(author.id, { isReported: true });
    expect((await reply(other.auth, marked.id)).status).toBe(201);
    // An approved note whose own text trips the detector.
    const crisisText = await mkNote(author.id, { content: 'I want to end my life' });
    expect((await reply(other.auth, crisisText.id)).status).toBe(201);
    await settle();
    expect(await talkRows(author.id)).toHaveLength(0);
  });

  // Text the deterministic detector does not catch: only the AI moderation flagged it.
  const QUIET_CRISIS = 'Lately nothing feels worth it and I keep pulling away from people.';
  const SAFETY_REASON = 'Safety alert: Crisis content detected. Pending clinical team review.';

  it('a crisis-flagged note approved in the admin console (signals cleared, no auto-flag row) never pushes', async () => {
    const author = await mkUser();
    const other = await mkUser();
    const note = await mkNote(author.id, { content: QUIET_CRISIS, status: 'FLAGGED', moderationReason: SAFETY_REASON });
    expect(await prisma.auditLog.count({ where: { targetId: note.id } })).toBe(0); // the best-effort auto-flag row is missing
    const ok = await request(app)
      .post(`/api/admin/talk/flagged/note/${note.id}/resolve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'APPROVE', outreachNote: OUTREACH });
    expect(ok.status).toBe(200);
    // Approval cleared moderationReason, so the flag-based check alone no longer sees it.
    expect(await isCrisisFlagged('TalkNote', note.id)).toBe(false);

    const res = await reply(other.auth, note.id);
    expect(res.status).toBe(201);
    expect(res.body.reply.status).toBe('APPROVED');
    expect(await pushTalkReply(res.body.reply.id)).toBeNull();
    await settle();
    expect(await talkRows(author.id)).toHaveLength(0);
    expect(fcmSent).toHaveLength(0);
  });

  it('a reply approved as crisis on the talk moderation route never pushes, nor do later replies in that thread', async () => {
    const author = await mkUser();
    const other = await mkUser();
    const third = await mkUser();
    const note = await mkNote(author.id);
    const flagged = await prisma.talkReply.create({
      data: { noteId: note.id, userId: other.id, nickname: 'QA', avatar: 'fox', content: QUIET_CRISIS, status: 'FLAGGED', moderationReason: SAFETY_REASON },
    });
    const ok = await request(app)
      .post(`/api/talk/moderation/reply/${flagged.id}/resolve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ action: 'approve', outreachNote: OUTREACH });
    expect(ok.status).toBe(200);
    expect((await prisma.talkReply.findUnique({ where: { id: flagged.id } }))?.status).toBe('APPROVED');
    expect(await pushTalkReply(flagged.id)).toBeNull();

    // A later ordinary reply from someone else, in the same thread.
    const later = await reply(third.auth, note.id);
    expect(later.status).toBe(201);
    expect(later.body.reply.status).toBe('APPROVED');
    await settle();
    expect(await talkRows(author.id)).toHaveLength(0);
    expect(fcmSent).toHaveLength(0);
  });

  it('if the crisis-history lookup fails, no push (recall wins)', async () => {
    const author = await mkUser();
    const other = await mkUser();
    const note = await mkNote(author.id);
    const r = await prisma.talkReply.create({ data: { noteId: note.id, userId: other.id, nickname: 'QA', avatar: 'fox', content: 'Same here.', status: 'APPROVED' } });
    const spy = vi.spyOn(prisma.auditLog, 'findFirst').mockRejectedValueOnce(new Error('db down'));
    try {
      expect(await pushTalkReply(r.id)).toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(await talkRows(author.id)).toHaveLength(0);
    expect(await pushTalkReply(r.id)).toBe('SENT'); // and works once the lookup does
  });

  it('respects the talkReplies switch', async () => {
    const author = await mkUser();
    const other = await mkUser();
    await prisma.notificationPreference.update({ where: { userId: author.id }, data: { talkReplies: false } });
    const note = await mkNote(author.id);
    await reply(other.auth, note.id);
    await waitRows(author.id, 1);
    await settle();
    expect((await talkRows(author.id))[0].pushStatus).toBe('SKIPPED_PREFERENCE');
    expect(fcmSent).toHaveLength(0);
  });

  it('never breaks posting when the push throws', async () => {
    pushControl.throwIt = true;
    const author = await mkUser();
    const other = await mkUser();
    const note = await mkNote(author.id);
    const res = await reply(other.auth, note.id);
    expect(res.status).toBe(201);
    expect(res.body.reply.status).toBe('APPROVED');
  });

  it('only students are pushed', async () => {
    const adminAuthor = await mkUser('ADMIN');
    const other = await mkUser();
    const note = await mkNote(adminAuthor.id);
    await reply(other.auth, note.id);
    await settle();
    expect(await talkRows(adminAuthor.id)).toHaveLength(0);
  });
});
