import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { authenticateJWT, authorizeRoles } from '../utils/jwt';
import { severityBandForResult, storedMaxScore } from '../lib/quizScoring';
import {
  MIN_COHORT_SIZE,
  MOOD_BANDS,
  groupQuizMetrics,
  groupSizes,
  moodTrend,
  partitionCells,
  roundTo5,
  shownCount,
  startOfUtcDay,
  weekStart,
  type GroupSpec,
  type MoodWeek,
  moodWindow as moodWindowFor,
} from '../lib/universityCohort';
import { YEAR_OF_STUDY } from '../lib/studyDetails';
import { hasCurrentConsent, recordConsent } from '../lib/consent';
import { POLICY_VERSIONS } from '../lib/policyVersions';

// The k=10 rule and its helpers live in lib/universityCohort.ts (MIN_COHORT_SIZE = 10,
// rounding, daily cut-off, complementary suppression in partitionCells), so the campus view,
// the mood trends and the group views all apply the same rules.
const OTHER_LABEL = 'Other (grouped to protect privacy)';

/**
 * The only group dimension a university can see: year of study. Faculty is stored for the
 * student but is never used in any university output. With two partitions of the same students
 * (year and faculty), subtracting one view from the other isolates groups of 1-9, sometimes a
 * single student, in weekly sums, counts, group sizes and quiz cells (#111 review). Suppression
 * inside one partition cannot stop that, so a second dimension must never be added here.
 * `universityMoodTrends.test.ts` checks that no second dimension exists.
 *
 * Known limit: a student who changes their year moves between groups for the past weeks too
 * (groups use the current year), so comparing answers from before and after such a change can
 * shift a past week of two groups by one student. Rounding (averages to 0.5) blurs this.
 */
const GROUP_DIMENSIONS = {
  yearOfStudy: [...YEAR_OF_STUDY],
} as const;
type GroupDimension = keyof typeof GROUP_DIMENSIONS;
/** PREFER_NOT and "not given" form one group, suppressed like any other. */
const NOT_GIVEN = 'NOT_GIVEN';

function parseGroupBy(q: unknown): { ok: true; value: GroupDimension | null } | { ok: false } {
  if (q === undefined) return { ok: true, value: null };
  if (typeof q !== 'string') return { ok: false }; // repeated (?groupBy=a&groupBy=b) or nested
  if (q === 'yearOfStudy') return { ok: true, value: q };
  return { ok: false };
}

const router = Router();

/**
 * GET /api/university/metrics
 *
 * Protected by specialized university authentication roles.
 * Fetches the host user's University identity profile constraints,
 * joins related student identity parameters anonymously,
 * compiles cluster scoring averages,
 * and restricts row reads to avoid data exposure.
 */
