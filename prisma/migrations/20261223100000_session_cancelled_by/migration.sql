-- Additive and idempotent: safe to run more than once. Applied by `prisma migrate deploy` in the
-- EB predeploy hook (prisma/MIGRATIONS_ENABLED is present). One new nullable column with a CHECK
-- constraint; no existing column or row changes, so the previous app version is unaffected.
--
-- Who cancelled a counseling session (B-103). The status alone cannot tell an admin's cancel from
-- a counselor's (both are CANCELLED_BY_COUNSELOR). NULL = not cancelled, or cancelled before this
-- column existed. Allowed values match src/lib/sessionCancel.ts.
ALTER TABLE "CounselorSession" ADD COLUMN IF NOT EXISTS "cancelledBy" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CounselorSession_cancelledBy_check') THEN
    ALTER TABLE "CounselorSession" ADD CONSTRAINT "CounselorSession_cancelledBy_check"
      CHECK ("cancelledBy" IS NULL OR "cancelledBy" IN ('STUDENT', 'COUNSELOR', 'ADMIN', 'SYSTEM'));
  END IF;
END $$;
