import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';

// Campus mood trends and the one optional group view (year of study OR faculty), through the
// real route with a mocked Prisma client. The property tests play the attacker: from the shown
// and hidden cells of the campus view and of a group view, every remainder that can be worked
// out by subtraction must cover 0 or at least 10 students.

const db = vi.hoisted(() => ({
  university: { findUnique: vi.fn() },
  user: { findMany: vi.fn(), findUnique: vi.fn() },
  quizResult: { findMany: vi.fn() },
  dailyCheckin: { findMany: vi.fn() },
  $executeRawUnsafe: vi.fn().mockResolvedValue(0),
}));
vi.mock('../lib/prisma', () => ({ default: db }));

import app from '../app';
import { signToken } from '../lib/jwt';
import { MIN_COHORT_SIZE, MOOD_WEEKS } from '../lib/universityCohort';

const token = signToken({ sub: 'u-1', email: 'u@example.test', role: 'UNIVERSITY', universityId: 'uni-1' });
const get = (query = '') => request(app).get(`/api/university/metrics${query}`).set('Authorization', `Bearer ${token}`);

// Wednesday 23 Dec 2026: the current week starts Monday 21 Dec, so the trend covers the 12
// complete weeks from Monday 28 Sep to Sunday 20 Dec.
const NOW = new Date('2026-12-23T12:00:00Z');
const FIRST_WEEK = '2026-09-28';
const CURRENT_WEEK = '2026-12-21';
const DAY = 86_400_000;
const weekDate = (i: number, day = 0, hour = 10) => new Date(Date.parse(`${FIRST_WEEK}T00:00:00Z`) + (i * 7 + day) * DAY + hour * 3_600_000);

type U = { id: string; yearOfStudy?: string | null; faculty?: string | null; createdAt?: Date };
type C = { userId: string; rating: number; createdAt: Date };
type Q = { userId: string; quizId: string; overallScore: number; completedAt?: Date };

const QUIZ = { id: 'q1', title: 'Stress Check', category: 'stress', maxScore: 40 };

function mock(users: U[], checkins: C[], results: Q[] = []) {
  db.university.findUnique.mockResolvedValue({ id: 'uni-1', name: 'Test U', domain: 'u.test', verified: true });
  db.user.findMany.mockImplementation(async ({ where, select }: any) =>
    users
      .filter((u) => !where?.createdAt?.lt || (u.createdAt ?? new Date('2026-09-01T00:00:00Z')) < where.createdAt.lt)
      .map((u) => Object.fromEntries(Object.keys(select).map((k) => [k, (u as any)[k] ?? null])))
  );
  db.dailyCheckin.findMany.mockImplementation(async ({ where }: any) =>
    checkins.filter((c) => (!where?.createdAt?.gte || c.createdAt >= where.createdAt.gte) && (!where?.createdAt?.lt || c.createdAt < where.createdAt.lt))
  );
  db.quizResult.findMany.mockImplementation(async ({ where }: any) =>
    results
      .map((r) => ({ ...r, completedAt: r.completedAt ?? new Date('2026-11-02T10:00:00Z'), quiz: QUIZ }))
      .filter((r) => !where?.completedAt?.lt || r.completedAt < where.completedAt.lt)
  );
}

