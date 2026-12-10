-- Additive and idempotent: safe to run more than once. Added 2026-12-10; NOT applied to
-- production by the author. The owner must run it before this code is deployed.
--
-- When a student deletes their own Talk note that was flagged for crisis language, the note
-- is kept (hidden from everyone but the team) for 90 days and then purged. This column marks
-- when the author deleted it; NULL for every existing row.
ALTER TABLE "TalkNote" ADD COLUMN IF NOT EXISTS "authorDeletedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "TalkNote_authorDeletedAt_idx" ON "TalkNote"("authorDeletedAt");