router.get(
  '/metrics',
  authenticateJWT,
  authorizeRoles('UNIVERSITY', 'ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user?.sub;
      const universityId = req.user?.universityId;

      if (!userId) {
        res.status(401).json({ error: 'User ID missing from token' });
        return;
      }

      if (!universityId) {
        res.status(403).json({ error: 'No university affiliation found on this account' });
        return;
      }

      // ?groupBy=yearOfStudy is the only group view (see GROUP_DIMENSIONS).
      const groupByParsed = parseGroupBy(req.query.groupBy);
      if (!groupByParsed.ok) {
        res.status(400).json({ error: 'groupBy must be yearOfStudy' });
        return;
      }
      const groupBy = groupByParsed.value;

      // Verify the university exists and fetch profile constraints
      const university = await prisma.university.findUnique({
        where: { id: universityId },
        select: { id: true, name: true, domain: true, verified: true },
      });

      if (!university) {
        res.status(404).json({ error: 'University profile not found' });
        return;
      }

      // Figures are as of the start of today (UTC): today's sign-ups and
      // submissions appear tomorrow, so the numbers do not move during the day.
      const cutoff = startOfUtcDay();
      const asOf = cutoff.toISOString();

      // Fetch all student users affiliated with this university (identity parameters)
      // The group field is selected only when a dimension is asked for (it is omitted from user
      // queries by default, lib/prisma.ts) and is used only to build groups of 10 or more below.
      const affiliatedStudentIds: { id: string; yearOfStudy?: string | null }[] = await prisma.user.findMany({
        where: {
          universityId,
          role: 'STUDENT',
          createdAt: { lt: cutoff },
        },
        select: groupBy === 'yearOfStudy' ? { id: true, yearOfStudy: true } : { id: true },
      });

      const studentIds = affiliatedStudentIds.map((u) => u.id);
      const totalStudents = studentIds.length;

      // Groups for the chosen dimension: every listed value except PREFER_NOT, then "not given".
      let groupSpec: GroupSpec | null = null;
      let groupSizeById: Map<string, number | null> = new Map();
      if (groupBy) {
        const keys = [...GROUP_DIMENSIONS[groupBy].filter((k) => k !== 'PREFER_NOT'), NOT_GIVEN];
        const of = new Map<string, string>();
        for (const u of affiliatedStudentIds) {
          const v = u[groupBy];
          of.set(u.id, typeof v === 'string' && v !== 'PREFER_NOT' && keys.includes(v) ? v : NOT_GIVEN);
        }
        const sizes = groupSizes(studentIds, { keys, of });
        groupSpec = { keys, of, hidden: sizes.hidden };
        groupSizeById = sizes.sizes;
      }

      // Campus mood: complete weeks of daily check-ins (rating only; check-ins hold no text).
      const studentSet = new Set(studentIds);
      const { from: moodFrom, to: moodTo } = moodWindowFor(cutoff);
      const checkins = totalStudents === 0 ? [] : (await prisma.dailyCheckin.findMany({
        where: {
          createdAt: { gte: moodFrom, lt: moodTo },
          user: { universityId, role: 'STUDENT', createdAt: { lt: cutoff } },
        },
        select: { userId: true, rating: true, createdAt: true },
      })) ?? [];
      const mood = moodTrend(
        checkins.filter((c) => studentSet.has(c.userId)).map((c) => ({ userId: c.userId, rating: c.rating, at: c.createdAt })),
        cutoff,
        groupSpec ?? undefined
      );
      const moodPayload = { scale: { min: 1, max: 5 }, bands: MOOD_BANDS.map((b) => ({ id: b.id, label: b.label })), weeks: mood.weeks };
      /** The group view, built once the campus figures are known (quiz metrics need the listed quizzes). */
      const groupsPayload = (listedQuizIds: string[], quizRows: { userId: string; quizId: string; overallScore: number }[], titles: Map<string, string>) => {
        if (!groupBy || !groupSpec) return undefined;
        const quiz = groupQuizMetrics(quizRows, listedQuizIds, groupSpec);
        return {
          dimension: groupBy,
          notGivenKey: NOT_GIVEN,
          items: groupSpec.keys.map((key) => ({
            key,
            hidden: groupSpec!.hidden.has(key),
            students: groupSizeById.get(key) ?? null,
            quizMetrics: (quiz.get(key) ?? []).map((q) => ({ ...q, title: titles.get(q.quizId) ?? '' })),
            moodTrend: mood.byGroup.get(key) ?? ([] as MoodWeek[]),
          })),
        };
      };

      if (totalStudents === 0) {
        res.status(200).json({
          university: {
            id: university.id,
            name: university.name,
            domain: university.domain,
          },
          suppressed: true,
          minCohortSize: MIN_COHORT_SIZE,
          asOf,
          updateFrequency: 'daily',
          totalStudents: 0,
          participatingStudents: 0,
          participationRate: 0,
          totalSubmissions: 0,
          clusterAverage: 0,
          classificationDistribution: [],
          quizMetrics: [],
          submissionTrend: [],
          moodTrend: moodPayload,
          ...(groupBy ? { groups: groupsPayload([], [], new Map()) } : {}),
        });
        return;
      }

      // Restrict row reads to only students affiliated with this university
      // Only the columns used below: never `classification`, which holds the student's
      // answers and AI feedback (kilobytes per row, and not for this view).
      const fetched = await prisma.quizResult.findMany({
        // The same students as studentIds above, as a join rather than an IN list of every id.
        where: {
          completedAt: { lt: cutoff },
          user: { universityId, role: 'STUDENT', createdAt: { lt: cutoff } },
        },
        select: {
          userId: true,
          quizId: true,
          overallScore: true,
          completedAt: true,
          quiz: {
            select: {
              id: true,
              title: true,
              category: true,
              maxScore: true,
            },
          },
        },
        orderBy: { completedAt: 'asc' },
      });
      // Belt and braces: nothing from today, whatever the query returned. The Emotional
      // check-in is measured on the scoring code's scale (30), not the Quiz row's (storedMaxScore).
      const results = fetched
        .filter((r) => r.completedAt < cutoff)
        .map((r) => ({ ...r, quiz: { ...r.quiz, maxScore: storedMaxScore(r.quiz) } }));

      const totalSubmissions = results.length;

      // Compile cluster scoring averages (anonymous: no student identity exposed)
      const clusterAverage = totalSubmissions > 0
        ? roundTo5(results.reduce((sum, r) => sum + r.overallScore, 0) / totalSubmissions)
        : 0;

      // Distinct participants. Everything below is gated on this reaching the minimum.
      const participatingStudentIds = new Set(results.map((r) => r.userId));
      const suppressed = participatingStudentIds.size < MIN_COHORT_SIZE;

      // Per-quiz cluster metrics (anonymous aggregates only)
      const quizMap: Record<string, { quizId: string; title: string; category: string; maxScore: number; scores: number[]; students: Set<string> }> = {};
      for (const r of results) {
        if (!quizMap[r.quizId]) {
          quizMap[r.quizId] = {
            quizId: r.quizId,
            title: r.quiz.title,
            category: r.quiz.category,
            maxScore: r.quiz.maxScore,
            scores: [],
            students: new Set<string>(),
          };
        }
        quizMap[r.quizId].scores.push(r.overallScore);
        quizMap[r.quizId].students.add(r.userId);
      }

      // A quiz taken by fewer than the minimum distinct students is left out, and the
      // omitted quizzes together also cover at least the minimum (or none), so
      // totalSubmissions minus the listed quizzes cannot expose a small group.
      const listedQuizzes = partitionCells(Object.values(quizMap)).shown;
      const listedIds = new Set(listedQuizzes.map((q) => q.quizId));

      // Classification distribution. The label is derived from score and quiz here,
      // never read from QuizResult.classification: that column holds client-supplied
      // text plus the student's answers and AI feedback.
      //
      // Only instruments with a severity scale and a known direction are banded
      // (severityBandForResult: the two check-ins). Every other result still counts in
      // the participation figures and quizMetrics, but has no band: banding a quiz the
      // server always scores 100 against a seed maximum of 8 put it in the heaviest band.
      //
      // Cells are per quiz and band, and suppression runs per quiz, because each listed
      // quiz's total is published: total minus that quiz's shown bands must never be a
      // group under the minimum. So:
      //  - a listed quiz's hidden bands cover at least the minimum distinct students on
      //    their own, or none (partitionCells within the quiz, which folds in that quiz's
      //    smallest shown band when needed);
      //  - a quiz left out of quizMetrics is left out of the table altogether: the omitted
      //    group can mix banded and unbanded quizzes, so its banded part alone could be small.
      // "Other" is the sum of the listed quizzes' hidden parts, each empty or at least the
      // minimum, so neither "Other" nor any total minus shown cells isolates a smaller group.
      // Shown cells with the same label (from different quizzes) are added together.
      // Percentages are of the submissions in the table.
      type BandCell = { label: string; submissions: number; students: Set<string> };
      const cellsByQuiz = new Map<string, Map<string, BandCell>>();
      for (const r of results) {
        if (!listedIds.has(r.quizId)) continue;
        const label = severityBandForResult(r.quiz, r.overallScore);
        if (label === null) continue;
        const quizCells = cellsByQuiz.get(r.quizId) || new Map<string, BandCell>();
        const cell = quizCells.get(label) || { label, submissions: 0, students: new Set<string>() };
        cell.submissions += 1;
        cell.students.add(r.userId);
        quizCells.set(label, cell);
        cellsByQuiz.set(r.quizId, quizCells);
      }
      const shownByLabel = new Map<string, number>();
      let hiddenSubmissions = 0;
      let bandedSubmissions = 0;
      for (const quizCells of cellsByQuiz.values()) {
        const { shown, hidden } = partitionCells([...quizCells.values()]);
        for (const c of shown) shownByLabel.set(c.label, (shownByLabel.get(c.label) || 0) + c.submissions);
        hiddenSubmissions += hidden.reduce((sum, c) => sum + c.submissions, 0);
        bandedSubmissions += [...shown, ...hidden].reduce((sum, c) => sum + c.submissions, 0);
      }
      const distributionRows = [...shownByLabel]
        .map(([label, count]) => ({ label, count }))
        .sort((x, y) => y.count - x.count || x.label.localeCompare(y.label));
      if (hiddenSubmissions > 0 && distributionRows.length > 0) {
        distributionRows.push({ label: OTHER_LABEL, count: hiddenSubmissions });
      }
      // A lone "Other" cell says nothing, so it is dropped.
      const classificationDistribution = distributionRows.length > 1 || hiddenSubmissions === 0
        ? distributionRows.map((row) => ({
            label: row.label,
            count: roundTo5(row.count),
            percentage: bandedSubmissions > 0 ? roundTo5((row.count / bandedSubmissions) * 100) : 0,
          }))
        : [];

      // min/max are never sent: the lowest or highest score in a group is by
      // definition one identifiable student's score.
      const quizMetrics = listedQuizzes.map((data) => ({
        quizId: data.quizId,
        title: data.title,
        category: data.category,
        maxScore: data.maxScore,
        totalSubmissions: roundTo5(data.scores.length),
        averageScore: roundTo5(data.scores.reduce((s, v) => s + v, 0) / data.scores.length),
        minScore: null,
        maxObservedScore: null,
      }));

      // Submission volume over time. Weekly, not daily: a day with one submission is
      // one student's activity. Weeks are merged forward until each bucket covers at
      // least the minimum distinct students; a short tail is folded into the previous
      // bucket. Buckets therefore cover every submission and each is large enough
      // (no remainder to derive). `date` is the first Monday of the bucket.
      const weeks = new Map<string, { start: string; count: number; students: Set<string> }>();
      for (const r of results) {
        const start = weekStart(r.completedAt);
        const w = weeks.get(start) || { start, count: 0, students: new Set<string>() };
        w.count += 1;
        w.students.add(r.userId);
        weeks.set(start, w);
      }
      const submissionTrend: { date: string; count: number }[] = [];
      let open: { start: string; count: number; students: Set<string> } | null = null;
      for (const w of [...weeks.values()].sort((a, b) => a.start.localeCompare(b.start))) {
        if (!open) open = { start: w.start, count: 0, students: new Set<string>() };
        open.count += w.count;
        w.students.forEach((s) => open!.students.add(s));
        if (open.students.size >= MIN_COHORT_SIZE) {
          submissionTrend.push({ date: open.start, count: open.count });
          open = null;
        }
      }
      if (open && submissionTrend.length > 0) {
        submissionTrend[submissionTrend.length - 1].count += open.count;
      }
      for (const b of submissionTrend) b.count = roundTo5(b.count);

      // Participation rate: share of affiliated students with at least one submission.
      const participationRate = totalStudents > 0
        ? roundTo5((participatingStudentIds.size / totalStudents) * 100)
        : 0;

      const nonParticipants = totalStudents - participatingStudentIds.size;
      const hideParticipation = suppressed || (nonParticipants > 0 && nonParticipants < MIN_COHORT_SIZE);

      res.status(200).json({
        university: {
          id: university.id,
          name: university.name,
          domain: university.domain,
        },
        suppressed,
        minCohortSize: MIN_COHORT_SIZE,
        // Figures cover data before this instant (start of the current UTC day).
        asOf,
        updateFrequency: 'daily',
        // Enrolled count: itself a small cell when under the minimum, so withheld then.
        totalStudents: totalStudents < MIN_COHORT_SIZE ? null : shownCount(totalStudents),
        // Below the minimum these would themselves describe a handful of students
        // ("3 participants", "100% of 2"), so they are null, not just the breakdowns.
        // They are also null when the non-participants are 1..9: total minus
        // participating would then reveal a group under the minimum.
        participatingStudents: hideParticipation ? null : shownCount(participatingStudentIds.size),
        participationRate: hideParticipation ? null : participationRate,
        totalSubmissions: suppressed ? null : shownCount(totalSubmissions),
        clusterAverage: suppressed ? 0 : clusterAverage,
        classificationDistribution: suppressed ? [] : classificationDistribution,
        quizMetrics: suppressed ? [] : quizMetrics,
        submissionTrend: suppressed ? [] : submissionTrend,
        // Weekly campus mood: each week, and each band in it, covers 10 or more students or is hidden.
        moodTrend: moodPayload,
        // Only with ?groupBy: the same suppression across the groups of that one dimension.
        ...(groupBy
          ? {
              groups: groupsPayload(
                suppressed ? [] : listedQuizzes.map((q) => q.quizId),
                results.map((r) => ({ userId: r.userId, quizId: r.quizId, overallScore: r.overallScore })),
                new Map(listedQuizzes.map((q) => [q.quizId, q.title]))
              ),
            }
          : {}),
      });
    } catch (error) {
      console.error('Error fetching university metrics:', error);
      res.status(500).json({ error: 'Failed to fetch university metrics' });
    }
  }
);

