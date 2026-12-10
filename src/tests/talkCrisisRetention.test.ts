import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';
import { purgeAuthorDeletedCrisisNotes, TALK_CRISIS_AUTHOR_DELETED_ACTION } from '../services/talkRetention';
import { TALK_CRISIS_APPROVE_ACTION } from '../services/talkModeration';

// Real database (needs the 20261210000000_talk_note_author_deleted_at migration).
const tag = `retain${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const ids = { admin: '', author: '', other: '', room: '' };
const tok: Record<string, string> = {};
const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  const mk = async (k: 'admin' | 'author' | 'other', role: 'ADMIN' | 'STUDENT') => {
    const u = await prisma.user.create({
      data: { email: `${tag}-${k}@example.test`, firstName: 'QA', lastName: k, role, talkTermsAccepted: true, talkNickname: `QA${k}${tag}`.slice(0, 20), talkAvatar: 'fox' },
    });
    ids[k] = u.id;
    tok[k] = signToken({ sub: u.id, email: u.email, role, universityId: null } as any);
  };
  await mk('admin', 'ADMIN');
  await mk('author', 'STUDENT');
  await mk('other', 'STUDENT');
  ids.room = (await prisma.talkRoom.create({ data: { name: `QA room ${tag}` } })).id;
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: [ids.admin, ids.author, ids.other] } }, { targetEntity: 'TalkNote', action: 'TALK_CRISIS_NOTE_PURGED', details: { path: ['retentionDays'], equals: 90 }, createdAt: { gte: new Date(Date.now() - DAY) } }] } });
  await prisma.talkRoom.deleteMany({ where: { id: ids.room } });
  await prisma.user.deleteMany({ where: { id: { in: [ids.admin, ids.author, ids.other] } } });
});

const note = (content: string, status: 'APPROVED' | 'FLAGGED' = 'FLAGGED') =>
  prisma.talkNote.create({ data: { roomId: ids.room, userId: ids.author, nickname: 'QA Fox', avatar: 'fox', content, status, isReported: status === 'FLAGGED' } });
const as = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
const roomNotes = async (who: string) =>
  (await request(app).get(`/api/talk/rooms/${ids.room}/notes`).set(as(who))).body.map((n: any) => n.id);

describe('a student deleting their own crisis-flagged Talk note', () => {
  it('is kept for the team, hidden from everyone else (author included), and audited', async () => {
    const n = await note('I want to kill myself tonight');
    expect(await roomNotes('author')).toContain(n.id); // the author saw their own flagged note before
    const res = await request(app).delete(`/api/talk/notes/${n.id}`).set(as('author'));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const row = await prisma.talkNote.findUnique({ where: { id: n.id } });
    expect(row).not.toBeNull();
    expect(row!.authorDeletedAt).not.toBeNull();
    expect(row!.status).toBe('FLAGGED');
    expect(await prisma.auditLog.count({ where: { targetId: n.id, action: TALK_CRISIS_AUTHOR_DELETED_ACTION, actorId: ids.author } })).toBe(1);

    expect(await roomNotes('author')).not.toContain(n.id);
    expect(await roomNotes('other')).not.toContain(n.id);
    // The author cannot reply, react or delete it again.
    expect((await request(app).post(`/api/talk/notes/${n.id}/replies`).set(as('author')).send({ content: 'hello' })).status).toBe(404);
    expect((await request(app).post(`/api/talk/notes/${n.id}/react`).set(as('author')).send({ type: 'SUPPORT' })).status).toBe(404);
    expect((await request(app).delete(`/api/talk/notes/${n.id}`).set(as('author'))).status).toBe(404);

    // The team still sees it in both moderation queues.
    const mod = await request(app).get('/api/talk/moderation').set(as('admin'));
    expect(mod.body.notes.find((x: any) => x.id === n.id)?.authorDeletedAt).toBeTruthy();
    const flagged = await request(app).get('/api/admin/talk/flagged').set(as('admin'));
    const item = flagged.body.flaggedNotes.find((x: any) => x.id === n.id);
    expect(item).toBeTruthy();
    expect(item.isCrisis).toBe(true);
    expect(item.authorDeletedAt).toBeTruthy();
    // The team's escalation history shows the deletion.
    const esc = await request(app).get(`/api/admin/talk/${n.id}/escalations`).set(as('admin'));
    expect(esc.status).toBe(200);
    expect(JSON.stringify(esc.body)).toContain('author_deleted');
  });

  it('a crisis note that had been approved goes back to the team queue, hidden from students', async () => {
    const n = await note('I want to kill myself tonight', 'APPROVED');
    await prisma.auditLog.create({ data: { actorId: ids.admin, action: TALK_CRISIS_APPROVE_ACTION, targetEntity: 'TalkNote', targetId: n.id, details: { outreachNote: 'QA outreach' } } });
    expect(await roomNotes('other')).toContain(n.id);
    expect((await request(app).delete(`/api/talk/notes/${n.id}`).set(as('author'))).status).toBe(200);
    const row = await prisma.talkNote.findUnique({ where: { id: n.id } });
    expect(row).not.toBeNull();
    expect(row!.authorDeletedAt).not.toBeNull();
    expect(row!.status).toBe('FLAGGED');
    expect(await roomNotes('other')).not.toContain(n.id);
    expect(await roomNotes('author')).not.toContain(n.id);
    const act = await request(app).get('/api/talk/me/activity').set(as('author'));
    expect(JSON.stringify(act.body)).not.toContain(n.id);
  });

  it('can never be approved back onto the board', async () => {
    const n = await note('I want to kill myself tonight');
    await request(app).delete(`/api/talk/notes/${n.id}`).set(as('author'));
    const outreachNote = 'Called the student, they are safe tonight.';
    const a = await request(app).post(`/api/talk/moderation/note/${n.id}/resolve`).set(as('admin')).send({ action: 'approve', outreachNote });
    const b = await request(app).post(`/api/admin/talk/flagged/note/${n.id}/resolve`).set(as('admin')).send({ action: 'APPROVE', outreachNote });
    expect([a.status, b.status]).toEqual([409, 409]);
    expect(a.body.code).toBe('AUTHOR_DELETED');
    expect((await prisma.talkNote.findUnique({ where: { id: n.id } }))!.status).toBe('FLAGGED');
  });

  it('an ordinary note is still deleted straight away', async () => {
    const n = await note('exam week is rough but I am coping', 'APPROVED');
    expect((await request(app).delete(`/api/talk/notes/${n.id}`).set(as('author'))).status).toBe(200);
    expect(await prisma.talkNote.findUnique({ where: { id: n.id } })).toBeNull();
  });

  it('an admin delete is still a real delete', async () => {
    const n = await note('I want to kill myself tonight');
    expect((await request(app).delete(`/api/talk/notes/${n.id}`).set(as('admin'))).status).toBe(200);
    expect(await prisma.talkNote.findUnique({ where: { id: n.id } })).toBeNull();
  });

  it('is purged after 90 days, not before', async () => {
    const now = new Date();
    const fresh = await note('I want to kill myself tonight');
    const old = await note('I want to kill myself tonight');
    await prisma.talkNote.update({ where: { id: fresh.id }, data: { authorDeletedAt: new Date(now.getTime() - 89 * DAY) } });
    await prisma.talkNote.update({ where: { id: old.id }, data: { authorDeletedAt: new Date(now.getTime() - 91 * DAY) } });
    const kept = await note('I want to kill myself tonight'); // not author-deleted: never purged
    // An old flagged note nobody deleted, and an old ordinary note: never purged either.
    const oldFlagged = await note('I want to kill myself tonight');
    const oldPlain = await note('just a long week', 'APPROVED');
    await prisma.talkNote.updateMany({ where: { id: { in: [oldFlagged.id, oldPlain.id] } }, data: { createdAt: new Date(now.getTime() - 400 * DAY) } });

    expect(await purgeAuthorDeletedCrisisNotes(now)).toBeGreaterThanOrEqual(1);
    expect(await prisma.talkNote.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await prisma.talkNote.findUnique({ where: { id: fresh.id } })).not.toBeNull();
    expect(await prisma.talkNote.findUnique({ where: { id: kept.id } })).not.toBeNull();
    expect(await prisma.talkNote.findUnique({ where: { id: oldFlagged.id } })).not.toBeNull();
    expect(await prisma.talkNote.findUnique({ where: { id: oldPlain.id } })).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { targetId: old.id, action: 'TALK_CRISIS_NOTE_PURGED' } })).toBe(1);
    // A second run (or a second instance) finds nothing and writes no second audit row.
    await purgeAuthorDeletedCrisisNotes(now);
    expect(await prisma.auditLog.count({ where: { targetId: old.id, action: 'TALK_CRISIS_NOTE_PURGED' } })).toBe(1);
    expect(await prisma.talkNote.findUnique({ where: { id: fresh.id } })).not.toBeNull();
  });
});
