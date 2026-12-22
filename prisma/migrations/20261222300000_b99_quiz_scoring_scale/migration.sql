-- B-99 (owner-approved): put the stored scores of six quizzes on the scoring code's scale
-- (src/lib/quizScoring.ts), and their Quiz.maxScore with them. DATA CHANGE: applied by
-- `prisma migrate deploy` in the EB predeploy hook (prisma/MIGRATIONS_ENABLED is present), so
-- merging this deploys it. Take a database snapshot first. Read-only preview:
--   npx ts-node scripts/b99-quiz-scale-dry-run.ts   (prints counts only)
-- Rollback: prisma/rollbacks/20261222300000_b99_quiz_scoring_scale.down.sql
--
-- Safe to run more than once: every old value is saved once (ON CONFLICT DO NOTHING keeps the
-- first, original value) and every UPDATE only touches rows that still differ. Additive: one new
-- table (old values by row id, no student data); no column or constraint changes.
--
-- Rules (the same as src/services/quizScaleRecompute.ts; tests check that they agree):
--  - Signature strengths, Personality profile, What matters most, Strength & shadow: the scoring
--    code stores 100 for every result -> 100. maxScore -> 100.
--  - Mood snapshot: the tone of the stored mood label -> MOOD_OPTIONS tone. Rows without a known
--    label are left as they are. maxScore -> 100.
--  - Emotional check-in: the sum of the six stored 1-5 answers (unanswered = 3), from
--    answers.responses or else answers.scores. Rows not stored in that shape (from before
--    server-side scoring) are left as they are. maxScore 35 -> 30.
-- Titles match like knownQuizForTitle: trimmed and case-insensitive. Labels are never changed.
-- Trimming strips space, tab, CR and LF on both sides here and in the TS (TRIM_CHARS), so the two agree.

CREATE TABLE IF NOT EXISTS "B99QuizScaleBackup" (
  "kind"      TEXT NOT NULL,             -- 'quiz' (maxScore) or 'result' (overallScore)
  "rowId"     TEXT NOT NULL,             -- Quiz.id or QuizResult.id
  "oldValue"  INTEGER NOT NULL,
  "savedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "B99QuizScaleBackup_pkey" PRIMARY KEY ("kind", "rowId")
);

-- Stored classification text is JSON since server-side scoring, but older rows may hold plain
-- text: parse without failing (NULL when it is not JSON). Session-only helper.
CREATE OR REPLACE FUNCTION pg_temp.b99_try_jsonb(t TEXT) RETURNS JSONB
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  RETURN t::jsonb;
EXCEPTION WHEN others THEN
  RETURN NULL;
END $$;

-- Which quiz each Quiz row is, by title.
DROP TABLE IF EXISTS pg_temp.b99_quiz;
CREATE TEMP TABLE b99_quiz AS
SELECT q."id", q."maxScore",
  CASE lower(btrim(q."title", E' \t\r\n'))
    WHEN 'signature strengths' THEN 'strengths'
    WHEN 'personality profile' THEN 'bigfive'
    WHEN 'what matters most'   THEN 'values'
    WHEN 'strength & shadow'   THEN 'type'
    WHEN 'mood snapshot'       THEN 'mood'
    WHEN 'emotional check-in'  THEN 'emotional'
  END AS "kind"
FROM "Quiz" q
WHERE lower(btrim(q."title", E' \t\r\n')) IN ('signature strengths', 'personality profile', 'what matters most',
                                  'strength & shadow', 'mood snapshot', 'emotional check-in');

