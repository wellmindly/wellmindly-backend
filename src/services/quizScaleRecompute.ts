/**
 * B-99: put stored quiz scores on the scoring code's scale (src/lib/quizScoring.ts).
 *
 * The migration prisma/migrations/20261222300000_b99_quiz_scoring_scale does the change in SQL;
 * this module states the same rules in TypeScript for the read-only dry run
 * (scripts/b99-quiz-scale-dry-run.ts), and the tests check that both agree row by row.
 *
 * Per quiz (matched like knownQuizForTitle: trimmed, case-insensitive title):
 *  - Signature strengths, Personality profile, What matters most, Strength & shadow: the scoring
 *    code stores 100 for every result, whatever the answers, so every row becomes 100. Exact.
 *  - Mood snapshot: the score is the tone of the chosen mood (MOOD_OPTIONS). Recomputed from the
 *    stored label (answers.label, then classification, then answers.summary; for a row that is
 *    not JSON, the plain text). Exact when a known label is stored; otherwise left as it is.
 *  - Emotional check-in: the score is the sum of six 1-5 answers (an unanswered one counts 3).
 *    Recomputed from answers.responses (six entries) or, without them, from answers.scores (the
 *    six dimensions, as the guest sync does). Exact when either is stored in that shape; rows
 *    from before server-side scoring (#57), e.g. seven answers out of 35, are left as they are.
 * The stored label (what the student was shown) is never changed.
 */

export type ScaleQuiz = 'strengths' | 'bigfive' | 'values' | 'type' | 'mood' | 'emotional';

export const SCALE_QUIZ_TITLES: Record<ScaleQuiz, string> = {
  strengths: 'signature strengths',
  bigfive: 'personality profile',
  values: 'what matters most',
  type: 'strength & shadow',
  mood: 'mood snapshot',
  emotional: 'emotional check-in',
};

/** The Quiz.maxScore each quiz moves to (KNOWN_QUIZZES). */
export const NEW_MAX_SCORE: Record<ScaleQuiz, number> = {
  strengths: 100,
  bigfive: 100,
  values: 100,
  type: 100,
  mood: 100,
  emotional: 30,
};

/** quizScoring.ts MOOD_OPTIONS. */
export const MOOD_TONES: Record<string, number> = {
  Bright: 88,
  Steady: 64,
  Tangled: 40,
  Heavy: 20,
  Tender: 48,
  Wired: 55,
};

/** quizScoring.ts PROFILES.emotional. */
export const EMOTIONAL_DIMS = ['Good spirits', 'Calm', 'Energy', 'Rested', 'Engaged', 'Connection'];
const EMOTIONAL_MIN = 1;
const EMOTIONAL_MAX = 5;
const EMOTIONAL_FALLBACK = 3;

/**
 * Strips space, tab, CR and LF from both ends: exactly what the migration's btrim(x, E' \t\r\n')
 * does. String.prototype.trim() strips more (e.g. vertical tab, no-break space), so it would
 * disagree with the SQL on such rows.
 */
const TRIM_CHARS = /^[ \t\r\n]+|[ \t\r\n]+$/g;
const sqlTrim = (s: string) => s.replace(TRIM_CHARS, '');

export function scaleQuizForTitle(title: unknown): ScaleQuiz | null {
  if (typeof title !== 'string') return null;
  const t = sqlTrim(title).toLowerCase();
  return (Object.keys(SCALE_QUIZ_TITLES) as ScaleQuiz[]).find((k) => SCALE_QUIZ_TITLES[k] === t) ?? null;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The score the scoring code gives this stored row, or null when it cannot be worked out exactly. */
export function recomputedScore(quiz: ScaleQuiz, classificationText: string): number | null {
  if (quiz === 'strengths' || quiz === 'bigfive' || quiz === 'values' || quiz === 'type') return 100;

  const stored = parse(classificationText);
  const answers = isRecord(stored) && isRecord(stored.answers) ? stored.answers : {};

  if (quiz === 'mood') {
    const candidates = isRecord(stored)
      ? [answers.label, stored.classification, answers.summary]
      : stored === undefined
        ? [sqlTrim(classificationText)]
        : [];
    const label = candidates.find((c) => typeof c === 'string' && Object.prototype.hasOwnProperty.call(MOOD_TONES, c));
    return typeof label === 'string' ? MOOD_TONES[label] : null;
  }

  // Emotional check-in.
  const responses = answers.responses;
  if (Array.isArray(responses)) {
    if (responses.length !== EMOTIONAL_DIMS.length) return null;
    let sum = 0;
    for (const r of responses) {
      if (r === null) sum += EMOTIONAL_FALLBACK;
      else if (typeof r === 'number' && Number.isInteger(r) && r >= EMOTIONAL_MIN && r <= EMOTIONAL_MAX) sum += r;
      else return null;
    }
    return sum;
  }
  if (responses === undefined && isRecord(answers.scores)) {
    let sum = 0;
    for (const d of EMOTIONAL_DIMS) {
      const p = answers.scores[d];
      if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 100) return null;
      sum += Math.round((p / 100) * (EMOTIONAL_MAX - EMOTIONAL_MIN)) + EMOTIONAL_MIN;
    }
    return sum;
  }
  return null;
}

