import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

// Mocked Prisma client: no database is touched.
const db = vi.hoisted(() => ({
  university: { findUnique: vi.fn() },
  user: { findMany: vi.fn(), findUnique: vi.fn() },
  quizResult: { findMany: vi.fn() },
  $executeRawUnsafe: vi.fn().mockResolvedValue(0),
}));
vi.mock('../lib/prisma', () => ({ default: db }));

import app from '../app';
import { signToken } from '../lib/jwt';

const token = signToken({ sub: 'u-1', email: 'u@example.test', role: 'UNIVERSITY', universityId: 'uni-1' });
const get = () => request(app).get('/api/university/metrics').set('Authorization', `Bearer ${token}`);

const RESULTS = { mood: 'mood', other: 'other' };
type R = { student: number; score: number; day?: string; quizId?: string; label?: string };

function mockData(students: number, rows: R[]) {
  db.university.findUnique.mockResolvedValue({ id: 'uni-1', name: 'Test U', domain: 'u.test', verified: true });
  db.user.findMany.mockResolvedValue(Array.from({ length: students }, (_, i) => ({ id: `s${i}` })));
  db.quizResult.findMany.mockResolvedValue(
    rows.map((r, i) => ({
      id: `r${i}`,
      userId: `s${r.student}`,
      quizId: r.quizId ?? RESULTS.mood,
      overallScore: r.score,
      completedAt: new Date(`${r.day ?? '2026-11-02'}T10:00:00Z`),
      classification: JSON.stringify({ classification: r.label ?? 'whatever', answers: { secret: i } }),
      quiz: { id: r.quizId ?? RESULTS.mood, title: 'Emotional check-in', category: 'Wellbeing', maxScore: 35 },
    }))
  );
}
const many = (n: number, f: (i: number) => Omit<R, 'student'>): R[] => Array.from({ length: n }, (_, i) => ({ student: i, ...f(i) }));

