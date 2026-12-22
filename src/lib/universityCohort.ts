/**
 * k = 10 building blocks for everything shown to a university (routes/university.ts).
 *
 * Product rule: nothing shown to a university may describe fewer than 10 students.
 * Below this a university admin could work out an individual student's results from
 * the distribution (e.g. one participant means the distribution IS that student's
 * result). Every number in a response is either a count of at least this many
 * distinct students, or is withheld.
 *
 * This file holds no student fields: groups arrive as opaque keys. Which user field a
 * group comes from is decided in routes/university.ts (the only route file that reads one).
 */

export const MIN_COHORT_SIZE = 10;

// Anti-differencing. Shown counts, averages and percentages are rounded to the
// nearest ROUND_TO, and figures are computed only from data that existed before
// the start of the current UTC day, so they change at most once a day. Without
// this, a university admin could refresh before and after one student's
// submission and read that student's score off the change in the average.
export const ROUND_TO = 5;
export const roundTo5 = (n: number): number => Math.round(n / ROUND_TO) * ROUND_TO;
/** A shown head count: rounded, and withheld (null) if the rounded value is under the minimum. */
export const shownCount = (n: number): number | null => {
  const r = roundTo5(n);
  return r < MIN_COHORT_SIZE ? null : r;
};

/** Start of the current UTC day: the cut-off for "updated daily" figures. */
export function startOfUtcDay(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** Monday (UTC) of the week containing the date, as YYYY-MM-DD. */
export function weekStart(d: Date): string {
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
  return m.toISOString().slice(0, 10);
}

/**
 * Splits cells (each a set of distinct student ids) into shown and hidden so that:
 *  - every shown cell has at least MIN_COHORT_SIZE distinct students, and
 *  - the hidden cells together are either empty or have at least MIN_COHORT_SIZE
 *    distinct students.
 * The second rule is complementary suppression: a hidden remainder is derivable by
 * subtracting the shown cells from a total, so it must be big enough to be shown too.
 * When the remainder is too small, the smallest shown cell is folded into it.
 * `forced` marks cells that must be hidden whatever their size (a hidden group, for example);
 * they count towards the hidden remainder like any other hidden cell.
 */
export function partitionCells<T extends { students: Set<string> }>(
  cells: T[],
  forced: (c: T) => boolean = () => false
): { shown: T[]; hidden: T[] } {
  const shown = cells
    .filter((c) => !forced(c) && c.students.size >= MIN_COHORT_SIZE)
    .sort((a, b) => b.students.size - a.students.size);
  const hidden = cells.filter((c) => !shown.includes(c));
  const unionSize = () => new Set(hidden.flatMap((c) => [...c.students])).size;
  for (let u = unionSize(); u > 0 && u < MIN_COHORT_SIZE && shown.length > 0; u = unionSize()) {
    hidden.push(shown.pop()!);
  }
  return { shown, hidden };
}

/* ----------------------------------------------------------------------------
   Campus mood trends (daily check-ins, 1-5)
   ------------------------------------------------------------------------- */

/** How many complete weeks the trend covers, ending with the last full week before today. */
export const MOOD_WEEKS = 12;

/**
 * Bands of a student's average rating for the week. Three, not five, so cells stay large.
 * Labels use the student app's words (Awful, Down, Okay, Good, Great).
 */
export const MOOD_BANDS = [
  { id: 'low', label: 'Mostly low (Awful or Down)' },
  { id: 'okay', label: 'Mostly okay' },
  { id: 'good', label: 'Mostly good (Good or Great)' },
] as const;
export type MoodBandId = (typeof MOOD_BANDS)[number]['id'];
export function moodBandFor(mean: number): MoodBandId {
  if (mean < 2.5) return 'low';
  if (mean < 3.5) return 'okay';
  return 'good';
}

/**
 * The average rating is rounded to the nearest 0.5: on the 1-5 scale that is the same
 * coarseness (an eighth of the range) as rounding a 0-40 score to 5, like the other averages.
 */
export const roundToHalf = (n: number): number => Math.round(n * 2) / 2;

export interface CheckinRow {
  userId: string;
  rating: number;
  at: Date;
}

export interface MoodWeek {
  weekStart: string;
  /** True when this week (or this group's week) is withheld. Every figure below is then null. */
  hidden: boolean;
  students: number | null;
  averageRating: number | null;
  /** Share of the week's students in each band, in percent; null when that band is withheld. */
  bands: { id: MoodBandId; share: number | null }[] | null;
}

/**
 * The weeks the trend covers: MOOD_WEEKS complete weeks (Monday to Sunday, UTC) ending before
 * the week that contains the cut-off. Only complete weeks: a week's figures are fixed once it
 * is shown, so they cannot be compared from one day to the next.
 */
export function moodWindow(cutoff: Date): { from: Date; to: Date; weeks: string[] } {
  const to = new Date(`${weekStart(cutoff)}T00:00:00Z`);
  const from = new Date(to.getTime() - MOOD_WEEKS * 7 * 86_400_000);
  const weeks = Array.from({ length: MOOD_WEEKS }, (_, i) =>
    new Date(from.getTime() + i * 7 * 86_400_000).toISOString().slice(0, 10)
  );
  return { from, to, weeks };
}

/** Each student's average rating per week. Ratings outside 1-5 and rows outside the window are ignored. */
function weeklyMeans(rows: CheckinRow[], window: { from: Date; to: Date }): Map<string, Map<string, number>> {
  const sums = new Map<string, Map<string, { sum: number; n: number }>>();
  for (const r of rows) {
    if (!(r.at >= window.from && r.at < window.to)) continue;
    if (!Number.isInteger(r.rating) || r.rating < 1 || r.rating > 5) continue;
    const w = weekStart(r.at);
    const byUser = sums.get(w) || new Map<string, { sum: number; n: number }>();
    const s = byUser.get(r.userId) || { sum: 0, n: 0 };
    s.sum += r.rating;
    s.n += 1;
    byUser.set(r.userId, s);
    sums.set(w, byUser);
  }
  const means = new Map<string, Map<string, number>>();
  for (const [w, byUser] of sums) means.set(w, new Map([...byUser].map(([u, s]) => [u, s.sum / s.n])));
  return means;
}

const hiddenWeek = (w: string): MoodWeek => ({ weekStart: w, hidden: true, students: null, averageRating: null, bands: null });

type BandCell = { id: MoodBandId; students: Set<string> };

function bandCells(means: Map<string, number>, members: Set<string>): BandCell[] {
  const cells = MOOD_BANDS.map((b) => ({ id: b.id as MoodBandId, students: new Set<string>() }));
  for (const u of members) cells.find((c) => c.id === moodBandFor(means.get(u)!))!.students.add(u);
  return cells;
}

function shownWeek(w: string, means: Map<string, number>, members: Set<string>, hiddenBands: Set<MoodBandId>, cells: BandCell[]): MoodWeek {
  const total = members.size;
  const avg = [...members].reduce((s, u) => s + means.get(u)!, 0) / total;
  return {
    weekStart: w,
    hidden: false,
    students: shownCount(total),
    averageRating: roundToHalf(avg),
    bands: cells.map((c) => ({ id: c.id, share: hiddenBands.has(c.id) ? null : roundTo5((c.students.size / total) * 100) })),
  };
}

export interface GroupSpec {
  /** Every group, in display order, including the "not given" group. */
  keys: string[];
  /** Group of each student (every affiliated student has exactly one). */
  of: Map<string, string>;
  /** Groups withheld as a whole (from groupSizes): everything about them is hidden. */
  hidden: Set<string>;
}

/**
 * Weekly campus mood, and optionally the same split by one group dimension.
 *
 * Suppression, for every week:
 *  - the campus week is shown only with at least 10 students; its bands go through
 *    partitionCells (a hidden band's remainder is 0 or at least 10);
 *  - group weeks: partitionCells across all groups of the dimension (a withheld group is forced
 *    hidden), so the campus week minus the shown groups is 0 or at least 10 students, and the
 *    campus average minus the shown groups' averages describes those 10 or more together;
 *  - a group week shows its students and average only, never band shares. Band shares per group
 *    would make a table (groups x bands) whose row and column totals are both published, and a
 *    column remainder minus a group's one hidden band can then isolate fewer than 10 students
 *    even when every row and column passes on its own. So bands are shown for the campus only.
 * Nothing is merged across weeks, so neighbouring weeks give nothing to subtract.
 */
export function moodTrend(rows: CheckinRow[], cutoff: Date, groups?: GroupSpec): { weeks: MoodWeek[]; byGroup: Map<string, MoodWeek[]> } {
  const window = moodWindow(cutoff);
  const means = weeklyMeans(rows, window);
  const weeks: MoodWeek[] = [];
  const byGroup = new Map<string, MoodWeek[]>((groups?.keys ?? []).map((k) => [k, []]));

  for (const w of window.weeks) {
    const m = means.get(w) || new Map<string, number>();
    const everyone = new Set(m.keys());
    const campusHidden = everyone.size < MIN_COHORT_SIZE;
    if (campusHidden) {
      weeks.push(hiddenWeek(w));
    } else {
      const cells = bandCells(m, everyone);
      const hiddenBands = new Set(partitionCells(cells).hidden.map((c) => c.id));
      weeks.push(shownWeek(w, m, everyone, hiddenBands, cells));
    }
    if (!groups) continue;

    const groupCells = groups.keys.map((key) => ({ key, students: new Set([...everyone].filter((u) => groups.of.get(u) === key)) }));
    const { shown } = partitionCells(groupCells, (c) => campusHidden || groups.hidden.has(c.key));
    const shownKeys = new Set(shown.map((c) => c.key));
    for (const c of groupCells) {
      if (!shownKeys.has(c.key)) {
        byGroup.get(c.key)!.push(hiddenWeek(w));
        continue;
      }
      // Students and average only: no band shares per group (see the comment above).
      const avg = [...c.students].reduce((sum, u) => sum + m.get(u)!, 0) / c.students.size;
      byGroup.get(c.key)!.push({ weekStart: w, hidden: false, students: shownCount(c.students.size), averageRating: roundToHalf(avg), bands: null });
    }
  }
  return { weeks, byGroup };
}

/**
 * Group sizes: partitionCells across all groups, against the published campus total.
 * Returns the shown size per group (null = withheld) and the set of withheld groups.
 */
export function groupSizes(studentIds: string[], groups: Omit<GroupSpec, 'hidden'>): { sizes: Map<string, number | null>; hidden: Set<string> } {
  const cells = groups.keys.map((key) => ({ key, students: new Set(studentIds.filter((u) => groups.of.get(u) === key)) }));
  const { shown } = partitionCells(cells);
  const shownKeys = new Set(shown.map((c) => c.key));
  return {
    sizes: new Map(cells.map((c) => [c.key, shownKeys.has(c.key) ? shownCount(c.students.size) : null])),
    hidden: new Set(cells.filter((c) => !shownKeys.has(c.key)).map((c) => c.key)),
  };
}

export interface ResultRow {
  userId: string;
  quizId: string;
  overallScore: number;
}

/**
 * Per-group assessment figures for the quizzes the campus view lists. For each quiz,
 * partitionCells across all groups (withheld groups forced hidden), so the campus figure minus
 * the shown groups always covers 0 or at least 10 students.
 */
export function groupQuizMetrics(
  results: ResultRow[],
  listedQuizIds: string[],
  groups: GroupSpec
): Map<string, { quizId: string; totalSubmissions: number | null; averageScore: number | null }[]> {
  const out = new Map<string, { quizId: string; totalSubmissions: number | null; averageScore: number | null }[]>(groups.keys.map((k) => [k, []]));
  for (const quizId of listedQuizIds) {
    const rows = results.filter((r) => r.quizId === quizId);
    const cells = groups.keys.map((key) => {
      const mine = rows.filter((r) => groups.of.get(r.userId) === key);
      return { key, students: new Set(mine.map((r) => r.userId)), scores: mine.map((r) => r.overallScore) };
    });
    const { shown } = partitionCells(cells, (c) => groups.hidden.has(c.key));
    const shownKeys = new Set(shown.map((c) => c.key));
    for (const c of cells) {
      out.get(c.key)!.push(
        shownKeys.has(c.key)
          ? { quizId, totalSubmissions: roundTo5(c.scores.length), averageScore: roundTo5(c.scores.reduce((s, v) => s + v, 0) / c.scores.length) }
          : { quizId, totalSubmissions: null, averageScore: null }
      );
    }
  }
  return out;
}
