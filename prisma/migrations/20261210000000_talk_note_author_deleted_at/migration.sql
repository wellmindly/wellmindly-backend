-- Additive and idempotent: safe to run more than once. Applied by `prisma migrate deploy`
-- in the EB predeploy hook (prisma/MIGRATIONS_ENABLED) before the new code serves traffic.
-- The previous app version ignores the new column, so an app rollback needs no schema change.
--
-- When a student deletes their own Talk note that was flagged for crisis language, the note
-- is kept (hidden from everyone but the team) for 90 days and then purged. This column marks
-- when the author deleted it; NULL for every existing row, and only that delete path sets it.
ALTER TABLE "TalkNote" ADD COLUMN IF NOT EXISTS "authorDeletedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "TalkNote_authorDeletedAt_idx" ON "TalkNote"("authorDeletedAt");
