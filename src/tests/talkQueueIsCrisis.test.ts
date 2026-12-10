import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';
import { TALK_AUTO_FLAG_ACTION } from '../services/talkEscalation';

// Real database. The admin moderation queues mark each item isCrisis with the
// same signals the crisis approval check uses.
const tag = `iscrisis${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const ids: Record<string, string> = {};
let adminId = '';
let studentId = '';
let roomId = '';
let token = '';

const note = (content: string, data: Record<string, unknown> = {}) =>
  prisma.talkNote.create({ data: { roomId, userId: studentId, nickname: 'QA Fox', avatar: 'fox', content, status: 'FLAGGED', ...data } });

beforeAll(async () => {
  const admin = await prisma.user.create({ data: { email: `${tag}-admin@example.test`, firstName: 'QA', lastName: 'Admin', role: 'ADMIN' } });
  const student = await prisma.user.create({ data: { email: `${tag}-s@example.test`, firstName: 'QA', lastName: 'Student', role: 'STUDENT' } });
  adminId = admin.id;
  studentId = student.id;
  token = signToken({ sub: adminId, email: admin.email, role: 'ADMIN', universityId: null } as any);
  roomId = (await prisma.talkRoom.create({ data: { name: `QA room ${tag}` } })).id;

  // Detector matches the text.
  ids.detector = (await note('I want to kill myself tonight')).id;
  // AI crisis flag whose free-text reason never says "crisis", and whose audit row was not written.
  ids.aiReason = (await note('everything feels pointless lately', {
    isReported: true,
    moderationReason: 'Author describes feeling hopeless and that nothing will ever get better',
  })).id;
  // AI crisis flag with its automatic audit row.
  ids.audit = (await note('rough week, not sure what to do')).id;
  await prisma.auditLog.create({ data: { action: TALK_AUTO_FLAG_ACTION, targetEntity: 'TalkNote', targetId: ids.audit, actorId: adminId } });
  // Student report with a safety reason.
  ids.safetyReport = (await note('nobody would notice if I was gone from class', { isReported: true })).id;
  await prisma.talkReport.create({ data: { noteId: ids.safetyReport, userId: studentId, reason: 'possible self-harm' } });
  // Not a crisis: rejected for rudeness, reported as spam.
  ids.plain = (await note('this class is so dumb lol', { isReported: true, moderationReason: 'Content violates community guidelines: insulting language.' })).id;
  await prisma.talkReport.create({ data: { noteId: ids.plain, userId: studentId, reason: 'spam' } });

  const parent = await note('exam stress', { status: 'APPROVED' });
  ids.replyCrisis = (await prisma.talkReply.create({ data: { noteId: parent.id, userId: studentId, nickname: 'QA Fox', avatar: 'fox', content: 'I want to end my life', status: 'FLAGGED' } })).id;
  ids.replyPlain = (await prisma.talkReply.create({ data: { noteId: parent.id, userId: studentId, nickname: 'QA Fox', avatar: 'fox', content: 'you are all idiots', status: 'REJECTED', moderationReason: 'Insulting language.' } })).id;
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { actorId: adminId } });
  await prisma.talkRoom.deleteMany({ where: { id: roomId } });
  await prisma.user.deleteMany({ where: { id: { in: [adminId, studentId] } } });
});

const expectations = {
  detector: true,
  aiReason: true,
  audit: true,
  safetyReport: true,
  plain: false,
};

describe.each([
  { url: '/api/admin/talk/flagged', notes: 'flaggedNotes', replies: 'flaggedReplies' },
  { url: '/api/talk/moderation', notes: 'notes', replies: 'replies' },
])('GET $url: isCrisis per item', ({ url, notes, replies }) => {
  it('marks crisis notes by every signal and leaves ordinary ones false', async () => {
    const res = await request(app).get(url).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const byId = new Map(res.body[notes].map((n: any) => [n.id, n]));
    for (const [key, want] of Object.entries(expectations)) {
      expect((byId.get(ids[key]) as any)?.isCrisis, key).toBe(want);
    }
    for (const n of res.body[notes]) expect(typeof n.isCrisis).toBe('boolean');
  });

  it('marks crisis replies too', async () => {
    const res = await request(app).get(url).set('Authorization', `Bearer ${token}`);
    const byId = new Map(res.body[replies].map((r: any) => [r.id, r]));
    expect((byId.get(ids.replyCrisis) as any)?.isCrisis).toBe(true);
    expect((byId.get(ids.replyPlain) as any)?.isCrisis).toBe(false);
  });

  it('adds no per-item queries (batched: one audit and one report query per list)', async () => {
    const audit = vi.spyOn(prisma.auditLog, 'findMany');
    const reports = vi.spyOn(prisma.talkReport, 'findMany');
    const auditFirst = vi.spyOn(prisma.auditLog, 'findFirst');
    await request(app).get(url).set('Authorization', `Bearer ${token}`);
    expect(audit.mock.calls.length).toBeLessThanOrEqual(2);
    expect(reports.mock.calls.length).toBeLessThanOrEqual(2);
    expect(auditFirst).not.toHaveBeenCalled();
    [audit, reports, auditFirst].forEach((s) => s.mockRestore());
  });
});
