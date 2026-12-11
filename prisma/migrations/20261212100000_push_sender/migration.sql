-- Additive and idempotent: safe to run more than once, and safe to re-run after a partial
-- failure (Prisma does not wrap this file in a transaction). Applied by `prisma migrate deploy`
-- in the EB predeploy hook before the new code serves traffic. The previous app version ignores
-- the new columns, index and constraint, so an app rollback needs no schema change.
--
-- Push sender (BACKLOG N-02), on the existing "Notification" table:
--   "dedupeKey"  unique per user, so a push is claimed once even across restarts or instances.
--   "pushStatus" what happened to the push; "pushedAt" set when a device accepted it (daily cap).
-- Nullable, no default, no backfill: existing rows stay NULL (metadata-only change).
ALTER TABLE "Notification" ADD COLUMN IF NOT EXISTS "dedupeKey" TEXT;
ALTER TABLE "Notification" ADD COLUMN IF NOT EXISTS "pushStatus" TEXT;
ALTER TABLE "Notification" ADD COLUMN IF NOT EXISTS "pushedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX IF NOT EXISTS "Notification_userId_dedupeKey_key" ON "Notification"("userId", "dedupeKey");
CREATE INDEX IF NOT EXISTS "Notification_userId_pushedAt_idx" ON "Notification"("userId", "pushedAt");

-- Quiet hours must start and end at different times, enforced by the database so two concurrent
-- PATCH /api/notifications/preferences calls cannot together leave them equal. NOT VALID: checks
-- every new or changed row without scanning (or failing on) rows written before this migration.
DO $$ BEGIN
  ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_quiet_hours_differ"
    CHECK ("quietHoursStart" <> "quietHoursEnd") NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