/**
 * GET /api/university/me/notice
 *
 * The staff acceptable-use and confidentiality notice: its current version and whether this
 * university user has accepted it. The portal shows the notice until it is accepted, and again
 * when the version changes (POLICY_VERSIONS.university_staff_notice). No student data here.
 */
router.get(
  '/me/notice',
  authenticateJWT,
  authorizeRoles('UNIVERSITY'),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user?.sub;
      if (!userId) {
        res.status(401).json({ error: 'User ID missing from token' });
        return;
      }
      const version = POLICY_VERSIONS.university_staff_notice;
      res.json({ version, accepted: await hasCurrentConsent(userId, 'university_staff_notice') });
    } catch (err: any) {
      console.error('Error reading staff notice consent:', err?.code || err?.name || 'error');
      res.status(500).json({ error: 'Could not load the notice.' });
    }
  }
);

/**
 * POST /api/university/me/notice  { version }
 *
 * Records that this university user accepted the notice. The version must be the current one,
 * so a portal showing older text cannot record acceptance of the new text (409, reload).
 */
router.post(
  '/me/notice',
  authenticateJWT,
  authorizeRoles('UNIVERSITY'),
  async (req: Request, res: Response) => {
    const userId = req.user?.sub;
    if (!userId) {
      res.status(401).json({ error: 'User ID missing from token' });
      return;
    }
    const version = POLICY_VERSIONS.university_staff_notice;
    const sent = (req.body as { version?: unknown } | undefined)?.version;
    if (typeof sent !== 'string' || !sent) {
      res.status(400).json({ error: 'version is required' });
      return;
    }
    if (sent !== version) {
      res.status(409).json({ error: 'This notice has been updated. Please reload the page and read it again.', version });
      return;
    }
    const ok = await recordConsent(userId, ['university_staff_notice'], 'portal');
    if (!ok) {
      res.status(500).json({ error: 'Could not save your answer. Please try again.' });
      return;
    }
    res.json({ version, accepted: true });
  }
);

export default router;
