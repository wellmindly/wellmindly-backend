-- Additive and idempotent: safe to run more than once. Applied by `prisma migrate deploy`
-- in the EB predeploy hook before the new code serves traffic. The previous app version
-- ignores these columns, so an app rollback needs no schema change.
--
-- Durable "reminder sent" flags for counselor sessions (utils/reminderService.ts). Each
-- reminder is claimed with UPDATE ... WHERE "reminder<kind>SentAt" IS NULL RETURNING, so a
-- restart or a second instance never sends it twice. Nullable, no default, no backfill:
-- existing rows stay NULL (metadata-only change, no table rewrite).
ALTER TABLE "CounselorSession" ADD COLUMN IF NOT EXISTS "reminder24hSentAt" TIMESTAMP(3);
ALTER TABLE "CounselorSession" ADD COLUMN IF NOT EXISTS "reminder1hSentAt" TIMESTAMP(3);
ALTER TABLE "CounselorSession" ADD COLUMN IF NOT EXISTS "reminder10mSentAt" TIMESTAMP(3);
