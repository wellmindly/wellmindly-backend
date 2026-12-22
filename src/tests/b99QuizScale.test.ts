import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { Client } from 'pg';
import { b99DryRun, recomputedScore, scaleQuizForTitle, NEW_MAX_SCORE, type ScaleQuiz } from '../services/quizScaleRecompute';

// Real Postgres, made-up data. The B-99 migration and its rollback run in a scratch schema of
// their own (minimal "Quiz" and "QuizResult" tables, same column names and types), so the shared
// test database is never touched and parallel test files are unaffected.
const MIGRATION = fs.readFileSync(path.resolve(__dirname, '../../prisma/migrations/20261222300000_b99_quiz_scoring_scale/migration.sql'), 'utf8');
const ROLLBACK = fs.readFileSync(path.resolve(__dirname, '../../prisma/rollbacks/20261222300000_b99_quiz_scoring_scale.down.sql'), 'utf8');
const schema = `b99_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const db = new Client({ connectionString: process.env.DATABASE_URL });

const j = (v: unknown) => JSON.stringify(v);
const emo = (responses: unknown) => j({ classification: 'Mostly okay', aiFeedback: null, answers: { responses, summary: 'Mostly okay' } });
const emoScores = (scores: unknown) => j({ classification: 'Mostly okay', answers: { scores, summary: 'Mostly okay' } });
const allScores = (p: number) => ({ 'Good spirits': p, Calm: p, Energy: p, Rested: p, Engaged: p, Connection: p });

const QUIZZES: [string, string, number][] = [
  ['q-emo', ' Emotional Check-In ', 35],
  ['q-mood', 'Mood snapshot', 88],
  ['q-str', 'Signature strengths', 60],
  ['q-big', 'Personality profile', 50],
  ['q-val', 'What matters most', 8],
  ['q-type', 'Strength & shadow', 40],
  ['q-load', 'Mental load', 20],
  ['q-wb', 'Wellbeing check-in', 15],
];

// [id, quizId, overallScore, classification, expected score after]
const RESULTS: [string, string, number, string, number][] = [
  // Emotional: six answers (null counts 3).
  ['e-six', 'q-emo', 99, emo([5, 4, null, 2, 1, 5]), 20],
  ['e-right', 'q-emo', 18, emo([3, 3, 3, 3, 3, 3]), 18],
  ['e-float-int', 'q-emo', 7, emo([5.0, 5, 5, 5, 5, 5]), 30],
  // Not exact: left as they are.
  ['e-seven', 'q-emo', 33, emo([4, 3, 3, 4, 4, 3, 4]), 33],
  ['e-range', 'q-emo', 12, emo([0, 3, 3, 3, 3, 3]), 12],
  ['e-frac', 'q-emo', 12, emo([2.5, 3, 3, 3, 3, 3]), 12],
  ['e-str', 'q-emo', 12, emo(['3', 3, 3, 3, 3, 3]), 12],
  ['e-null-resp', 'q-emo', 12, emo(null), 12],
  ['e-text', 'q-emo', 21, 'Doing Well', 21],
  ['e-noanswers', 'q-emo', 21, j({ classification: 'Doing Well' }), 21],
  // Guest sync: six dimension percents.
  ['e-scores', 'q-emo', 40, emoScores(allScores(50)), 18],
  ['e-scores-mixed', 'q-emo', 40, emoScores({ ...allScores(100), Calm: 0, Rested: 37.5 }), 4 * 5 + 1 + 3],
  ['e-scores-missing', 'q-emo', 40, emoScores({ 'Good spirits': 50 }), 40],
  ['e-scores-range', 'q-emo', 40, emoScores({ ...allScores(50), Calm: 120 }), 40],
  // Mood: the tone of the stored label.
  ['m-label', 'q-mood', 70, j({ classification: 'Bright', answers: { tone: 88, label: 'Bright', summary: 'Bright' } }), 88],
  ['m-class', 'q-mood', 70, j({ classification: 'Heavy', answers: {} }), 20],
  ['m-summary', 'q-mood', 70, j({ classification: 'meh', answers: { summary: 'Wired' } }), 55],
  ['m-order', 'q-mood', 70, j({ classification: 'Heavy', answers: { label: 'Tender', summary: 'Steady' } }), 48],
  ['m-plain', 'q-mood', 70, '  Tangled ', 40],
  ['m-unknown', 'q-mood', 70, j({ classification: 'Sunny', answers: { label: 'Sunny' } }), 70],
  ['m-jsonstring', 'q-mood', 70, j('Bright'), 70],
  ['m-right', 'q-mood', 64, j({ classification: 'Steady', answers: { label: 'Steady' } }), 64],
  // The four the server always scores 100.
  ['s-1', 'q-str', 47, j({ classification: 'Curiosity' }), 100],
  ['s-2', 'q-str', 100, j({ classification: 'Curiosity' }), 100],
  ['b-1', 'q-big', 31, 'not json', 100],
  ['v-1', 'q-val', 6, j({}), 100],
  ['t-1', 'q-type', 22, j({ classification: 'Empathy' }), 100],
  // Other quizzes are never touched.
  ['l-1', 'q-load', 17, j({ classification: 'Steady' }), 17],
  ['w-1', 'q-wb', 9, j({ classification: 'A demanding stretch' }), 9],
];

const score = async (id: string) => (await db.query('SELECT "overallScore" FROM "QuizResult" WHERE id = $1', [id])).rows[0].overallScore as number;
const maxScore = async (id: string) => (await db.query('SELECT "maxScore" FROM "Quiz" WHERE id = $1', [id])).rows[0].maxScore as number;
const backupCount = async () => Number((await db.query('SELECT COUNT(*) FROM "B99QuizScaleBackup"')).rows[0].count);

beforeAll(async () => {
  await db.connect();
  await db.query(`CREATE SCHEMA "${schema}"`);
  await db.query(`SET search_path TO "${schema}"`);
  await db.query(`CREATE TABLE "Quiz" ("id" TEXT PRIMARY KEY, "title" TEXT NOT NULL, "maxScore" INTEGER NOT NULL)`);
  await db.query(`CREATE TABLE "QuizResult" ("id" TEXT PRIMARY KEY, "quizId" TEXT NOT NULL REFERENCES "Quiz"("id"), "overallScore" INTEGER NOT NULL, "classification" TEXT NOT NULL)`);
  for (const [id, title, max] of QUIZZES) await db.query('INSERT INTO "Quiz" VALUES ($1, $2, $3)', [id, title, max]);
  for (const [id, quizId, s, c] of RESULTS) await db.query('INSERT INTO "QuizResult" VALUES ($1, $2, $3, $4)', [id, quizId, s, c]);
});

afterAll(async () => {
  await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await db.end();
});

describe('B-99 quiz scale migration', () => {
  it('the TypeScript rules (used by the dry run) give the expected score for every made-up row', () => {
    const titleOf = Object.fromEntries(QUIZZES.map(([id, title]) => [id, title]));
    for (const [id, quizId, before, classification, expected] of RESULTS) {
      const kind = scaleQuizForTitle(titleOf[quizId]);
      const after = kind ? recomputedScore(kind, classification) ?? before : before;
      expect(after, id).toBe(expected);
    }
  });

  it('the dry run counts what the migration will change, and returns counts only', async () => {
    const fakeDb = {
      quiz: { findMany: async () => QUIZZES.map(([id, title, max]) => ({ id, title, maxScore: max })) },
      quizResult: {
        findMany: async ({ where, take }: any) =>
          RESULTS.filter(([id, quizId]) => where.quizId.in.includes(quizId) && (!where.id || id > where.id.gt))
            .sort((a, b) => (a[0] < b[0] ? -1 : 1))
            .slice(0, take)
            .map(([id, quizId, overallScore, classification]) => ({ id, quizId, overallScore, classification })),
      },
    };
    const summary = await b99DryRun(fakeDb, 3); // small batches exercise the cursor
    const by = Object.fromEntries(summary.map((s) => [s.quiz, s])) as Record<ScaleQuiz, (typeof summary)[number]>;
    expect(by.emotional).toMatchObject({ quizRows: 1, maxScoresNow: [35], maxScoreNew: 30, results: 14, wouldChange: 4, alreadyRight: 1, leftAsIs: 9 });
    expect(by.emotional.before).toEqual({ min: 7, max: 99 });
    expect(by.emotional.after).toEqual({ min: 12, max: 40 });
    expect(by.emotional.aboveNewMaxAfter).toBe(3); // 33, 40, 40: left as they are
    expect(by.mood).toMatchObject({ results: 8, wouldChange: 5, alreadyRight: 1, leftAsIs: 2, maxScoreNew: 100 });
    expect(by.strengths).toMatchObject({ results: 2, wouldChange: 1, alreadyRight: 1, leftAsIs: 0, after: { min: 100, max: 100 } });
    expect(by.values).toMatchObject({ maxScoresNow: [8], results: 1, wouldChange: 1 });
    // Nothing that identifies a row or a student.
    const text = JSON.stringify(summary);
    for (const [id, , , classification] of RESULTS) {
      expect(text).not.toContain(`"${id}"`);
      expect(text).not.toContain(classification.slice(0, 20));
    }
    expect(text).not.toContain('q-emo');
  });

  it('applies the rules in SQL exactly as in TypeScript', async () => {
    await db.query(MIGRATION);
    for (const [id, , , , expected] of RESULTS) expect(await score(id), id).toBe(expected);
    for (const [id, title, before] of QUIZZES) {
      const kind = scaleQuizForTitle(title);
      expect(await maxScore(id), title).toBe(kind ? NEW_MAX_SCORE[kind] : before);
    }
    // Old values saved for every changed row: 6 quizzes and every changed result.
    const changed = RESULTS.filter(([, , before, , after]) => before !== after).length;
    expect(await backupCount()).toBe(6 + changed);
  });

  it('is safe to run twice: nothing changes and the saved old values stay the originals', async () => {
    const before = (await db.query('SELECT * FROM "B99QuizScaleBackup" ORDER BY "kind", "rowId"')).rows;
    await db.query(MIGRATION);
    for (const [id, , , , expected] of RESULTS) expect(await score(id), id).toBe(expected);
    const after = (await db.query('SELECT * FROM "B99QuizScaleBackup" ORDER BY "kind", "rowId"')).rows;
    expect(after).toEqual(before);
    expect(after.find((r: any) => r.rowId === 'e-six').oldValue).toBe(99);
  });

  it('the rollback puts every original value back, and is safe to run twice', async () => {
    await db.query(ROLLBACK);
    await db.query(ROLLBACK);
    for (const [id, , original] of RESULTS) expect(await score(id), id).toBe(original);
    for (const [id, , original] of QUIZZES) expect(await maxScore(id), id).toBe(original);
  });
});

describe('B-99: SQL and TypeScript trim titles and plain-text labels the same way', () => {
  // Review finding: the SQL trimmed spaces only, String.trim() every kind of whitespace, so rows
  // wrapped in tabs or newlines were scored by one and not the other. Both now strip exactly
  // space, tab, CR and LF; other characters (vertical tab, no-break space, BOM) are kept by both.
  const ws = ['', ' ', '\t', '\n', '\r', '\r\n', ' \t\n ', '\v', '\f', '\u00a0', '\ufeff'];
  const s2 = `b99ws_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const c2 = new Client({ connectionString: process.env.DATABASE_URL });
  const quizzes: [string, string][] = ws.map((w, i) => [`q${i}`, `${w}Mood snapshot${w}`]);
  const rows: [string, string, string][] = [];
  quizzes.forEach(([qid], qi) => ws.forEach((w, li) => rows.push([`r${qi}_${li}`, qid, `${w}Tangled${w}`])));

  beforeAll(async () => {
    await c2.connect();
    await c2.query(`CREATE SCHEMA "${s2}"`);
    await c2.query(`SET search_path TO "${s2}"`);
    await c2.query(`CREATE TABLE "Quiz" ("id" TEXT PRIMARY KEY, "title" TEXT NOT NULL, "maxScore" INTEGER NOT NULL)`);
    await c2.query(`CREATE TABLE "QuizResult" ("id" TEXT PRIMARY KEY, "quizId" TEXT NOT NULL REFERENCES "Quiz"("id"), "overallScore" INTEGER NOT NULL, "classification" TEXT NOT NULL)`);
    for (const [id, title] of quizzes) await c2.query('INSERT INTO "Quiz" VALUES ($1, $2, 88)', [id, title]);
    for (const [id, qid, c] of rows) await c2.query('INSERT INTO "QuizResult" VALUES ($1, $2, 7, $3)', [id, qid, c]);
  });
  afterAll(async () => {
    await c2.query(`DROP SCHEMA IF EXISTS "${s2}" CASCADE`);
    await c2.end();
  });

  it('every title/label whitespace combination gets the same result from both', async () => {
    await c2.query(MIGRATION);
    const titles = Object.fromEntries(quizzes);
    const got = Object.fromEntries(
      (await c2.query('SELECT id, "overallScore" FROM "QuizResult"')).rows.map((r: { id: string; overallScore: number }) => [r.id, r.overallScore])
    );
    let scored = 0;
    for (const [id, qid, c] of rows) {
      const kind = scaleQuizForTitle(titles[qid]);
      const ts = kind ? recomputedScore(kind, c) : null;
      const expected = ts ?? 7;
      if (ts !== null) scored++;
      expect(got[id], `${JSON.stringify(titles[qid])} / ${JSON.stringify(c)}`).toBe(expected);
    }
    expect(scored).toBe(7 * 7); // seven wrappers are stripped, for both the title and the label
  });
});