describe('university minimum cohort of 10', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reports a minimum of 10', async () => {
    mockData(30, many(10, () => ({ score: 20 })));
    expect((await get()).body.minCohortSize).toBe(10);
  });

  it('suppresses everything with 9 participating students', async () => {
    mockData(30, many(9, () => ({ score: 20 })));
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.suppressed).toBe(true);
    expect(res.body.classificationDistribution).toEqual([]);
    expect(res.body.quizMetrics).toEqual([]);
    expect(res.body.submissionTrend).toEqual([]);
    expect(res.body.clusterAverage).toBe(0);
    // Headline numbers would themselves describe 9 students.
    expect(res.body.participatingStudents).toBeNull();
    expect(res.body.participationRate).toBeNull();
    expect(res.body.totalSubmissions).toBeNull();
    expect(res.body.totalStudents).toBe(30);
  });

  it('shows aggregates with exactly 10 participating students', async () => {
    mockData(30, many(10, () => ({ score: 20 })));
    const res = await get();
    expect(res.body.suppressed).toBe(false);
    expect(res.body.participatingStudents).toBe(10);
    expect(res.body.totalSubmissions).toBe(10);
    expect(res.body.classificationDistribution).toEqual([{ label: 'A demanding stretch', count: 10, percentage: 100 }]);
    expect(res.body.quizMetrics).toHaveLength(1);
    expect(res.body.submissionTrend).toEqual([{ date: '2026-11-02', count: 10 }]);
  });

  it('ignores client-supplied classification text', async () => {
    mockData(30, many(10, () => ({ score: 20, label: '<script>alert(1)</script> hi mum' })));
    const body = JSON.stringify((await get()).body);
    expect(body).not.toContain('script');
    expect(body).not.toContain('hi mum');
    expect(body).not.toContain('secret');
  });

  it('hides a band with 9 students and does not let it be derived by subtraction', async () => {
    // 12 students "demanding" (score 20), 9 students "steady" (score 2).
    mockData(40, many(21, (i) => ({ score: i < 12 ? 20 : 2 })));
    const res = await get();
    const d = res.body.classificationDistribution;
    // The 9-student band is not shown by name, and it is not the only thing in "Other":
    // the visible band was folded in as well, leaving nothing identifiable by subtraction.
    expect(d.map((x: any) => x.label)).not.toContain('A steady couple of weeks');
    const shown = d.filter((x: any) => !x.label.startsWith('Other'));
    const other = d.find((x: any) => x.label.startsWith('Other'));
    if (other) expect(other.count).toBeGreaterThanOrEqual(10);
    // Total minus visible is never a group under 10.
    const remainder = 21 - shown.reduce((s: number, x: any) => s + x.count, 0);
    expect(remainder === 0 || remainder >= 10).toBe(true);
  });

  it('groups two small bands into "Other" when together they reach 10', async () => {
    // 12 demanding, 5 steady (score 2), 5 heavy (score 33): Other = 10 students.
    mockData(40, many(22, (i) => ({ score: i < 12 ? 20 : i < 17 ? 2 : 33 })));
    const d = (await get()).body.classificationDistribution;
    expect(d.map((x: any) => x.label).sort()).toEqual(['A demanding stretch', 'Other (grouped to protect privacy)']);
    expect(d.find((x: any) => x.label.startsWith('Other')).count).toBe(10);
  });

  it('omits a quiz taken by 9 students and folds a visible quiz in when the remainder is small', async () => {
    // quiz A: 12 students, quiz B: 9 students (different students not required to overlap).
    mockData(40, many(21, (i) => ({ score: 20, quizId: i < 12 ? 'qa' : 'qb' })));
    const res = await get();
    const ids = res.body.quizMetrics.map((q: any) => q.quizId);
    expect(ids).not.toContain('qb');
    // Hidden remainder (9) < 10, so qa is hidden too rather than leaving a derivable 9.
    expect(ids).toEqual([]);
  });

  it('lists quizzes that each have 10+ students', async () => {
    mockData(40, many(22, (i) => ({ score: 20, quizId: i < 11 ? 'qa' : 'qb' })));
    expect((await get()).body.quizMetrics.map((q: any) => q.quizId).sort()).toEqual(['qa', 'qb']);
  });

  it('never returns a daily or small trend bucket', async () => {
    // 10 students in week of 2026-11-02, one extra student the week after.
    const rows = [...many(10, () => ({ score: 20, day: '2026-11-03' })), { student: 10, score: 20, day: '2026-11-12' }];
    mockData(40, rows);
    const t = (await get()).body.submissionTrend;
    // The lone later submission is folded into the previous bucket, not shown on its own.
    expect(t).toEqual([{ date: '2026-11-02', count: 11 }]);
  });

  it('merges thin weeks forward until a bucket reaches 10 students', async () => {
    const rows = [
      ...many(4, () => ({ score: 20, day: '2026-11-02' })),
      ...Array.from({ length: 6 }, (_, i) => ({ student: 4 + i, score: 20, day: '2026-11-10' })),
    ];
    mockData(40, rows);
    const t = (await get()).body.submissionTrend;
    expect(t).toEqual([{ date: '2026-11-02', count: 10 }]);
  });

  it('returns no per-student fields', async () => {
    mockData(30, many(12, () => ({ score: 20 })));
    const body = JSON.stringify((await get()).body);
    expect(body).not.toMatch(/"(userId|email|firstName|lastName|studentId|answers)"/);
    expect(body).not.toMatch(/\bs\d+\b/);
  });

  it('hides participation figures when 1-9 enrolled students have not participated', async () => {
    mockData(12, many(11, () => ({ score: 20 })));
    const res = await get();
    expect(res.body.suppressed).toBe(false);
    expect(res.body.totalStudents).toBe(12);
    expect(res.body.participatingStudents).toBeNull();
    expect(res.body.participationRate).toBeNull();
    expect(res.body.totalSubmissions).toBe(11);
    expect(res.body.classificationDistribution.length).toBeGreaterThan(0);
  });

  it('hides participation figures with 11 of 21 (10 non-participants shown is fine)', async () => {
    mockData(21, many(11, () => ({ score: 20 })));
    expect((await get()).body.participatingStudents).toBe(11);
  });

  it('shows participation when everyone participated', async () => {
    mockData(10, many(10, () => ({ score: 20 })));
    const res = await get();
    expect(res.body.participatingStudents).toBe(10);
    expect(res.body.participationRate).toBe(100);
  });

  it('does not reveal the enrolled count when under 10', async () => {
    mockData(3, many(3, () => ({ score: 20 })));
    const res = await get();
    expect(res.body.suppressed).toBe(true);
    expect(res.body.totalStudents).toBeNull();
    expect(res.body.participatingStudents).toBeNull();
  });
});
