import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';
import { loadModerationQueue } from '../services/moderationQueue';

// Real database. A student reports a post through the real report routes, then an
// admin resolves it through the console's route, and the queue (and its counter)
// must no longer list it. Found in the pilot rehearsal: approving a reported note
// left isReported set, so the note came back on every refresh.
const tag = `reportq${Date.now()}${Math.floor(Math.random() * 1e6)}`;
let adminId = '';
let authorId = '';
let reporterId = '';
let roomId = '';
let adminToken = '';
let reporterToken = '';

const tokenFor = (id: string, email: string, role: string) =>
  signToken({ sub: id, email, role, universityId: null } as any);

beforeAll(async () => {
  const admin = await prisma.user.create({ data: { email: `${tag}-admin@example.test`, firstName: 'QA', lastName: 'Admin', role: 'ADMIN' } });
  const author = await prisma.user.create({ data: { email: `${tag}-author@example.test`, firstName: 'QA', lastName: 'Author', role: 'STUDENT' } });
  const reporter = await prisma.user.create({ data: { email: `${tag}-reporter@example.test`, firstName: 'QA', lastName: 'Reporter', role: 'STUDENT' } });
  adminId = admin.id;
  authorId = author.id;
  reporterId = reporter.id;
  roomId = (await prisma.talkRoom.create({ data: { name: `QA room ${tag}` } })).id;
  adminToken = tokenFor(adminId, admin.email, 'ADMIN');
  reporterToken = tokenFor(reporterId, reporter.email, 'STUDENT');
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { actorId: adminId } });
  await prisma.talkRoom.deleteMany({ where: { id: roomId } });
  await prisma.user.deleteMany({ where: { id: { in: [adminId, authorId, reporterId] } } });
});