/* ------------------------------------------------------------- dry run */

export interface QuizScaleSummary {
  quiz: ScaleQuiz;
  quizRows: number;
  /** maxScore values now, and the one they move to. */
  maxScoresNow: number[];
  maxScoreNew: number;
  results: number;
  wouldChange: number;
  alreadyRight: number;
  /** Cannot be recomputed exactly from what is stored: left as they are. */
  leftAsIs: number;
  before: { min: number | null; max: number | null };
  after: { min: number | null; max: number | null };
  /** Results still above the new maximum afterwards (only rows left as they are can be). */
  aboveNewMaxAfter: number;
}

type DryRunDb = {
  quiz: { findMany: (args: any) => Promise<{ id: string; title: string; maxScore: number }[]> };
  quizResult: { findMany: (args: any) => Promise<{ id: string; quizId: string; overallScore: number; classification: string }[]> };
};

/**
 * Counts only, per quiz: what the B-99 migration would change. Reads; writes nothing. Never
 * returns rows, ids, answers or anything about a student.
 */
export async function b99DryRun(db: DryRunDb, batchSize = 2000): Promise<QuizScaleSummary[]> {
  const quizzes = (await db.quiz.findMany({ select: { id: true, title: true, maxScore: true } }))
    .map((q) => ({ ...q, kind: scaleQuizForTitle(q.title) }))
    .filter((q): q is typeof q & { kind: ScaleQuiz } => q.kind !== null);
  const out: QuizScaleSummary[] = [];
  const range = () => ({ min: null as number | null, max: null as number | null });
  const widen = (r: { min: number | null; max: number | null }, v: number) => {
    r.min = r.min === null ? v : Math.min(r.min, v);
    r.max = r.max === null ? v : Math.max(r.max, v);
  };
  for (const kind of Object.keys(SCALE_QUIZ_TITLES) as ScaleQuiz[]) {
    const rows = quizzes.filter((q) => q.kind === kind);
    const s: QuizScaleSummary = {
      quiz: kind,
      quizRows: rows.length,
      maxScoresNow: [...new Set(rows.map((q) => q.maxScore))].sort((a, b) => a - b),
      maxScoreNew: NEW_MAX_SCORE[kind],
      results: 0,
      wouldChange: 0,
      alreadyRight: 0,
      leftAsIs: 0,
      before: range(),
      after: range(),
      aboveNewMaxAfter: 0,
    };
    const ids = rows.map((q) => q.id);
    let cursor: string | undefined;
    while (ids.length > 0) {
      const batch = await db.quizResult.findMany({
        where: { quizId: { in: ids }, ...(cursor ? { id: { gt: cursor } } : {}) },
        select: { id: true, quizId: true, overallScore: true, classification: true },
        orderBy: { id: 'asc' },
        take: batchSize,
      });
      if (batch.length === 0) break;
      for (const r of batch) {
        const next = recomputedScore(kind, r.classification);
        const after = next ?? r.overallScore;
        s.results += 1;
        if (next === null) s.leftAsIs += 1;
        else if (next === r.overallScore) s.alreadyRight += 1;
        else s.wouldChange += 1;
        widen(s.before, r.overallScore);
        widen(s.after, after);
        if (after > s.maxScoreNew) s.aboveNewMaxAfter += 1;
      }
      cursor = batch[batch.length - 1].id;
      if (batch.length < batchSize) break;
    }
    out.push(s);
  }
  return out;
}
