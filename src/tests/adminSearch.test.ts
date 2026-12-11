import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import app from '../app';
import prisma from '../lib/prisma';
import { signToken } from '../lib/jwt';
import { parseSearch } from '../utils/search';

const tag = `srch${Date.now()}${Math.floor(Math.random() * 1e6)}`.toLowerCase();
const userIds: string[] = [];
const profileIds: string[] = [];
let quizId = '';
let counselorProfileId = '';

const adminToken = signToken({ sub: 'srch-admin', email: 'srch-admin@example.test', role: 'ADMIN', universityId: null });
const get = (url: string) => request(app).get(url).set('Authorization', `Bearer ${adminToken}`);

async function mkUser(first: string, last: string, suffix: string, role: 'STUDENT' | 'COUNSELOR' = 'STUDENT') {
  const u = await prisma.user.create({
    data: { email: `${tag}-${suffix}@example.test`, firstName: first, lastName: last, role },
  });
  userIds.push(u.id);
  return u;
}

beforeAll(async () => {
  const alice = await mkUser(`Alice${tag}`, 'Zebra', 'alice');
  const bob = await mkUser('Bob', `Yak${tag}`, 'bob');
  const coun = await mkUser('Carol', `Counsel${tag}`, 'carol', 'COUNSELOR');
  const profile = await prisma.counselorProfile.create({
    data: { userId: coun.id, specializations: ['x'], credentials: 'c', status: 'ACTIVE' },
  });
  counselorProfileId = profile.id;
  profileIds.push(profile.id);

  const quiz = await prisma.quiz.create({
    data: { title: `Sleep Scale ${tag}`, category: 'Wellbeing', totalQuestions: 1, maxScore: 10 },
  });
  quizId = quiz.id;
  await prisma.quizResult.create({ data: { userId: alice.id, quizId, overallScore: 1, classification: 'x' } });
  await prisma.quizResult.create({ data: { userId: bob.id, quizId, overallScore: 2, classification: 'x' } });

  for (const [student, h] of [[alice, 8], [bob, 9]] as const) {
    await prisma.counselorSession.create({
      data: {
        counselorId: profile.id,
        studentId: student.id,
        startTime: new Date(Date.UTC(2099, 6, 1, h)),
        endTime: new Date(Date.UTC(2099, 6, 1, h + 1)),
        status: 'CONFIRMED',
        meetingLink: 'https://meet.jit.si/x',
      },
    });
  }
});

