import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';
import { pushTalkReply } from '../services/talkPushes';

// Real database. TalkMindly blocking (Apple 1.2, Google Play UGC): a student blocks the author
// of a note or reply without ever learning who they are; the author's posts disappear for the
// blocker only; moderation and the crisis flow are unchanged.
const tag = `tblk${Date.now()}${Math.floor(Math.random() * 1e6)}`;
type U = { id: string; email: string; auth: Record<string, string> };
const users: Record<'a' | 'b' | 'c' | 'admin', U> = {} as any;
let roomId = '';
let k = 0;

async function mkUser(role: 'STUDENT' | 'ADMIN' = 'STUDENT'): Promise<U> {
  const n = ++k;
  const email = `${tag}-${n}@example.test`;
  const u = await prisma.user.create({
    data: { email, firstName: `First${tag}${n}`, lastName: `Last${n}`, role, talkTermsAccepted: true, talkNickname: `QA${n}${tag}`.slice(0, 24), talkAvatar: 'fox' },
  });
  return { id: u.id, email, auth: { Authorization: `Bearer ${signToken({ sub: u.id, email, role, universityId: null } as any)}` } };
}
const note = (userId: string, nickname: string, extra: Record<string, unknown> = {}) =>
  prisma.talkNote.create({ data: { roomId, userId, nickname, avatar: 'owl', content: `note by ${nickname}`, status: 'APPROVED', ...extra } });
const reply = (userId: string, noteId: string, nickname: string, extra: Record<string, unknown> = {}) =>
  prisma.talkReply.create({ data: { noteId, userId, nickname, avatar: 'owl', content: `reply by ${nickname}`, status: 'APPROVED', ...extra } });
const feed = async (u: U) => {
  const res = await request(app).get(`/api/talk/rooms/${roomId}/notes`).set(u.auth);
  expect(res.status).toBe(200);
  return res.body as { id: string; nickname: string; replies: { id: string; nickname: string }[] }[];
};
const block = (u: U, body: object) => request(app).post('/api/talk/blocks').set(u.auth).send(body);
/** Nothing in a response may identify the blocked student. */
const expectAnonymous = (body: unknown) => {
  const text = JSON.stringify(body);
  for (const s of [users.b.id, users.b.email, `First${tag}`, 'blockedId', 'blockerId', 'userId']) expect(text).not.toContain(s);
};

beforeAll(async () => {
  users.a = await mkUser();
  users.b = await mkUser();
  users.c = await mkUser();
  users.admin = await mkUser('ADMIN');
  roomId = (await prisma.talkRoom.create({ data: { name: `QA room ${tag}` } })).id;
});

afterAll(async () => {
  await prisma.talkRoom.deleteMany({ where: { id: roomId } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: Object.values(users).map((u) => u.id) } } });
  await prisma.user.deleteMany({ where: { id: { in: Object.values(users).map((u) => u.id) } } });
});

