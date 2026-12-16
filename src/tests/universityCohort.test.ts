import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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

type Q = { title: string; category: string; maxScore: number };
const RESULTS = { mood: 'mood', other: 'other' };
type R = { student: number; score: number; day?: string; at?: string; quizId?: string; label?: string; quiz?: Q };

/** Applies the `{ lt }` date filter the route puts in its query, so the mock behaves like the database. */
const before = (where: any, field: string, value: Date) => !where?.[field]?.lt || value < where[field].lt;

/**
 * The k=10 tests below use a quiz with no scoring-code scale, so the row's maximum (35) and
 * the wellbeing percent bands apply. The Emotional check-in has its own tests further down.
 */
const PLAIN_QUIZ: Q = { title: 'Practice quiz', category: 'Wellbeing', maxScore: 35 };

function mockData(students: number, rows: R[], newStudentsAt: Record<number, string> = {}, quiz: Q = PLAIN_QUIZ) {
  db.university.findUnique.mockResolvedValue({ id: 'uni-1', name: 'Test U', domain: 'u.test', verified: true });
  const users = Array.from({ length: students }, (_, i) => ({
    id: `s${i}`,
    createdAt: new Date(newStudentsAt[i] ?? '2026-10-01T00:00:00Z'),
  }));
  db.user.findMany.mockImplementation(async ({ where }: any) =>
    users.filter((u) => before(where, 'createdAt', u.createdAt)).map((u) => ({ id: u.id }))
  );
  const all = rows.map((r, i) => ({
    id: `r${i}`,
    userId: `s${r.student}`,
    quizId: r.quizId ?? RESULTS.mood,
    overallScore: r.score,
    completedAt: new Date(r.at ?? `${r.day ?? '2026-11-02'}T10:00:00Z`),
    classification: JSON.stringify({ classification: r.label ?? 'whatever', answers: { secret: i } }),
    quiz: { id: r.quizId ?? RESULTS.mood, ...(r.quiz ?? quiz) },
  }));
  db.quizResult.findMany.mockImplementation(async ({ where }: any) =>
    all.filter((r) => before(where, 'completedAt', r.completedAt))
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
    // The lone later submission is folded into the previous bucket, not shown on its own
    // (11 submissions, shown rounded to the nearest 5).
    expect(t).toEqual([{ date: '2026-11-02', count: 10 }]);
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
    expect(res.body.totalStudents).toBe(10); // 12, rounded
    expect(res.body.participatingStudents).toBeNull();
    expect(res.body.participationRate).toBeNull();
    expect(res.body.totalSubmissions).toBe(10); // 11, rounded
    expect(res.body.classificationDistribution.length).toBeGreaterThan(0);
  });

  it('hides participation figures with 11 of 21 (10 non-participants shown is fine)', async () => {
    mockData(21, many(11, () => ({ score: 20 })));
    expect((await get()).body.participatingStudents).toBe(10); // 11, rounded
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

describe('university figures: rounded and updated daily', () => {
  const NOW = new Date('2026-12-10T15:30:00Z');
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it('returns asOf = start of the current UTC day and says it updates daily', async () => {
    mockData(30, many(10, () => ({ score: 20 })));
    const res = await get();
    expect(res.body.asOf).toBe('2026-12-10T00:00:00.000Z');
    expect(res.body.updateFrequency).toBe('daily');
  });

  it('only queries data from before today', async () => {
    mockData(30, many(10, () => ({ score: 20 })));
    await get();
    const cutoff = new Date('2026-12-10T00:00:00Z');
    expect(db.user.findMany.mock.calls[0][0].where.createdAt).toEqual({ lt: cutoff });
    expect(db.quizResult.findMany.mock.calls[0][0].where.completedAt).toEqual({ lt: cutoff });
  });

  it("reads only this university's students' results, and never the classification column", async () => {
    mockData(30, many(10, () => ({ score: 20 })));
    await get();
    const cutoff = new Date('2026-12-10T00:00:00Z');
    const args = db.quizResult.findMany.mock.calls[0][0];
    // The same students as the user query: this university, role STUDENT, joined before today.
    expect(args.where.user).toEqual({ universityId: 'uni-1', role: 'STUDENT', createdAt: { lt: cutoff } });
    expect(db.user.findMany.mock.calls[0][0].where).toMatchObject({ universityId: 'uni-1', role: 'STUDENT' });
    // classification holds answers and AI feedback: not selected for aggregates.
    expect(args.select.classification).toBeUndefined();
    expect(args.include).toBeUndefined();
  });

  it("a single new submission today does not change today's numbers", async () => {
    // 10 students took the check-in last month with score 20.
    const base = many(10, () => ({ score: 20, day: '2026-11-03' }));
    mockData(30, base);
    const before = (await get()).body;

    // One more student submits this morning with an extreme score.
    mockData(30, [...base, { student: 10, score: 35, at: '2026-12-10T09:00:00Z' }]);
    const after = (await get()).body;
    expect(after).toEqual(before);
    expect(after.participatingStudents).toBe(10);
    expect(after.clusterAverage).toBe(20);

    // Tomorrow it is included.
    vi.setSystemTime(new Date('2026-12-11T08:00:00Z'));
    const tomorrow = (await get()).body;
    expect(tomorrow.asOf).toBe('2026-12-11T00:00:00.000Z');
    expect(tomorrow.totalSubmissions).toBe(10); // 11, rounded
    expect(tomorrow.clusterAverage).toBe(20); // 21.4, rounded
  });

  it('a student who signed up today is not counted until tomorrow', async () => {
    mockData(21, many(11, () => ({ score: 20 })), { 20: '2026-12-10T08:00:00Z' });
    const res = await get();
    // 20 enrolled as of midnight, 11 participating: 9 non-participants, so participation is hidden.
    expect(res.body.totalStudents).toBe(20);
    expect(res.body.participatingStudents).toBeNull();
  });

  it('rounds counts, averages and percentages to the nearest 5', async () => {
    // 23 students; 13 score 22 ("demanding"), 10 score 2 ("steady"). 47 enrolled.
    mockData(47, many(23, (i) => ({ score: i < 13 ? 22 : 2 })));
    const b = (await get()).body;
    expect(b.totalStudents).toBe(45); // 47
    expect(b.participatingStudents).toBe(25); // 23
    expect(b.participationRate).toBe(50); // 48.9%
    expect(b.totalSubmissions).toBe(25); // 23
    expect(b.clusterAverage).toBe(15); // (13*22 + 10*2) / 23 = 13.3
    for (const row of b.classificationDistribution) {
      expect(row.count % 5).toBe(0);
      expect(row.percentage % 5).toBe(0);
    }
    expect(b.classificationDistribution.map((r: any) => r.count).sort()).toEqual([10, 15]); // 10 and 13
    expect(b.quizMetrics[0].totalSubmissions).toBe(25);
    expect(b.quizMetrics[0].averageScore).toBe(15);
    for (const t of b.submissionTrend) expect(t.count % 5).toBe(0);
  });

  it('still suppresses below 10 students and keeps the minimum at 10', async () => {
    mockData(30, many(9, () => ({ score: 20 })));
    const b = (await get()).body;
    expect(b.minCohortSize).toBe(10);
    expect(b.suppressed).toBe(true);
    expect(b.totalSubmissions).toBeNull();
    expect(b.participatingStudents).toBeNull();
    expect(b.classificationDistribution).toEqual([]);
  });
});

describe('university Emotional check-in: scale and band from the scoring code', () => {
  beforeEach(() => vi.clearAllMocks());
  // The seed's Quiz row says 35; the server scores six questions of 1-5 (quizScoring.ts), so 30.
  const SEEDED_ROW: Q = { title: 'Emotional check-in', category: 'Wellbeing', maxScore: 35 };

  it('reports the check-in out of 30, not the Quiz row\'s 35', async () => {
    mockData(30, many(10, () => ({ score: 24 })), {}, SEEDED_ROW);
    const [metric] = (await get()).body.quizMetrics;
    expect(metric.title).toBe('Emotional check-in');
    expect(metric.maxScore).not.toBe(35); // the old (wrong) value, read from the row
    expect(metric.maxScore).toBe(30);
    expect(metric.averageScore).toBe(25); // scores are untouched (24, rounded to 5)
  });

  it('is also 30 when the row already says 30, and matches the title case-insensitively', async () => {
    mockData(30, many(10, () => ({ score: 24 })), {}, { ...SEEDED_ROW, title: ' emotional CHECK-IN ', maxScore: 30 });
    expect((await get()).body.quizMetrics[0].maxScore).toBe(30);
  });

  it('leaves other quizzes on their row\'s maximum', async () => {
    mockData(30, many(10, () => ({ score: 10 })), {}, { title: 'Mental load', category: 'Mind & mood', maxScore: 20 });
    expect((await get()).body.quizMetrics[0].maxScore).toBe(20);
  });

  it('bands check-ins the way the student saw them: higher is better', async () => {
    // 12 students at 28/30 (feeling steady), 12 at 8/30 (a heavy stretch).
    mockData(40, many(24, (i) => ({ score: i < 12 ? 28 : 8 })), {}, SEEDED_ROW);
    const labels = (await get()).body.classificationDistribution.map((d: any) => d.label).sort();
    // Before: 28/35 = 80% read as "A heavy couple of weeks" and 8/35 = 23% as
    // "Some rough patches", the opposite of what each student was shown.
    expect(labels).not.toContain('A heavy couple of weeks');
    expect(labels).toEqual(['A heavy stretch', 'Feeling steady']);
  });

  it('puts a score of 20 in "Mostly okay" (58% of the 6-30 range)', async () => {
    mockData(30, many(10, () => ({ score: 20 })), {}, SEEDED_ROW);
    expect((await get()).body.classificationDistribution).toEqual([{ label: 'Mostly okay', count: 10, percentage: 100 }]);
  });

  it('keeps k=10 and complementary suppression for check-in bands', async () => {
    // 12 "Feeling steady" (28), 9 "A heavy stretch" (8): the 9 must not be shown or derivable.
    mockData(40, many(21, (i) => ({ score: i < 12 ? 28 : 8 })), {}, SEEDED_ROW);
    const b = (await get()).body;
    expect(b.minCohortSize).toBe(10);
    const d = b.classificationDistribution;
    expect(d.map((x: any) => x.label)).not.toContain('A heavy stretch');
    const shown = d.filter((x: any) => !x.label.startsWith('Other'));
    const remainder = 21 - shown.reduce((s: number, x: any) => s + x.count, 0);
    expect(remainder === 0 || remainder >= 10).toBe(true);

    // Two small re-banded cells (5 + 5) are shown only together, as "Other" of 10.
    mockData(40, many(22, (i) => ({ score: i < 12 ? 28 : i < 17 ? 8 : 20 })), {}, SEEDED_ROW);
    const grouped = (await get()).body.classificationDistribution;
    expect(grouped.map((x: any) => x.label).sort()).toEqual(['Feeling steady', 'Other (grouped to protect privacy)']);
    expect(grouped.find((x: any) => x.label.startsWith('Other')).count).toBe(10);

    // 5 + 4 hidden is under 10, so the visible band is folded in too and nothing is shown.
    mockData(40, many(21, (i) => ({ score: i < 12 ? 28 : i < 17 ? 8 : 20 })), {}, SEEDED_ROW);
    expect((await get()).body.classificationDistribution).toEqual([]);

    mockData(30, many(9, () => ({ score: 28 })), {}, SEEDED_ROW);
    const small = (await get()).body;
    expect(small.suppressed).toBe(true);
    expect(small.quizMetrics).toEqual([]);
    expect(small.classificationDistribution).toEqual([]);
  });
});

describe('university bands: suppression per quiz (review of #97)', () => {
  beforeEach(() => vi.clearAllMocks());
  const EMOTIONAL: Q = { title: 'Emotional check-in', category: 'Wellbeing', maxScore: 35 };
  const WELLBEING: Q = { title: 'Wellbeing check-in', category: 'Self-check', maxScore: 15 };
  const EMOTIONAL_LABELS = ['Feeling steady', 'Mostly okay', 'Running a bit low', 'A heavy stretch'];
  const WELLBEING_LABELS = ['A steady couple of weeks', 'Some rough patches', 'A demanding stretch', 'A heavy couple of weeks'];
  const OTHER = 'Other (grouped to protect privacy)';

  /** One result per student: `groups` are [quiz, quizId, score, how many students]. */
  function scenario(groups: [Q, string, number, number][]): R[] {
    const rows: R[] = [];
    for (const [quiz, quizId, score, n] of groups) {
      for (let i = 0; i < n; i++) rows.push({ student: rows.length, score, quizId, quiz, day: '2026-11-02' });
    }
    return rows;
  }

  /** What a university can work out by subtraction from one response. Every figure must be 0 or at least 10. */
  function derivable(body: any, quizLabels: Record<string, string[]>): number[] {
    const d: { label: string; count: number }[] = body.classificationDistribution;
    const band = (label: string) => d.find((x) => x.label === label)?.count ?? 0;
    const out: number[] = [];
    let listedRemainders = 0;
    for (const q of body.quizMetrics) {
      if (d.length === 0) break;
      const remainder = q.totalSubmissions - quizLabels[q.quizId].reduce((sum, l) => sum + band(l), 0);
      out.push(remainder);
      listedRemainders += remainder;
    }
    const listedTotal = body.quizMetrics.reduce((sum: number, q: any) => sum + q.totalSubmissions, 0);
    out.push(body.totalSubmissions - listedTotal); // the omitted quizzes
    if (d.length > 0) {
      out.push(band(OTHER));
      out.push(band(OTHER) - listedRemainders); // the omitted quizzes' share of "Other"
    }
    return out;
  }
  const safe = (n: number) => n === 0 || n >= 10;

  it("the reviewer's repro: no instrument's hidden band can be recovered", async () => {
    mockData(100, scenario([
      [EMOTIONAL, 'emo', 28, 20], [EMOTIONAL, 'emo', 20, 15], [EMOTIONAL, 'emo', 15, 10], [EMOTIONAL, 'emo', 8, 5],
      [WELLBEING, 'wb', 2, 10], [WELLBEING, 'wb', 6, 5],
    ]));
    const b = (await get()).body;
    const labels = { emo: EMOTIONAL_LABELS, wb: WELLBEING_LABELS };
    // Before: Emotional 50 - (20 + 15 + 10) = 5 in "A heavy stretch"; Wellbeing 15 - 10 = 5.
    for (const n of derivable(b, labels)) expect(safe(n), `derivable figure ${n}`).toBe(true);
    const shown = Object.fromEntries(b.classificationDistribution.map((x: any) => [x.label, x.count]));
    expect(shown['A heavy stretch']).toBeUndefined();
    expect(shown['Some rough patches']).toBeUndefined();
    // Each quiz folded its own smallest band in: Emotional's 10 and Wellbeing's 10.
    expect(shown['Running a bit low']).toBeUndefined();
    expect(shown['A steady couple of weeks']).toBeUndefined();
    expect(shown).toEqual({ 'Feeling steady': 20, 'Mostly okay': 15, [OTHER]: 30 });
    expect(b.quizMetrics.map((q: any) => [q.quizId, q.totalSubmissions])).toEqual([['emo', 50], ['wb', 15]]);
  });

  it('a quiz left out of quizMetrics has all its bands in "Other"', async () => {
    // Emotional 20, Wellbeing 12, Mental load 9. Mental load is too small to list, so the
    // smallest listed quiz (Wellbeing) is left out with it; neither shows a band of its own.
    mockData(100, scenario([[EMOTIONAL, 'emo', 28, 20], [WELLBEING, 'wb', 2, 12], [{ title: 'Mental load', category: 'Mind & mood', maxScore: 20 }, 'ml', 19, 9]]));
    const b = (await get()).body;
    expect(b.quizMetrics.map((q: any) => q.quizId)).toEqual(['emo']);
    const shown = Object.fromEntries(b.classificationDistribution.map((x: any) => [x.label, x.count]));
    expect(shown).toEqual({ 'Feeling steady': 20, [OTHER]: 20 });
  });

  it('property: for every quiz, total minus shown bands is 0 or at least 10', async () => {
    // Deterministic pseudo-random scenarios; group sizes are multiples of 5 so the
    // rounding to 5 hides nothing and every subtraction is exact.
    let seed = 97;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const sizes = [0, 5, 5, 10, 15, 20];
    const emoScores = [28, 20, 15, 8];
    const wbScores = [2, 6, 10, 14];
    for (let run = 0; run < 150; run++) {
      const groups: [Q, string, number, number][] = [];
      for (const sc of emoScores) groups.push([EMOTIONAL, 'emo', sc, sizes[Math.floor(rand() * sizes.length)]]);
      for (const sc of wbScores) groups.push([WELLBEING, 'wb', sc, sizes[Math.floor(rand() * sizes.length)]]);
      const rows = scenario(groups);
      mockData(rows.length + 20, rows);
      const b = (await get()).body;
      if (b.suppressed) continue;
      for (const n of derivable(b, { emo: EMOTIONAL_LABELS, wb: WELLBEING_LABELS })) {
        expect(safe(n), `run ${run}: ${JSON.stringify(groups.map((g) => [g[1], g[2], g[3]]))} gives ${n}`).toBe(true);
      }
    }
  });
});
