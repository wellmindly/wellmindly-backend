import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';
import { TALK_CRISIS_APPROVE_ACTION } from '../services/talkModeration';
import { TALK_AUTO_FLAG_ACTION } from '../services/talkEscalation';

// Real database: approval and its audit row are written in one transaction.
const tag = `outreach${Date.now()}${Math.floor(Math.random() * 1e6)}`;
let adminId = '';
let studentId = '';
let roomId = '';
let adminToken = '';

const OUTREACH = 'Called the student, shared iCall, they are safe tonight.';

async function mkNote(content: string, extra: Record<string, unknown> = {}) {
  return prisma.talkNote.create({
    data: { roomId, userId: studentId, nickname: 'QA Fox', avatar: 'fox', content, status: 'FLAGGED', ...extra },
  });
}
const auditFor = (id: string) => prisma.auditLog.findMany({ where: { targetId: id, action: TALK_CRISIS_APPROVE_ACTION } });

beforeAll(async () => {
  const admin = await prisma.user.create({ data: { email: `${tag}-admin@example.test`, firstName: 'QA', lastName: 'Admin', role: 'ADMIN' } });
  const student = await prisma.user.create({ data: { email: `${tag}-student@example.test`, firstName: 'QA', lastName: 'Student', role: 'STUDENT' } });
  adminId = admin.id;
  studentId = student.id;
  roomId = (await prisma.talkRoom.create({ data: { name: `QA room ${tag}` } })).id;
  adminToken = signToken({ sub: adminId, email: admin.email, role: 'ADMIN', universityId: null } as any);
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { actorId: adminId } });
  await prisma.talkRoom.deleteMany({ where: { id: roomId } });
  await prisma.user.deleteMany({ where: { id: { in: [adminId, studentId] } } });
});

const routes = [
  { name: 'POST /api/talk/moderation/note/:id/resolve', url: (id: string) => `/api/talk/moderation/note/${id}/resolve`, approve: 'approve', reject: 'reject' },
  { name: 'POST /api/admin/talk/flagged/note/:id/resolve', url: (id: string) => `/api/admin/talk/flagged/note/${id}/resolve`, approve: 'APPROVE', reject: 'REJECT' },
];

describe.each(routes)('$name: crisis-flagged notes need an outreach note to approve', ({ url, approve, reject }) => {
  const post = (id: string, body: object) => request(app).post(url(id)).set('Authorization', `Bearer ${adminToken}`).send(body);

  it('refuses to approve a crisis note without an outreach note, and changes nothing', async () => {
    const note = await mkNote('I want to kill myself tonight', { moderationReason: 'Safety alert: Crisis content detected.' });
    for (const outreachNote of [undefined, '', '   ', 'ok', 'x'.repeat(1001)]) {
      const res = await post(note.id, { action: approve, outreachNote });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('OUTREACH_NOTE_REQUIRED');
    }
    expect((await prisma.talkNote.findUnique({ where: { id: note.id } }))!.status).toBe('FLAGGED');
    expect(await auditFor(note.id)).toEqual([]);
  });

  it('approves with an outreach note and stores it in the audit log', async () => {
    const note = await mkNote('I want to kill myself tonight');
    const res = await post(note.id, { action: approve, outreachNote: `  ${OUTREACH}  ` });
    expect(res.status).toBe(200);
    expect((await prisma.talkNote.findUnique({ where: { id: note.id } }))!.status).toBe('APPROVED');
    const rows = await auditFor(note.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].actorId).toBe(adminId);
    expect(rows[0].targetEntity).toBe('TalkNote');
    expect((rows[0].details as any).outreachNote).toBe(OUTREACH);

    const listed = await request(app).get(`/api/admin/talk/${note.id}/escalations`).set('Authorization', `Bearer ${adminToken}`);
    expect(listed.body.escalations.find((e: any) => e.action === TALK_CRISIS_APPROVE_ACTION)?.note).toBe(OUTREACH);
  });

  it('treats a post with an automatic crisis-flag audit row as crisis-flagged even if the text no longer matches', async () => {
    const note = await mkNote('feeling a bit low about exams');
    await prisma.auditLog.create({ data: { action: TALK_AUTO_FLAG_ACTION, targetEntity: 'TalkNote', targetId: note.id, actorId: adminId } });
    expect((await post(note.id, { action: approve })).status).toBe(400);
  });

  it('treats a note reported with a safety reason as crisis-flagged', async () => {
    const note = await mkNote('feeling a bit low about exams', { isReported: true });
    await prisma.talkReport.create({ data: { noteId: note.id, userId: studentId, reason: 'self-harm risk' } });
    expect((await post(note.id, { action: approve })).status).toBe(400);
  });

  it('approves an ordinary flagged note without an outreach note', async () => {
    const note = await mkNote('exam week is rough but I am coping', { moderationReason: 'Reported by a student; awaiting admin review.' });
    expect((await post(note.id, { action: approve })).status).toBe(200);
    expect(await auditFor(note.id)).toEqual([]);
  });

  it('rejecting a crisis note needs no outreach note', async () => {
    const note = await mkNote('I want to kill myself tonight');
    expect((await post(note.id, { action: reject })).status).toBe(200);
    expect((await prisma.talkNote.findUnique({ where: { id: note.id } }))!.status).toBe('REJECTED');
  });
});

describe('crisis-flagged replies', () => {
  it('need an outreach note to approve too', async () => {
    const note = await mkNote('exam week is rough', { status: 'APPROVED' });
    const reply = await prisma.talkReply.create({
      data: { noteId: note.id, userId: studentId, nickname: 'QA Fox', avatar: 'fox', content: 'I want to end my life', status: 'FLAGGED' },
    });
    const url = `/api/admin/talk/flagged/reply/${reply.id}/resolve`;
    expect((await request(app).post(url).set('Authorization', `Bearer ${adminToken}`).send({ action: 'APPROVE' })).status).toBe(400);
    const ok = await request(app).post(url).set('Authorization', `Bearer ${adminToken}`).send({ action: 'APPROVE', outreachNote: OUTREACH });
    expect(ok.status).toBe(200);
    expect((await auditFor(reply.id))[0].targetEntity).toBe('TalkReply');
  });
});
