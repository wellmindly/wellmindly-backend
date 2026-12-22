import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

// Mocked Prisma: no database is touched.
const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), findFirst: vi.fn() },
  counselorSession: { findMany: vi.fn() },
  quizResult: { findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn().mockResolvedValue(1) },
  auditLog: { create: vi.fn().mockResolvedValue({}) },
  $executeRawUnsafe: vi.fn().mockResolvedValue(0),
}));
vi.mock('../lib/prisma', () => ({ default: db }));

import app from '../app';
import { signToken } from '../lib/jwt';
import { redactEmail } from '../utils/mailer';

const studentToken = signToken({ sub: 'stu-1', email: 's@example.test', role: 'STUDENT', universityId: null });
const adminToken = signToken({ sub: 'admin-1', email: 'a@example.test', role: 'ADMIN', universityId: null });

describe('GET /api/v1/students/sessions/me', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.user.findUnique.mockResolvedValue({ id: 'stu-1', firstName: 'A', lastName: 'B', email: 's@example.test' });
    db.counselorSession.findMany.mockResolvedValue([]);
  });

  it('selects only the counselor fields a student needs (no phone or email)', async () => {
    const res = await request(app).get('/api/v1/students/sessions/me').set('Authorization', `Bearer ${studentToken}`);
    expect(res.status).toBe(200);
    const args = db.counselorSession.findMany.mock.calls[0][0];
    expect(args.include.counselor.include).toBeUndefined();
    expect(args.include.counselor.select.phone).toBeUndefined();
    expect(args.include.counselor.select.user.select).toEqual({ firstName: true, lastName: true });
  });

  it('carries the server clock as meta.serverTime (ISO), next to the unchanged data array', async () => {
    const before = Date.now();
    const res = await request(app).get('/api/v1/students/sessions/me').set('Authorization', `Bearer ${studentToken}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: [], meta: { serverTime: expect.any(String) } });
    const t = res.body.meta.serverTime;
    expect(t).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(t)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(t)).toBeLessThanOrEqual(Date.now());
  });
});

describe('admin quiz results', () => {
  const blob = JSON.stringify({
    classification: 'Moderate',
    aiFeedback: { headline: 'private headline' },
    answers: { responses: [1, 2, 3] },
  });
  const row = { id: 'r1', userId: 'stu-1', overallScore: 9, classification: blob, completedAt: new Date() };

  beforeEach(() => {
    vi.clearAllMocks();
    db.user.findUnique.mockResolvedValue({ role: 'ADMIN', deletedAt: null });
  });

  it('list returns the classification label only, never raw answers', async () => {
    db.quizResult.findMany.mockResolvedValue([row]);
    const res = await request(app).get('/api/admin/quiz-results').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.quizResults[0].classification).toBe('Moderate');
    expect(JSON.stringify(res.body)).not.toContain('responses');
    expect(JSON.stringify(res.body)).not.toContain('private headline');
  });

  it('detail writes an audit row with admin and student ids but not the answers', async () => {
    db.quizResult.findUnique.mockResolvedValue({ ...row, user: { id: 'stu-1' } });
    db.auditLog.create.mockClear();
    const res = await request(app).get('/api/admin/quiz-results/r1').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
    const { data } = db.auditLog.create.mock.calls[0][0];
    expect(data).toMatchObject({
      actorId: 'admin-1',
      action: 'ADMIN_VIEW_QUIZ_RESULT_ANSWERS',
      targetEntity: 'QuizResult',
      targetId: 'r1',
      details: { studentId: 'stu-1' },
    });
    expect(JSON.stringify(data)).not.toContain('responses');
  });

  it('a failing audit write does not fail the read', async () => {
    db.quizResult.findUnique.mockResolvedValue({ ...row, user: { id: 'stu-1' } });
    db.auditLog.create.mockRejectedValueOnce(new Error('db down'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app).get('/api/admin/quiz-results/r1').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    err.mockRestore();
  });
});

describe('GET /api/admin/students/:id', () => {
  const blob = JSON.stringify({
    classification: 'Moderate',
    aiFeedback: { headline: 'private headline' },
    answers: { responses: [1, 2, 3] },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    db.user.findUnique.mockResolvedValue({ role: 'ADMIN', deletedAt: null });
    db.user.findFirst.mockResolvedValue({
      id: 'stu-1',
      firstName: 'A',
      role: 'STUDENT',
      dailyCheckins: [],
      quizResults: [{ id: 'r1', overallScore: 9, classification: blob, quiz: { title: 'PHQ-9' } }],
    });
  });

  it('does not load chat messages', async () => {
    const res = await request(app).get('/api/admin/students/stu-1').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    const args = db.user.findFirst.mock.calls[0][0];
    expect(args.include.chatMessages).toBeUndefined();
    expect(args.include.quizResults.include.feedback).toEqual({ select: { rating: true, createdAt: true } });
    expect(args.omit).toEqual({ passwordHash: true, googleId: true, appleId: true, appleRefreshToken: true });
  });

  it('returns the classification label only, never raw answers or AI feedback', async () => {
    const res = await request(app).get('/api/admin/students/stu-1').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.student.quizResults[0].classification).toBe('Moderate');
    expect(res.body.student.quizResults[0].quiz.title).toBe('PHQ-9');
    expect(JSON.stringify(res.body)).not.toContain('responses');
    expect(JSON.stringify(res.body)).not.toContain('private headline');
  });

  it('is refused to a student', async () => {
    db.user.findUnique.mockResolvedValue({ role: 'STUDENT', deletedAt: null });
    const res = await request(app).get('/api/admin/students/stu-1').set('Authorization', `Bearer ${studentToken}`);
    expect(res.status).toBe(403);
  });
});

describe('redactEmail', () => {
  it('keeps only the first character and domain', () => {
    expect(redactEmail('jane.doe@example.com')).toBe('j***@example.com');
    expect(redactEmail('not-an-address')).toBe('[redacted]');
    expect(redactEmail(undefined)).toBe('[redacted]');
  });
});

describe('study details (year of study; faculty no longer collected) are never returned per student by default', () => {
  it('the Prisma client omits both fields from every user query unless a query opts in', async () => {
    const { prismaClientOptions } = await vi.importActual<typeof import('../lib/prisma')>('../lib/prisma');
    expect(prismaClientOptions.omit.user).toMatchObject({ yearOfStudy: true, faculty: true });
  });

  it('only the student-facing files and the university aggregates name the fields', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const root = path.join(__dirname, '..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!['generated', 'tests'].includes(e.name)) walk(p);
        } else if (p.endsWith('.ts')) files.push(p);
      }
    };
    walk(root);
    // A new file that selects these fields must be reviewed against the k=10 rule (routes/university.ts)
    // and added here on purpose.
    const allowed = new Set(['lib/studyDetails.ts', 'lib/prisma.ts', 'routes/auth.ts', 'routes/students.ts', 'routes/university.ts']);
    const rel = (f: string) => path.relative(root, f).split(path.sep).join('/');
    const naming = files.filter((f) => /\b(yearOfStudy|faculty)\b/.test(fs.readFileSync(f, 'utf8'))).map(rel);
    expect(naming.filter((f) => !allowed.has(f))).toEqual([]);

    // faculty is no longer collected (privacy policy 2026-12-23). In code (comments aside) only the
    // default omit in lib/prisma.ts may name it: nothing writes, selects or returns it.
    const code = (f: string) => fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const facultyInCode = files.filter((f) => /\bfaculty\b/i.test(code(f))).map(rel);
    expect(facultyInCode).toEqual(['lib/prisma.ts']);
  });
});
