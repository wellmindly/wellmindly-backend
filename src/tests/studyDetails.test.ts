import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

// Real database. Optional year of study: the student sets and clears it, sees it on their own
// profile, and no admin, counselor or university response shows it per student. Faculty is no
// longer collected (privacy policy 2026-12-23): refused, never stored or returned.

import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';

const tag = `study${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const ids = { student: '', other: '', admin: '', uniUser: '', counselorUser: '', counselor: '', university: '', session: '' };
const tok = { student: '', admin: '', uni: '', counselor: '' };

beforeAll(async () => {
  const university = await prisma.university.create({ data: { name: `${tag} University`, domain: `${tag}.example.test`, verified: true } });
  ids.university = university.id;
  const mk = (who: string, role: any, extra: object = {}) =>
    prisma.user.create({ data: { email: `${tag}-${who}@example.test`, firstName: 'QA', lastName: who, role, ...extra } });
  const student = await mk('student', 'STUDENT', { universityId: university.id });
  const other = await mk('other', 'STUDENT');
  const admin = await mk('admin', 'ADMIN');
  const uniUser = await mk('uni', 'UNIVERSITY', { universityId: university.id });
  const counselorUser = await mk('counselor', 'COUNSELOR');
  const counselor = await prisma.counselorProfile.create({
    data: { userId: counselorUser.id, specializations: ['anxiety'], credentials: 'MA (QA)', status: 'ACTIVE' },
  });
  const start = new Date(Date.now() - 3 * 86_400_000);
  const session = await prisma.counselorSession.create({
    data: {
      counselorId: counselor.id,
      studentId: student.id,
      startTime: start,
      endTime: new Date(start.getTime() + 3_600_000),
      status: 'COMPLETED',
      meetingLink: `https://meet.example.test/${tag}`,
    },
  });
  await prisma.dailyCheckin.create({ data: { userId: student.id, rating: 4 } });
  Object.assign(ids, {
    student: student.id,
    other: other.id,
    admin: admin.id,
    uniUser: uniUser.id,
    counselorUser: counselorUser.id,
    counselor: counselor.id,
    session: session.id,
  });
  tok.student = signToken({ sub: student.id, email: student.email, role: 'STUDENT', universityId: university.id } as any);
  tok.admin = signToken({ sub: admin.id, email: admin.email, role: 'ADMIN', universityId: null } as any);
  tok.uni = signToken({ sub: uniUser.id, email: uniUser.email, role: 'UNIVERSITY', universityId: university.id } as any);
  tok.counselor = signToken({ sub: counselorUser.id, email: counselorUser.email, role: 'COUNSELOR', universityId: null } as any);
});

afterAll(async () => {
  await prisma.counselorSession.deleteMany({ where: { id: ids.session } });
  await prisma.counselorProfile.deleteMany({ where: { id: ids.counselor } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: [ids.admin, ids.counselorUser] } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: tag } } });
  await prisma.university.deleteMany({ where: { id: ids.university } });
});

const patch = (body: unknown, t = tok.student) =>
  request(app).patch('/api/students/me/study-details').set('Authorization', `Bearer ${t}`).send(body as object);
const stored = () => prisma.user.findUnique({ where: { id: ids.student }, select: { yearOfStudy: true, faculty: true } });