-- The recomputed score per result (NULL = cannot be worked out exactly: left as it is).
DROP TABLE IF EXISTS pg_temp.b99_result;
CREATE TEMP TABLE b99_result AS
WITH r AS (
  SELECT res."id", res."overallScore", bq."kind",
         res."classification" AS "raw",
         pg_temp.b99_try_jsonb(res."classification") AS "j"
  FROM "QuizResult" res
  JOIN b99_quiz bq ON bq."id" = res."quizId"
),
a AS (
  SELECT r.*,
         CASE WHEN jsonb_typeof(r."j") = 'object' AND jsonb_typeof(r."j"->'answers') = 'object'
              THEN r."j"->'answers' ELSE '{}'::jsonb END AS "ans"
  FROM r
),
mood_tone("label", "tone") AS (
  VALUES ('Bright', 88), ('Steady', 64), ('Tangled', 40), ('Heavy', 20), ('Tender', 48), ('Wired', 55)
),
emo_dims("dim", "pos") AS (
  VALUES ('Good spirits', 1), ('Calm', 2), ('Energy', 3), ('Rested', 4), ('Engaged', 5), ('Connection', 6)
)
SELECT a."id", a."overallScore",
  CASE
    WHEN a."kind" IN ('strengths', 'bigfive', 'values', 'type') THEN 100

    WHEN a."kind" = 'mood' THEN (
      SELECT mt."tone"
      FROM (
        SELECT 1 AS "ord", CASE WHEN jsonb_typeof(a."j") = 'object' AND jsonb_typeof(a."ans"->'label') = 'string' THEN a."ans"->>'label' END AS "lbl"
        UNION ALL
        SELECT 2, CASE WHEN jsonb_typeof(a."j") = 'object' AND jsonb_typeof(a."j"->'classification') = 'string' THEN a."j"->>'classification' END
        UNION ALL
        SELECT 3, CASE WHEN jsonb_typeof(a."j") = 'object' AND jsonb_typeof(a."ans"->'summary') = 'string' THEN a."ans"->>'summary' END
        UNION ALL
        SELECT 4, CASE WHEN a."j" IS NULL THEN btrim(a."raw", E' \t\r\n') END
      ) c
      JOIN mood_tone mt ON mt."label" = c."lbl"
      ORDER BY c."ord"
      LIMIT 1
    )

    WHEN a."kind" = 'emotional' AND a."ans" ? 'responses' THEN (
      CASE
        WHEN jsonb_typeof(a."ans"->'responses') = 'array'
         AND jsonb_array_length(a."ans"->'responses') = 6
         AND NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(a."ans"->'responses') e(v)
           WHERE NOT (
             jsonb_typeof(e.v) = 'null'
             OR (jsonb_typeof(e.v) = 'number' AND (e.v::text)::numeric BETWEEN 1 AND 5
                 AND (e.v::text)::numeric = trunc((e.v::text)::numeric))
           )
         )
        THEN (
          SELECT SUM(CASE WHEN jsonb_typeof(e.v) = 'null' THEN 3 ELSE (e.v::text)::numeric END)::int
          FROM jsonb_array_elements(a."ans"->'responses') e(v)
        )
      END
    )

    WHEN a."kind" = 'emotional' AND jsonb_typeof(a."ans"->'scores') = 'object' THEN (
      CASE
        WHEN (
          SELECT COUNT(*) FROM emo_dims d
          WHERE jsonb_typeof(a."ans"->'scores'->d."dim") = 'number'
            AND ((a."ans"->'scores'->>d."dim")::numeric) BETWEEN 0 AND 100
        ) = 6
        THEN (
          SELECT SUM(round(((a."ans"->'scores'->>d."dim")::numeric / 100) * 4) + 1)::int
          FROM emo_dims d
        )
      END
    )
  END AS "newScore"
FROM a;

-- 1. Save the old values once.
INSERT INTO "B99QuizScaleBackup" ("kind", "rowId", "oldValue")
SELECT 'quiz', bq."id", bq."maxScore" FROM b99_quiz bq
WHERE bq."maxScore" <> CASE WHEN bq."kind" = 'emotional' THEN 30 ELSE 100 END
ON CONFLICT ("kind", "rowId") DO NOTHING;

INSERT INTO "B99QuizScaleBackup" ("kind", "rowId", "oldValue")
SELECT 'result', br."id", br."overallScore" FROM b99_result br
WHERE br."newScore" IS NOT NULL AND br."newScore" <> br."overallScore"
ON CONFLICT ("kind", "rowId") DO NOTHING;

-- 2. Apply. Only rows that still differ.
UPDATE "Quiz" q
SET "maxScore" = CASE WHEN bq."kind" = 'emotional' THEN 30 ELSE 100 END
FROM b99_quiz bq
WHERE q."id" = bq."id"
  AND q."maxScore" <> CASE WHEN bq."kind" = 'emotional' THEN 30 ELSE 100 END;

UPDATE "QuizResult" res
SET "overallScore" = br."newScore"
FROM b99_result br
WHERE res."id" = br."id"
  AND br."newScore" IS NOT NULL
  AND res."overallScore" <> br."newScore";

DROP TABLE IF EXISTS pg_temp.b99_result;
DROP TABLE IF EXISTS pg_temp.b99_quiz;
DROP FUNCTION IF EXISTS pg_temp.b99_try_jsonb(TEXT);
