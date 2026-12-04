import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

// Mocked Prisma: no database is touched.
const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), findFirst: vi.fn() },
  counselorSession: { findMany: vi.fn() },
  quizResult: { findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn().mockResolvedValue(1) },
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

  it('detail logs admin and student ids but not the answers', async () => {
    db.quizResult.findUnique.mockResolvedValue({ ...row, user: { id: 'stu-1' } });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const res = await request(app).get('/api/admin/quiz-results/r1').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    const logged = info.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('admin-1');
    expect(logged).toContain('stu-1');
    expect(logged).not.toContain('responses');
    info.mockRestore();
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
    expect(args.omit).toEqual({ passwordHash: true, googleId: true });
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
