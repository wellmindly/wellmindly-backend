-- Rollback for prisma/migrations/20261222300000_b99_quiz_scoring_scale (B-99).
-- Puts back every Quiz.maxScore and QuizResult.overallScore the migration changed, from the
-- values it saved in "B99QuizScaleBackup". Run by hand (psql) against the database the
-- migration ran on; it is not a Prisma migration. Safe to run more than once.
--
-- Afterwards, so Prisma does not consider the migration applied (otherwise the next deploy
-- skips it, or a re-run of migrate deploy would not apply it again):
--   npx prisma migrate resolve --rolled-back 20261222300000_b99_quiz_scoring_scale
-- and remove the migration folder from the branch before the next deploy, or it runs again.
--
-- Rows created after the migration (new results on the new scale) are not in the backup and
-- are left as they are. A result deleted since is skipped.

BEGIN;

UPDATE "Quiz" q
SET "maxScore" = b."oldValue"
FROM "B99QuizScaleBackup" b
WHERE b."kind" = 'quiz' AND q."id" = b."rowId" AND q."maxScore" <> b."oldValue";

UPDATE "QuizResult" r
SET "overallScore" = b."oldValue"
FROM "B99QuizScaleBackup" b
WHERE b."kind" = 'result' AND r."id" = b."rowId" AND r."overallScore" <> b."oldValue";

-- Keep the backup table until the rollback is confirmed; then, optionally:
--   DROP TABLE "B99QuizScaleBackup";

COMMIT;