describe('PATCH /api/students/me/study-details', () => {
  it('sets year of study, null clears it, and answers with year of study only', async () => {
    let res = await patch({ yearOfStudy: 'SECOND' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ yearOfStudy: 'SECOND' });
    res = await patch({ yearOfStudy: null });
    expect(res.body).toEqual({ yearOfStudy: null });
    res = await patch({ yearOfStudy: 'PREFER_NOT' });
    expect(res.body).toEqual({ yearOfStudy: 'PREFER_NOT' });
    expect(await stored()).toEqual({ yearOfStudy: 'PREFER_NOT', faculty: null });
  });

  it('faculty is no longer collected: refused as an unknown key, never stored', async () => {
    for (const body of [{ faculty: 'LAW' }, { faculty: null }, { yearOfStudy: 'FIRST', faculty: 'LAW' }]) {
      const res = await patch(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await stored())?.faculty).toBeNull();
  });

  it('rejects unknown values, unknown fields and an empty body, changing nothing', async () => {
    await patch({ yearOfStudy: 'THIRD' });
    const bad = [{ yearOfStudy: 'FIFTH' }, { faculty: 'law' }, { yearOfStudy: 3 }, { faculty: '' }, {}, { yearOfStudy: 'FIRST', role: 'ADMIN' }, []];
    for (const body of bad) {
      const res = await patch(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error).toBe('Choose one of the listed options, or clear the answer.');
    }
    expect(await stored()).toEqual({ yearOfStudy: 'THIRD', faculty: null });
  });

  it('is for students only', async () => {
    for (const t of [tok.admin, tok.uni, tok.counselor]) expect((await patch({ yearOfStudy: 'FIRST' }, t)).status).toBe(403);
    expect((await request(app).patch('/api/students/me/study-details').send({ yearOfStudy: 'FIRST' })).status).toBe(401);
  });

  it('the database refuses a value outside the list too (the old column keeps its check until dropped)', async () => {
    await expect(prisma.user.update({ where: { id: ids.other }, data: { yearOfStudy: 'FIFTH' } })).rejects.toThrow();
    await expect(prisma.user.update({ where: { id: ids.other }, data: { faculty: 'ASTROLOGY' } })).rejects.toThrow();
  });
});

describe('GET /api/auth/me', () => {
  it("shows the student's own year of study, and never faculty", async () => {
    await patch({ yearOfStudy: 'POSTGRADUATE' });
    // A value left in the old column from before 2026-12-23 is still not returned.
    await prisma.user.update({ where: { id: ids.student }, data: { faculty: 'HEALTH_MEDICINE' } });
    const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${tok.student}`);
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ yearOfStudy: 'POSTGRADUATE' });
    expect(res.body.user).not.toHaveProperty('faculty');
    expect(JSON.stringify(res.body)).not.toContain('HEALTH_MEDICINE');
    await prisma.user.update({ where: { id: ids.student }, data: { faculty: null } });
  });

  it('a student who has not answered gets nulls; other roles get no such fields', async () => {
    const other = signToken({ sub: ids.other, email: `${tag}-other@example.test`, role: 'STUDENT', universityId: null } as any);
    const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${other}`);
    expect(res.body.user).toMatchObject({ yearOfStudy: null });
    expect(res.body.user).not.toHaveProperty('faculty');
    const uni = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${tok.uni}`);
    expect(uni.status).toBe(200);
    expect(uni.body.user).not.toHaveProperty('yearOfStudy');
    expect(uni.body.user).not.toHaveProperty('faculty');
  });
});

describe('never shown per student to admins, counselors or universities', () => {
  beforeAll(async () => {
    await patch({ yearOfStudy: 'POSTGRADUATE' });
    // A value left in the old column (written directly, as before 2026-12-23) must not leak either.
    await prisma.user.update({ where: { id: ids.student }, data: { faculty: 'HEALTH_MEDICINE' } });
  });

  const leaks = (body: unknown) => {
    const text = JSON.stringify(body);
    return ['yearOfStudy', 'faculty', 'POSTGRADUATE', 'HEALTH_MEDICINE'].filter((w) => text.includes(w));
  };

  it('admin student list, student profile, quiz results, metrics, calendar, analytics, feedback', async () => {
    const paths = [
      '/api/admin/students',
      `/api/admin/students/${ids.student}`,
      '/api/admin/quiz-results',
      '/api/admin/metrics',
      '/api/v1/admin/calendar',
      '/api/v1/admin/sessions',
      '/api/v1/admin/analytics',
      '/api/v1/admin/feedback',
    ];
    for (const p of paths) {
      const res = await request(app).get(p).set('Authorization', `Bearer ${tok.admin}`);
      expect(res.status, p).toBeLessThan(500);
      expect(leaks(res.body), p).toEqual([]);
    }
  });

  it('counselor sessions and student timeline', async () => {
    for (const p of ['/api/v1/counselors/me/sessions', `/api/v1/counselors/me/students/${ids.student}/timeline`]) {
      const res = await request(app).get(p).set('Authorization', `Bearer ${tok.counselor}`);
      expect(res.status, p).toBe(200);
      expect(leaks(res.body), p).toEqual([]);
    }
  });

  it('university metrics', async () => {
    const res = await request(app).get('/api/university/metrics').set('Authorization', `Bearer ${tok.uni}`);
    expect(res.status).toBe(200);
    expect(leaks(res.body)).toEqual([]);
  });
});