describe('blocking the author of a post', () => {
  it('blocks from a note, idempotently, and from any other post of the same author returns the same block', async () => {
    const bNote = await note(users.b.id, 'Kind Tiger');
    const first = await block(users.a, { noteId: bNote.id });
    expect(first.status).toBe(201);
    expect(Object.keys(first.body.block).sort()).toEqual(['avatar', 'createdAt', 'id', 'nickname']);
    expect(first.body.block).toMatchObject({ nickname: 'Kind Tiger', avatar: 'owl' });
    expectAnonymous(first.body);

    const again = await block(users.a, { noteId: bNote.id });
    expect(again.status).toBe(200);
    expect(again.body.block.id).toBe(first.body.block.id);

    const otherNote = await note(users.c.id, 'Calm Owl');
    const bReply = await reply(users.b.id, otherNote.id, 'Kind Tiger');
    const viaReply = await block(users.a, { replyId: bReply.id });
    expect(viaReply.status).toBe(200);
    expect(viaReply.body.block.id).toBe(first.body.block.id);
    expect(await prisma.talkBlock.count({ where: { blockerId: users.a.id } })).toBe(1);
  });

  it('refuses to block yourself (400) and bad or hidden targets', async () => {
    const own = await note(users.a.id, 'Me');
    expect((await block(users.a, { noteId: own.id })).status).toBe(400);
    const ownReply = await reply(users.a.id, own.id, 'Me');
    expect((await block(users.a, { replyId: ownReply.id })).status).toBe(400);
    // Pending or flagged posts are not visible to others: not found, so they cannot be probed.
    const pending = await note(users.c.id, 'Held', { status: 'PENDING' });
    expect((await block(users.a, { noteId: pending.id })).status).toBe(404);
    expect((await block(users.a, { noteId: 'no-such-note' })).status).toBe(404);
    expect((await block(users.a, {})).status).toBe(400);
    expect((await block(users.a, { noteId: own.id, replyId: ownReply.id })).status).toBe(400);
    expect((await block(users.a, { noteId: 42 })).status).toBe(400);
  });

  it("hides the blocked author's notes and replies from the blocker only", async () => {
    const bNote = await note(users.b.id, 'Kind Tiger');
    const aNote = await note(users.a.id, 'Me');
    const bReplyOnA = await reply(users.b.id, aNote.id, 'Kind Tiger');
    const cReplyOnA = await reply(users.c.id, aNote.id, 'Calm Owl');

    const forA = await feed(users.a);
    expect(forA.map((n) => n.id)).not.toContain(bNote.id);
    const aOwn = forA.find((n) => n.id === aNote.id)!;
    expect(aOwn.replies.map((r) => r.id)).toEqual([cReplyOnA.id]);
    expect(forA.some((n) => n.nickname === 'Kind Tiger' || n.replies.some((r) => r.nickname === 'Kind Tiger'))).toBe(false);
    expectAnonymous(forA);

    // Someone else still sees everything.
    const forC = await feed(users.c);
    expect(forC.map((n) => n.id)).toContain(bNote.id);
    expect(forC.find((n) => n.id === aNote.id)!.replies.map((r) => r.id)).toEqual([bReplyOnA.id, cReplyOnA.id]);
  });

  it("leaves the blocked author's replies out of the blocker's activity count", async () => {
    const aNote = await note(users.a.id, 'Me');
    await reply(users.b.id, aNote.id, 'Kind Tiger');
    const res = await request(app).get('/api/talk/me/activity').set(users.a.auth);
    expect(res.status).toBe(200);
    expect(res.body.items.find((i: any) => i.noteId === aNote.id)).toBeUndefined();
    await reply(users.c.id, aNote.id, 'Calm Owl');
    const after = await request(app).get('/api/talk/me/activity').set(users.a.auth);
    expect(after.body.items.find((i: any) => i.noteId === aNote.id).newReplies).toBe(1);
  });

  it('sends no reply push from a blocked author', async () => {
    const aNote = await note(users.a.id, 'Me');
    const bReply = await reply(users.b.id, aNote.id, 'Kind Tiger');
    expect(await pushTalkReply(bReply.id)).toBeNull();
    expect(await prisma.notification.count({ where: { userId: users.a.id, type: 'talk_reply' } })).toBe(0);
  });

  it("lists the student's own blocks without anyone's identity", async () => {
    const res = await request(app).get('/api/talk/blocks').set(users.a.auth);
    expect(res.status).toBe(200);
    expect(res.body.blocks).toHaveLength(1);
    expect(Object.keys(res.body.blocks[0]).sort()).toEqual(['avatar', 'createdAt', 'id', 'nickname']);
    expectAnonymous(res.body);
    // Another student's list is their own.
    expect((await request(app).get('/api/talk/blocks').set(users.c.auth)).body.blocks).toEqual([]);
  });

  it('leaves moderation unchanged: the blocked author\'s crisis post still reaches the admin queue', async () => {
    const crisis = await note(users.b.id, 'Kind Tiger', { status: 'FLAGGED', content: 'I want to end my life', moderationReason: 'Crisis language detected' });
    const res = await request(app).get('/api/admin/talk/flagged').set(users.admin.auth);
    expect(res.status).toBe(200);
    expect(res.body.flaggedNotes.map((n: any) => n.id)).toContain(crisis.id);
    // Nobody else's feed is filtered by this student's blocks, an admin's included.
    const bApproved = await note(users.b.id, 'Kind Tiger');
    expect((await feed(users.admin)).map((n) => n.id)).toContain(bApproved.id);
    expect((await feed(users.a)).map((n) => n.id)).not.toContain(bApproved.id);
  });

  it('unblocks idempotently, only your own block, and the posts come back', async () => {
    const { blocks } = (await request(app).get('/api/talk/blocks').set(users.a.auth)).body;
    const id = blocks[0].id;
    const notMine = await request(app).delete(`/api/talk/blocks/${id}`).set(users.c.auth);
    expect(notMine.body).toEqual({ success: true, removed: false });
    expect(await prisma.talkBlock.count({ where: { id } })).toBe(1);

    expect((await request(app).delete(`/api/talk/blocks/${id}`).set(users.a.auth)).body).toEqual({ success: true, removed: true });
    expect((await request(app).delete(`/api/talk/blocks/${id}`).set(users.a.auth)).body).toEqual({ success: true, removed: false });
    expect((await feed(users.a)).some((n) => n.nickname === 'Kind Tiger')).toBe(true);
  });

  it('is removed with either account', async () => {
    const d = await mkUser();
    const dNote = await note(d.id, 'Leaving');
    expect((await block(users.c, { noteId: dNote.id })).status).toBe(201);
    await prisma.user.delete({ where: { id: d.id } });
    expect(await prisma.talkBlock.count({ where: { blockerId: users.c.id } })).toBe(0);
  });

  it('is only for TalkMindly users: a counselor token is refused', async () => {
    const counselor = await prisma.user.create({ data: { email: `${tag}-co@example.test`, firstName: 'C', lastName: 'C', role: 'COUNSELOR' } });
    try {
      const auth = { Authorization: `Bearer ${signToken({ sub: counselor.id, email: counselor.email, role: 'COUNSELOR', universityId: null } as any)}` };
      expect((await request(app).get('/api/talk/blocks').set(auth)).status).toBe(403);
    } finally {
      await prisma.user.delete({ where: { id: counselor.id } });
    }
  });

  it('is only for students: admins and super admins cannot create, list or remove blocks', async () => {
    const sup = await prisma.user.create({ data: { email: `${tag}-sa@example.test`, firstName: 'S', lastName: 'A', role: 'SUPER_ADMIN' } });
    try {
      const supAuth = { Authorization: `Bearer ${signToken({ sub: sup.id, email: sup.email, role: 'SUPER_ADMIN', universityId: null } as any)}` };
      const bNote = await note(users.b.id, 'Admin Target');
      const own = await block(users.a, { noteId: bNote.id });
      expect([200, 201]).toContain(own.status);
      for (const auth of [users.admin.auth, supAuth]) {
        expect((await request(app).post('/api/talk/blocks').set(auth).send({ noteId: bNote.id })).status).toBe(403);
        expect((await request(app).get('/api/talk/blocks').set(auth)).status).toBe(403);
        expect((await request(app).delete(`/api/talk/blocks/${own.body.block.id}`).set(auth)).status).toBe(403);
      }
      expect(await prisma.talkBlock.count({ where: { blockerId: { in: [users.admin.id, sup.id] } } })).toBe(0);
      expect(await prisma.talkBlock.count({ where: { id: own.body.block.id } })).toBe(1);
    } finally {
      await prisma.user.delete({ where: { id: sup.id } });
    }
  });
});