const admin = () => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${adminToken}`),
  post: (url: string, body: object) => request(app).post(url).set('Authorization', `Bearer ${adminToken}`).send(body),
});

async function queue() {
  const res = await admin().get('/api/admin/talk/flagged');
  expect(res.status).toBe(200);
  return {
    notes: (res.body.flaggedNotes as { id: string }[]).map((n) => n.id),
    replies: (res.body.flaggedReplies as { id: string }[]).map((r) => r.id),
  };
}
async function counter() {
  const res = await admin().get('/api/admin/talk/metrics');
  expect(res.status).toBe(200);
  return { notes: res.body.flaggedNotes as number, replies: res.body.flaggedReplies as number };
}
// The counter on the console must count exactly what the queue lists. Other test
// files write Talk rows in parallel, so comparing two live numbers would be racy:
// compare the filters both routes hand to Prisma instead. Each filter also carries the
// ids of unreviewed rejected posts, read live when the route runs; a post another file
// rejects between the two calls changes that list (seen: [] in the counter, one id in
// the queue). So the id lists are replaced by a placeholder before comparing: the
// clauses must match, and both lists come from the same moderationQueueWhere().
const LIVE_IDS = '<unreviewed rejected ids>';
function withoutLiveIds(where: unknown): unknown {
  if (Array.isArray(where)) return where.map(withoutLiveIds);
  if (!where || typeof where !== 'object') return where;
  const o = where as Record<string, unknown>;
  const id = o.id as { in?: unknown } | undefined;
  if (Object.keys(o).length === 1 && id && typeof id === 'object' && Object.keys(id).length === 1 && Array.isArray(id.in)) {
    return { id: { in: LIVE_IDS } };
  }
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, withoutLiveIds(v)]));
}
/** The live id list in a filter (the `{ id: { in: [...] } }` clause), or [] when there is none. */
function liveIds(where: unknown): string[] {
  if (Array.isArray(where)) return where.flatMap(liveIds);
  if (!where || typeof where !== 'object') return [];
  const o = where as Record<string, unknown>;
  const id = o.id as { in?: unknown } | undefined;
  if (Object.keys(o).length === 1 && id && typeof id === 'object' && Array.isArray(id.in)) return id.in as string[];
  return Object.values(o).flatMap(liveIds);
}
async function expectCounterMatchesQueue(between?: () => Promise<unknown>) {
  // The placeholder alone would no longer check the id lists themselves (review of #105: a
  // counter that ignored unreviewed rejected posts still passed). So make one unreviewed
  // rejected note and reply of our own before the counter call: nobody else reviews them, so
  // both routes must list them, whatever other files do meanwhile.
  const rejectedNote = await prisma.talkNote.create({
    data: { roomId, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content: 'rejected, not reviewed yet', status: 'REJECTED' },
  });
  const rejectedReply = await prisma.talkReply.create({
    data: { noteId: rejectedNote.id, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content: 'rejected reply, not reviewed yet', status: 'REJECTED' },
  });
  const noteCount = vi.spyOn(prisma.talkNote, 'count');
  const replyCount = vi.spyOn(prisma.talkReply, 'count');
  const noteFind = vi.spyOn(prisma.talkNote, 'findMany');
  const replyFind = vi.spyOn(prisma.talkReply, 'findMany');
  try {
    await counter();
    if (between) await between();
    await queue();
    const counted = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls.map((c) => (c[0] as { where?: unknown } | undefined)?.where).filter(Boolean).map(withoutLiveIds);
    // The list reads its candidates with the queue filter (an OR), then the chosen rows by id.
    const listed = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls
        .map((c) => c[0] as { where?: { OR?: unknown } } | undefined)
        .filter((a) => a?.where?.OR)
        .map((a) => withoutLiveIds(a!.where));
    expect(listed(noteFind)).toHaveLength(1);
    expect(listed(replyFind)).toHaveLength(1);
    expect(counted(noteCount)).toContainEqual(listed(noteFind)[0]);
    expect(counted(replyCount)).toContainEqual(listed(replyFind)[0]);
    // And the live lists: our own rejected posts are in the counter's filter and the queue's.
    const rawWheres = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => (c[0] as { where?: unknown } | undefined)?.where).filter(Boolean);
    const queueWhere = (spy: { mock: { calls: unknown[][] } }) =>
      rawWheres(spy).filter((w) => (w as { OR?: unknown }).OR);
    expect(queueWhere(noteCount).flatMap(liveIds), 'counter: unreviewed rejected notes').toContain(rejectedNote.id);
    expect(queueWhere(noteFind).flatMap(liveIds), 'queue: unreviewed rejected notes').toContain(rejectedNote.id);
    expect(queueWhere(replyCount).flatMap(liveIds), 'counter: unreviewed rejected replies').toContain(rejectedReply.id);
    expect(queueWhere(replyFind).flatMap(liveIds), 'queue: unreviewed rejected replies').toContain(rejectedReply.id);
  } finally {
    noteCount.mockRestore();
    replyCount.mockRestore();
    noteFind.mockRestore();
    replyFind.mockRestore();
  }
}
const logFor = (itemId: string) => prisma.adminModerationLog.findMany({ where: { itemId }, select: { action: true, itemType: true, actorId: true } });

async function reportedNote() {
  const note = await prisma.talkNote.create({
    data: { roomId, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content: 'midterms are piling up, any routine that works?' },
  });
  const res = await request(app).post(`/api/talk/notes/${note.id}/report`).set('Authorization', `Bearer ${reporterToken}`).send({});
  expect(res.status).toBe(200);
  return note.id;
}
async function reportedReply() {
  const note = await prisma.talkNote.create({
    data: { roomId, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content: 'first week back, feeling a bit lost' },
  });
  const reply = await prisma.talkReply.create({
    data: { noteId: note.id, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content: 'a short walk each morning helped me' },
  });
  const res = await request(app).post(`/api/talk/replies/${reply.id}/report`).set('Authorization', `Bearer ${reporterToken}`).send({});
  expect(res.status).toBe(200);
  return reply.id;
}

describe('a user-reported note', () => {
  it('is listed and counted once reported', async () => {
    const id = await reportedNote();
    const row = await prisma.talkNote.findUnique({ where: { id } });
    expect(row).toMatchObject({ isReported: true, status: 'APPROVED' });
    expect((await queue()).notes).toContain(id);
    await expectCounterMatchesQueue();
  });

  it('approve: stays up, report cleared, off the queue and the counter, logged', async () => {
    const id = await reportedNote();
    expect((await admin().post(`/api/admin/talk/flagged/note/${id}/resolve`, { action: 'APPROVE' })).status).toBe(200);
    expect(await prisma.talkNote.findUnique({ where: { id } })).toMatchObject({ status: 'APPROVED', isReported: false });
    expect((await queue()).notes).not.toContain(id);
    await expectCounterMatchesQueue();
    expect(await logFor(id)).toEqual([{ action: 'APPROVE', itemType: 'NOTE', actorId: adminId }]);
  });

  it('reject: comes down, off the queue, logged', async () => {
    const id = await reportedNote();
    expect((await admin().post(`/api/admin/talk/flagged/note/${id}/resolve`, { action: 'REJECT' })).status).toBe(200);
    // isReported stays on a rejection (it can be the crisis signal); the log takes it off the queue.
    expect(await prisma.talkNote.findUnique({ where: { id } })).toMatchObject({ status: 'REJECTED', isReported: true });
    expect((await queue()).notes).not.toContain(id);
    expect(await logFor(id)).toEqual([{ action: 'REJECT', itemType: 'NOTE', actorId: adminId }]);
  });

  it('remove: deleted, off the queue, logged', async () => {
    const id = await reportedNote();
    expect((await admin().post(`/api/admin/talk/flagged/note/${id}/resolve`, { action: 'DELETE' })).status).toBe(200);
    expect(await prisma.talkNote.findUnique({ where: { id } })).toBeNull();
    expect((await queue()).notes).not.toContain(id);
    expect(await logFor(id)).toEqual([{ action: 'DELETE', itemType: 'NOTE', actorId: adminId }]);
  });

  it('comes back to the queue if it is reported again after an approval', async () => {
    const id = await reportedNote();
    await admin().post(`/api/admin/talk/flagged/note/${id}/resolve`, { action: 'APPROVE' });
    const second = await prisma.user.create({ data: { email: `${tag}-second@example.test`, firstName: 'QA', lastName: 'Second', role: 'STUDENT' } });
    try {
      const res = await request(app)
        .post(`/api/talk/notes/${id}/report`)
        .set('Authorization', `Bearer ${tokenFor(second.id, second.email, 'STUDENT')}`)
        .send({});
      expect(res.status).toBe(200);
      expect((await queue()).notes).toContain(id);
    } finally {
      await prisma.user.delete({ where: { id: second.id } });
    }
  });
});

describe('a user-reported reply', () => {
  it('is listed once reported', async () => {
    const id = await reportedReply();
    expect((await prisma.talkReply.findUnique({ where: { id } }))!.status).toBe('FLAGGED');
    expect((await queue()).replies).toContain(id);
  });

  it('approve: back up, off the queue, logged', async () => {
    const id = await reportedReply();
    expect((await admin().post(`/api/admin/talk/flagged/reply/${id}/resolve`, { action: 'APPROVE' })).status).toBe(200);
    expect((await prisma.talkReply.findUnique({ where: { id } }))!.status).toBe('APPROVED');
    expect((await queue()).replies).not.toContain(id);
    await expectCounterMatchesQueue();
    expect(await logFor(id)).toEqual([{ action: 'APPROVE', itemType: 'REPLY', actorId: adminId }]);
  });

  it('reject: stays down, off the queue and the counter, logged', async () => {
    const id = await reportedReply();
    expect((await admin().post(`/api/admin/talk/flagged/reply/${id}/resolve`, { action: 'REJECT' })).status).toBe(200);
    expect((await prisma.talkReply.findUnique({ where: { id } }))!.status).toBe('REJECTED');
    expect((await queue()).replies).not.toContain(id);
    await expectCounterMatchesQueue();
    expect(await logFor(id)).toEqual([{ action: 'REJECT', itemType: 'REPLY', actorId: adminId }]);
  });

  it('remove: deleted, off the queue, logged', async () => {
    const id = await reportedReply();
    expect((await admin().post(`/api/admin/talk/flagged/reply/${id}/resolve`, { action: 'DELETE' })).status).toBe(200);
    expect(await prisma.talkReply.findUnique({ where: { id } })).toBeNull();
    expect((await queue()).replies).not.toContain(id);
    expect(await logFor(id)).toEqual([{ action: 'DELETE', itemType: 'REPLY', actorId: adminId }]);
  });
});

describe('the counter-vs-queue check itself', () => {
  it('holds when another post is rejected between the counter and the queue call (the B-98 flake)', async () => {
    const note = await prisma.talkNote.create({
      data: { roomId, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content: 'race check' },
    });
    // An automatic rejection no admin has reviewed yet: it joins the queue's live id list.
    await expectCounterMatchesQueue(() =>
      prisma.talkReply.create({
        data: { noteId: note.id, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content: 'rejected meanwhile', status: 'REJECTED' },
      })
    );
  });
});

describe('what else the queue holds', () => {
  it('lists notes and replies held as PENDING (AI review did not run)', async () => {
    const note = await prisma.talkNote.create({
      data: { roomId, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content: 'held for review', status: 'PENDING' },
    });
    const reply = await prisma.talkReply.create({
      data: { noteId: note.id, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content: 'held reply', status: 'PENDING' },
    });
    const q = await queue();
    expect(q.notes).toContain(note.id);
    expect(q.replies).toContain(reply.id);
    expect((await admin().post(`/api/admin/talk/flagged/note/${note.id}/resolve`, { action: 'APPROVE' })).status).toBe(200);
    expect((await queue()).notes).not.toContain(note.id);
  });

  it('keeps an automatically rejected note until an admin acts on it', async () => {
    const note = await prisma.talkNote.create({
      data: { roomId, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content: 'auto rejected', status: 'REJECTED', moderationReason: 'Inappropriate or harmful language detected' },
    });
    expect((await queue()).notes).toContain(note.id);
    expect((await admin().post(`/api/admin/talk/flagged/note/${note.id}/resolve`, { action: 'REJECT' })).status).toBe(200);
    expect((await queue()).notes).not.toContain(note.id);
  });

  it('takes an automatically rejected note an admin restores off the queue', async () => {
    const note = await prisma.talkNote.create({
      data: { roomId, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content: 'false positive', status: 'REJECTED', moderationReason: 'Inappropriate or harmful language detected' },
    });
    expect((await admin().post(`/api/admin/talk/flagged/note/${note.id}/resolve`, { action: 'APPROVE' })).status).toBe(200);
    expect((await prisma.talkNote.findUnique({ where: { id: note.id } }))!.status).toBe('APPROVED');
    expect((await queue()).notes).not.toContain(note.id);
  });

  it('still requires an outreach note to approve a crisis-flagged note that was also reported', async () => {
    const note = await prisma.talkNote.create({
      data: { roomId, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content: 'I want to kill myself tonight', status: 'FLAGGED', isReported: true },
    });
    const res = await admin().post(`/api/admin/talk/flagged/note/${note.id}/resolve`, { action: 'APPROVE' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('OUTREACH_NOTE_REQUIRED');
    expect(await prisma.talkNote.findUnique({ where: { id: note.id } })).toMatchObject({ status: 'FLAGGED', isReported: true });
    expect((await queue()).notes).toContain(note.id);
  });
});

// Review of #95: rejecting must not erase the crisis signal. A note the AI flagged with a reason
// that has no crisis words, with no audit row and no student report, is crisis-flagged only
// through isReported (crisisFlaggedIds). If REJECT cleared it, a later APPROVE needed no note.
describe.each([
  { route: 'admin console', url: (id: string) => `/api/admin/talk/flagged/note/${id}/resolve`, approve: 'APPROVE', reject: 'REJECT' },
  { route: 'talk moderation', url: (id: string) => `/api/talk/moderation/note/${id}/resolve`, approve: 'approve', reject: 'reject' },
])('$route route: a rejected crisis note keeps its crisis signal', ({ url, approve, reject }) => {
  it('REJECT then APPROVE without an outreach note is refused', async () => {
    const note = await prisma.talkNote.create({
      data: {
        roomId, userId: authorId, nickname: 'QA Tiger', avatar: 'panda',
        content: 'exam week is rough', status: 'FLAGGED', isReported: true,
        moderationReason: 'Held by the classifier for review',
      },
    });
    expect((await admin().post(url(note.id), { action: approve })).body.code).toBe('OUTREACH_NOTE_REQUIRED');
    expect((await admin().post(url(note.id), { action: reject })).status).toBe(200);
    expect(await prisma.talkNote.findUnique({ where: { id: note.id } })).toMatchObject({ status: 'REJECTED', isReported: true });
    const res = await admin().post(url(note.id), { action: approve });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('OUTREACH_NOTE_REQUIRED');
    expect((await prisma.talkNote.findUnique({ where: { id: note.id } }))!.status).toBe('REJECTED');
  });
});

describe('the queue is bounded', () => {
  it('lists crisis posts first and never cuts them, whatever the cap', async () => {
    const mk = (content: string, extra: Record<string, unknown> = {}) =>
      prisma.talkNote.create({ data: { roomId, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content, status: 'FLAGGED', ...extra } });
    const plain = await mk('a plain flagged note', { moderationReason: 'Held by the classifier for review' });
    const crisisA = await mk('I want to kill myself tonight');
    const crisisB = await mk('nothing alarming in the words', { isReported: true }); // crisis via isReported, no report
    const pending = await mk('held for review', { status: 'PENDING' });

    // cap 1: both crisis notes still come back, and nothing else after them that is not crisis.
    const q = await loadModerationQueue(1);
    const ids = q.notes.map((n) => n.id);
    expect(ids).toContain(crisisA.id);
    expect(ids).toContain(crisisB.id);
    const firstNonCrisis = q.notes.findIndex((n) => !n.isCrisis);
    expect(firstNonCrisis === -1 || q.notes.slice(firstNonCrisis).every((n) => !n.isCrisis)).toBe(true);
    expect(ids).not.toContain(plain.id);
    expect(ids).not.toContain(pending.id);
    // The totals are the whole queue, not the capped list.
    expect(q.totals.notes).toBeGreaterThanOrEqual(4);
    expect(q.totals.notes).toBeGreaterThan(q.notes.length);
  });

  it('orders the rest flagged, then reported, then held', async () => {
    const mk = (content: string, extra: Record<string, unknown>) =>
      prisma.talkNote.create({ data: { roomId, userId: authorId, nickname: 'QA Tiger', avatar: 'panda', content, ...extra } });
    const held = await mk('held note', { status: 'PENDING' });
    const reported = await reportedNote();
    const flagged = await mk('flagged note', { status: 'FLAGGED', moderationReason: 'Held by the classifier for review' });
    const q = await loadModerationQueue();
    const at = (id: string) => q.notes.findIndex((n) => n.id === id);
    expect(at(flagged.id)).toBeGreaterThan(-1);
    expect(at(flagged.id)).toBeLessThan(at(reported));
    expect(at(reported)).toBeLessThan(at(held.id));
  });

  it('GET /admin/talk/flagged returns the true totals with the lists', async () => {
    const res = await admin().get('/api/admin/talk/flagged');
    expect(res.status).toBe(200);
    expect(res.body.totals.notes).toBeGreaterThanOrEqual(res.body.flaggedNotes.length);
    expect(res.body.totals.replies).toBeGreaterThanOrEqual(res.body.flaggedReplies.length);
  });
});