afterAll(async () => {
  await prisma.counselorSession.deleteMany({ where: { counselorId: { in: profileIds } } });
  await prisma.quizResult.deleteMany({ where: { quizId } });
  await prisma.quiz.deleteMany({ where: { id: quizId } });
  await prisma.counselorProfile.deleteMany({ where: { id: { in: profileIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});

describe('parseSearch', () => {
  it('trims, caps at 100 chars and ignores blank or non-string values', () => {
    expect(parseSearch('  jane  ')).toBe('jane');
    expect(parseSearch('   ')).toBeUndefined();
    expect(parseSearch(undefined)).toBeUndefined();
    expect(parseSearch(['a', 'b'])).toBeUndefined();
    expect(parseSearch('x'.repeat(250))).toHaveLength(100);
  });
});

describe('CORS exposes the total header', () => {
  it('lists X-Total-Count in Access-Control-Expose-Headers for an allowed origin', async () => {
    const res = await get('/api/v1/admin/calendar').set('Origin', 'https://admin.wellmindly.com');
    expect(res.headers['access-control-allow-origin']).toBe('https://admin.wellmindly.com');
    expect(res.headers['access-control-expose-headers']).toMatch(/X-Total-Count/i);
  });

  it('still refuses an unknown origin', async () => {
    const res = await get('/api/v1/admin/calendar').set('Origin', 'https://evil.example.com');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('GET /api/admin/students?search=', () => {
  it('matches first name, last name, email and full name, case-insensitively, with filtered total', async () => {
    const byFirst = await get(`/api/admin/students?search=${encodeURIComponent(`ALICE${tag}`)}`);
    expect(byFirst.status).toBe(200);
    expect(byFirst.body.students.map((s: any) => s.email)).toEqual([`${tag}-alice@example.test`]);
    expect(byFirst.body.total).toBe(1);

    const byLast = await get(`/api/admin/students?search=yak${tag}`);
    expect(byLast.body.students).toHaveLength(1);

    const byEmail = await get(`/api/admin/students?search=${tag}-bob@`);
    expect(byEmail.body.students).toHaveLength(1);

    const full = await get(`/api/admin/students?search=${encodeURIComponent(`alice${tag} zebra`)}`);
    expect(full.body.total).toBe(1);
  });

  it('total reflects the filtered set when paging; counselors are not listed', async () => {
    const res = await get(`/api/admin/students?search=${tag}&limit=1&page=1`);
    expect(res.body.total).toBe(2);
    expect(res.body.students).toHaveLength(1);
    expect(res.body.limit).toBe(1);
    const none = await get(`/api/admin/students?search=carol`);
    expect(none.body.students.some((s: any) => s.email.includes(tag))).toBe(false);
  });

  it('treats SQL/LIKE metacharacters as data and ignores a blank search', async () => {
    const inj = await get(`/api/admin/students?search=${encodeURIComponent("' OR 1=1 --")}`);
    expect(inj.status).toBe(200);
    expect(inj.body.total).toBe(0);
    // A blank search is no filter. Comparing it with an unfiltered total raced
    // other test files adding and removing students; instead check it still returns
    // this file's students, which a literal "  " match would not.
    const blank = await get('/api/admin/students?search=%20%20');
    expect(blank.status).toBe(200);
    const ids = (blank.body.students as { id: string }[]).map((s) => s.id);
    for (const id of userIds.slice(0, 2)) expect(ids).toContain(id);
    expect(blank.body.total).toBeGreaterThanOrEqual(2);
  });

  it('keeps auth unchanged', async () => {
    expect((await request(app).get('/api/admin/students?search=a')).status).toBe(401);
  });
});

describe('GET /api/admin/quiz-results?search=', () => {
  it('matches student name/email or quiz title', async () => {
    const byTitle = await get(`/api/admin/quiz-results?search=${encodeURIComponent(`sleep scale ${tag}`)}`);
    expect(byTitle.status).toBe(200);
    expect(byTitle.body.total).toBe(2);

    const byStudent = await get(`/api/admin/quiz-results?search=yak${tag}`);
    expect(byStudent.body.total).toBe(1);
    expect(byStudent.body.quizResults[0].user.firstName).toBe('Bob');

    const byEmail = await get(`/api/admin/quiz-results?search=${tag}-alice`);
    expect(byEmail.body.total).toBe(1);
  });

  it('combines with quizId', async () => {
    const res = await get(`/api/admin/quiz-results?quizId=${quizId}&search=zebra`);
    expect(res.body.total).toBe(1);
    const other = await get(`/api/admin/quiz-results?quizId=no-such-quiz&search=zebra`);
    expect(other.body.total).toBe(0);
  });
});

describe('GET /api/v1/admin/calendar?search=', () => {
  const count = (res: request.Response) => (res.body.data ?? res.body).length;

  it('matches student or counselor name and sets X-Total-Count to the filtered count', async () => {
    const byStudent = await get(`/api/v1/admin/calendar?counselorId=${counselorProfileId}&search=ALICE${tag}`);
    expect(byStudent.status).toBe(200);
    expect(count(byStudent)).toBe(1);
    expect(byStudent.headers['x-total-count']).toBe('1');

    const byCounselor = await get(`/api/v1/admin/calendar?search=counsel${tag}`);
    expect(byCounselor.headers['x-total-count']).toBe('2');

    const paged = await get(`/api/v1/admin/calendar?search=counsel${tag}&limit=1`);
    expect(count(paged)).toBe(1);
    expect(paged.headers['x-total-count']).toBe('2');
  });

  it('is unchanged without search', async () => {
    const res = await get(`/api/v1/admin/calendar?counselorId=${counselorProfileId}`);
    expect(count(res)).toBe(2);
    expect(res.headers['x-total-count']).toBe('2');
  });
});