const ids = (n: number, prefix = 's') => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
const usersOf = (list: string[], extra: (id: string, i: number) => Partial<U> = () => ({})): U[] => list.map((id, i) => ({ id, ...extra(id, i) }));
const checkinsFor = (students: string[], week: number, rating: number | ((i: number) => number)): C[] =>
  students.map((userId, i) => ({ userId, rating: typeof rating === 'number' ? rating : rating(i), createdAt: weekDate(week, i % 7) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('campus mood trend', () => {
  it('covers the 12 complete weeks before the current one, and never the current week', async () => {
    const s = ids(12);
    mock(usersOf(s), [...checkinsFor(s, 0, 4), ...s.map((userId) => ({ userId, rating: 1, createdAt: new Date(`${CURRENT_WEEK}T09:00:00Z`) }))]);
    const res = await get();
    expect(res.status).toBe(200);
    const weeks = res.body.moodTrend.weeks;
    expect(weeks).toHaveLength(MOOD_WEEKS);
    expect(weeks[0].weekStart).toBe(FIRST_WEEK);
    expect(weeks[MOOD_WEEKS - 1].weekStart).toBe('2026-12-14');
    expect(weeks.map((w: any) => w.weekStart)).not.toContain(CURRENT_WEEK);
    // The check-in query asks only for the window, and only for the rating (check-ins hold no text).
    const args = db.dailyCheckin.findMany.mock.calls[0][0];
    expect(args.where.createdAt).toEqual({ gte: new Date(`${FIRST_WEEK}T00:00:00Z`), lt: new Date(`${CURRENT_WEEK}T00:00:00Z`) });
    expect(args.select).toEqual({ userId: true, rating: true, createdAt: true });
    expect(args.where.user).toMatchObject({ universityId: 'uni-1', role: 'STUDENT' });
  });

  it('hides a week with 9 students and shows one with 10', async () => {
    const s = ids(30);
    mock(usersOf(s), [...checkinsFor(s.slice(0, 9), 0, 4), ...checkinsFor(s.slice(0, 10), 1, 4)]);
    const weeks = (await get()).body.moodTrend.weeks;
    expect(weeks[0]).toEqual({ weekStart: FIRST_WEEK, hidden: true, students: null, averageRating: null, bands: null });
    expect(weeks[1].hidden).toBe(false);
    expect(weeks[1].students).toBe(10);
    expect(weeks[1].averageRating).toBe(4);
    expect(weeks[2].hidden).toBe(true); // no check-ins at all
  });

  it("averages each student's week first, then rounds the average to 0.5 and shares to 5%", async () => {
    const s = ids(20);
    // 10 students average 4.5 over the week (4 and 5), 10 average 2 -> campus 3.25 -> 3.5 (nearest 0.5: 3.0 or 3.5; 3.25 rounds up).
    const rows: C[] = [
      ...s.slice(0, 10).flatMap((userId) => [
        { userId, rating: 4, createdAt: weekDate(3, 0) },
        { userId, rating: 5, createdAt: weekDate(3, 1) },
      ]),
      // One student checking in five times weighs no more than one checking in once.
      ...s.slice(10).flatMap((userId, i) => Array.from({ length: i === 0 ? 5 : 1 }, (_, d) => ({ userId, rating: 2, createdAt: weekDate(3, d) }))),
    ];
    mock(usersOf(s), rows);
    const w = (await get()).body.moodTrend.weeks[3];
    expect(w.students).toBe(20);
    expect(w.averageRating).toBe(3.5);
    expect(w.bands).toEqual([
      { id: 'low', share: 50 },
      { id: 'okay', share: null }, // empty band: nothing to show, nothing to derive
      { id: 'good', share: 50 },
    ]);
  });

  it('hides a band with 9 students and folds the smallest shown band so it cannot be derived', async () => {
    const s = ids(40);
    // low 9, okay 12, good 19: low hidden alone would be total - okay - good, so okay is hidden too.
    mock(usersOf(s), checkinsFor(s.slice(0, 40), 5, (i) => (i < 9 ? 1 : i < 21 ? 3 : 5)));
    const w = (await get()).body.moodTrend.weeks[5];
    expect(w.bands).toEqual([
      { id: 'low', share: null },
      { id: 'okay', share: null },
      { id: 'good', share: 50 },
    ]);
  });

  it('a check-in today, or in the current week, changes no shown figure', async () => {
    const s = ids(25);
    const base = [...checkinsFor(s.slice(0, 12), 10, 2), ...checkinsFor(s.slice(0, 15), 11, 4)];
    mock(usersOf(s), base);
    const before = (await get()).body.moodTrend;
    mock(usersOf(s), [...base, ...s.map((userId) => ({ userId, rating: 5, createdAt: new Date('2026-12-23T08:00:00Z') }))]);
    expect((await get()).body.moodTrend).toEqual(before);
  });

  it('ignores ratings outside 1-5 and check-ins of students from other universities', async () => {
    const s = ids(10);
    mock(usersOf(s), [...checkinsFor(s, 2, 3), { userId: 's0', rating: 99, createdAt: weekDate(2, 1) }, ...checkinsFor(ids(5, 'x'), 2, 1)]);
    const w = (await get()).body.moodTrend.weeks[2];
    expect(w.students).toBe(10);
    expect(w.averageRating).toBe(3);
  });

  it('has nothing per student: no ids, no ratings list', async () => {
    const s = ids(12);
    mock(usersOf(s), checkinsFor(s, 0, 4));
    const text = JSON.stringify((await get()).body.moodTrend);
    expect(text).not.toMatch(/"s\d+"|userId|rating"/);
  });
});

describe('group view: one dimension at a time', () => {
  it('accepts yearOfStudy or faculty, and refuses anything else or both at once', async () => {
    mock(usersOf(ids(12)), []);
    expect((await get('?groupBy=yearOfStudy')).status).toBe(200);
    expect((await get('?groupBy=faculty')).status).toBe(200);
    for (const q of ['?groupBy=yearOfStudy&groupBy=faculty', '?groupBy=email', '?groupBy=', '?groupBy=Faculty', '?groupBy=yearOfStudy,faculty']) {
      const res = await get(q);
      expect(res.status, q).toBe(400);
    }
  });

  it('reads the group field only when asked, and only that one', async () => {
    mock(usersOf(ids(12)), []);
    await get();
    expect(db.user.findMany.mock.calls[0][0].select).toEqual({ id: true });
    db.user.findMany.mockClear();
    await get('?groupBy=faculty');
    expect(db.user.findMany.mock.calls[0][0].select).toEqual({ id: true, faculty: true });
  });

  it('puts PREFER_NOT and no answer in one "not given" group, hidden like any other', async () => {
    const s = ids(40);
    const users = usersOf(s, (_, i) => ({ yearOfStudy: i < 15 ? 'FIRST' : i < 30 ? 'SECOND' : i < 35 ? 'PREFER_NOT' : null }));
    mock(users, []);
    const g = (await get('?groupBy=yearOfStudy')).body.groups;
    expect(g.dimension).toBe('yearOfStudy');
    expect(g.items.map((x: any) => x.key)).toEqual(['FIRST', 'SECOND', 'THIRD', 'FOURTH_PLUS', 'POSTGRADUATE', 'NOT_GIVEN']);
    const by = Object.fromEntries(g.items.map((x: any) => [x.key, x]));
    expect(by.NOT_GIVEN).toMatchObject({ hidden: false, students: 10 });
    expect(by.FIRST).toMatchObject({ hidden: false, students: 15 });
    expect(by.THIRD).toMatchObject({ hidden: true, students: null });
  });

  it('folds a shown group when the hidden groups together are 1-9 students', async () => {
    const s = ids(37);
    // FIRST 15, SECOND 12, THIRD 4, NOT_GIVEN 6: THIRD + NOT_GIVEN = 10, fine.  FIRST 15, SECOND 12, THIRD 4, rest 6 -> 10 hidden: shown.
    // Now make the hidden part 4 only: FIRST 21, SECOND 12, THIRD 4, NOT_GIVEN 0.
    const users = usersOf(s, (_, i) => ({ yearOfStudy: i < 21 ? 'FIRST' : i < 33 ? 'SECOND' : 'THIRD' }));
    mock(users, []);
    const by = Object.fromEntries((await get('?groupBy=yearOfStudy')).body.groups.items.map((x: any) => [x.key, x]));
    expect(by.THIRD.hidden).toBe(true);
    expect(by.SECOND.hidden).toBe(true); // folded: total - FIRST would otherwise be THIRD's 4
    expect(by.FIRST).toMatchObject({ hidden: false, students: 20 });
  });

  it('a withheld group has no mood or assessment figures at all', async () => {
    const s = ids(30);
    const users = usersOf(s, (_, i) => ({ faculty: i < 20 ? 'LAW' : i < 25 ? 'BUSINESS' : 'SCIENCES' }));
    mock(users, checkinsFor(s, 4, 3), s.map((userId) => ({ userId, quizId: 'q1', overallScore: 20 })));
    const by = Object.fromEntries((await get('?groupBy=faculty')).body.groups.items.map((x: any) => [x.key, x]));
    expect(by.BUSINESS.hidden).toBe(true);
    expect(by.BUSINESS.moodTrend.every((w: any) => w.hidden && w.averageRating === null)).toBe(true);
    expect(by.BUSINESS.quizMetrics).toEqual([{ quizId: 'q1', title: 'Stress Check', totalSubmissions: null, averageScore: null }]);
  });

  it('the campus figures are the same with or without a group view', async () => {
    const s = ids(60);
    const users = usersOf(s, (_, i) => ({ faculty: ['LAW', 'BUSINESS', 'SCIENCES'][i % 3] }));
    const rows = [...checkinsFor(s, 1, (i) => 1 + (i % 5)), ...checkinsFor(s.slice(0, 33), 2, 4)];
    mock(users, rows, s.map((userId, i) => ({ userId, quizId: 'q1', overallScore: i % 40 })));
    const plain = (await get()).body;
    const grouped = (await get('?groupBy=faculty')).body;
    const { groups, ...rest } = grouped;
    expect(groups).toBeDefined();
    expect(rest).toEqual(plain);
  });

  it('assessment figures per group are shown only for quizzes the campus view lists', async () => {
    const s = ids(40);
    const users = usersOf(s, (_, i) => ({ faculty: i < 20 ? 'LAW' : 'SCIENCES' }));
    // q-small (9 students) is left out; q2 (12 other students) is folded in with it, as on the campus view.
    const results = [
      ...s.map((userId) => ({ userId, quizId: 'q1', overallScore: 10 })),
      ...s.slice(0, 9).map((userId) => ({ userId, quizId: 'q-small', overallScore: 30 })),
      ...s.slice(20, 32).map((userId) => ({ userId, quizId: 'q2', overallScore: 30 })),
    ];
    mock(users, [], results);
    const body = (await get('?groupBy=faculty')).body;
    expect(body.quizMetrics.map((q: any) => q.quizId)).toEqual(['q1']);
    for (const g of body.groups.items) expect(g.quizMetrics.map((q: any) => q.quizId)).toEqual(['q1']);
    const law = body.groups.items.find((g: any) => g.key === 'LAW');
    expect(law.quizMetrics[0]).toEqual({ quizId: 'q1', title: 'Stress Check', totalSubmissions: 20, averageScore: 10 });
  });
});

/* ----------------------------------------------------------------------------
   The attacker. Random campuses; for every week, band, group and quiz, compute the true sets
   behind each published cell and check what subtraction can reveal.
   ------------------------------------------------------------------------- */

function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}
const bandOf = (mean: number) => (mean < 2.5 ? 'low' : mean < 3.5 ? 'okay' : 'good');
const remainderOk = (total: Set<string>, shownParts: Set<string>[]) => {
  const covered = new Set(shownParts.flatMap((p) => [...p]));
  const rest = [...total].filter((u) => !covered.has(u)).length;
  return rest === 0 || rest >= MIN_COHORT_SIZE;
};

describe('attacker-style differencing (property)', () => {
  for (const dimension of ['yearOfStudy', 'faculty'] as const) {
    it(`no remainder under 10 across campus vs ${dimension} groups, bands, weeks and quizzes`, async () => {
      const values = dimension === 'yearOfStudy'
        ? ['FIRST', 'SECOND', 'THIRD', 'FOURTH_PLUS', 'POSTGRADUATE', 'PREFER_NOT', null]
        : ['ARTS_HUMANITIES', 'BUSINESS', 'ENGINEERING_TECH', 'HEALTH_MEDICINE', 'LAW', 'SCIENCES', 'SOCIAL_SCIENCES', 'OTHER', 'PREFER_NOT', null];
      for (let seed = 1; seed <= 40; seed++) {
        const r = rng(seed * 7919 + (dimension === 'faculty' ? 1 : 0));
        const n = 15 + Math.floor(r() * 90);
        const s = ids(n);
        // Skewed groups, so some are small and some large.
        const users = usersOf(s, () => ({ [dimension]: values[Math.min(values.length - 1, Math.floor(r() * r() * values.length * 1.3))] }));
        const checkins: C[] = [];
        for (let w = 0; w < MOOD_WEEKS; w++) {
          const share = r();
          for (const userId of s) {
            if (r() > share) continue;
            const k = 1 + Math.floor(r() * 3);
            for (let j = 0; j < k; j++) checkins.push({ userId, rating: 1 + Math.floor(r() * 5), createdAt: weekDate(w, Math.floor(r() * 7), 1 + Math.floor(r() * 22)) });
          }
        }
        const results: Q[] = s.filter(() => r() < 0.8).map((userId) => ({ userId, quizId: 'q1', overallScore: Math.floor(r() * 40) }));
        mock(users, checkins, results);
        const res = await get(`?groupBy=${dimension}`);
        expect(res.status).toBe(200);
        const body = res.body;

        // Truth.
        const groupOf = new Map(users.map((u) => {
          const v = (u as any)[dimension];
          return [u.id, v && v !== 'PREFER_NOT' ? v : 'NOT_GIVEN'];
        }));
        const items = body.groups.items as any[];
        const shownGroups = items.filter((g) => !g.hidden).map((g) => g.key);
        const membersOf = (key: string, pool: Iterable<string>) => new Set([...pool].filter((u) => groupOf.get(u) === key));

        // 1. Group sizes against the campus total.
        expect(remainderOk(new Set(s), shownGroups.map((k) => membersOf(k, s))), `seed ${seed} sizes`).toBe(true);
        for (const k of shownGroups) expect(membersOf(k, s).size).toBeGreaterThanOrEqual(MIN_COHORT_SIZE);

        // 2. Weeks.
        const weekly = new Map<string, Map<string, number[]>>();
        for (const c of checkins) {
          const d = c.createdAt;
          const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7))).toISOString().slice(0, 10);
          const m = weekly.get(mon) || new Map<string, number[]>();
          m.set(c.userId, [...(m.get(c.userId) || []), c.rating]);
          weekly.set(mon, m);
        }
        body.moodTrend.weeks.forEach((cw: any, wi: number) => {
          const m = weekly.get(cw.weekStart) || new Map<string, number[]>();
          const everyone = new Set(m.keys());
          const band = (u: string) => bandOf(m.get(u)!.reduce((a, b) => a + b, 0) / m.get(u)!.length);
          const inBand = (pool: Set<string>, b: string) => new Set([...pool].filter((u) => band(u) === b));
          if (!cw.hidden) {
            expect(everyone.size).toBeGreaterThanOrEqual(MIN_COHORT_SIZE);
            const shownBands = cw.bands.filter((b: any) => b.share !== null).map((b: any) => b.id);
            for (const b of shownBands) expect(inBand(everyone, b).size, `seed ${seed} campus band`).toBeGreaterThanOrEqual(MIN_COHORT_SIZE);
            expect(remainderOk(everyone, shownBands.map((b: string) => inBand(everyone, b))), `seed ${seed} campus bands`).toBe(true);
          }
          // Group weeks against the campus week (filter vs no filter).
          const shownGroupWeeks = items.filter((g) => !g.moodTrend[wi].hidden);
          for (const g of shownGroupWeeks) {
            expect(cw.hidden).toBe(false);
            expect(membersOf(g.key, everyone).size, `seed ${seed} group week`).toBeGreaterThanOrEqual(MIN_COHORT_SIZE);
          }
          // A hidden campus week publishes no total to subtract from, and no group week either.
          if (cw.hidden) expect(shownGroupWeeks).toEqual([]);
          else expect(remainderOk(everyone, shownGroupWeeks.map((g) => membersOf(g.key, everyone))), `seed ${seed} week ${wi} groups`).toBe(true);
          // Band shares are published for the campus only: a groups x bands table would let row and
          // column remainders be combined into a group under 10.
          for (const g of items) expect(g.moodTrend[wi].bands, `seed ${seed} group bands`).toBeNull();
        });

        // 3. Quizzes: campus quiz minus the groups' shown quiz cells.
        for (const q of body.quizMetrics) {
          const takers = new Set(results.filter((x) => x.quizId === q.quizId).map((x) => x.userId));
          const shownParts = items
            .filter((g) => g.quizMetrics.find((x: any) => x.quizId === q.quizId)?.averageScore !== null)
            .map((g) => membersOf(g.key, takers));
          for (const p of shownParts) expect(p.size).toBeGreaterThanOrEqual(MIN_COHORT_SIZE);
          expect(remainderOk(takers, shownParts), `seed ${seed} quiz`).toBe(true);
        }

        // 4. Adjacent weeks: weeks never overlap and are never merged, so no week is the
        //    difference of two published buckets.
        const starts = body.moodTrend.weeks.map((w: any) => Date.parse(w.weekStart));
        starts.slice(1).forEach((t: number, i: number) => expect(t - starts[i]).toBe(7 * DAY));
      }
    });
  }

  it('the two dimensions are never combined: one request answers one dimension', async () => {
    const s = ids(30);
    mock(usersOf(s, (_, i) => ({ yearOfStudy: 'FIRST', faculty: i < 15 ? 'LAW' : 'SCIENCES' })), []);
    const body = (await get('?groupBy=faculty')).body;
    expect(body.groups.dimension).toBe('faculty');
    expect(JSON.stringify(body)).not.toContain('FIRST');
    expect(db.user.findMany.mock.calls[0][0].select).not.toHaveProperty('yearOfStudy');
  });
});
