-- Additive and idempotent: safe to run more than once. Applied by `prisma migrate deploy`
-- in the EB predeploy hook (prisma/MIGRATIONS_ENABLED) before the new code serves traffic.
-- The previous app version ignores these tables, so an app rollback needs no schema change.
--
-- Admin console state that used to live in each admin's browser (localStorage), now shared
-- by all admins: partnership / general-inquiry status, internal partnership notes and the
-- TalkMindly moderation log. No foreign keys to "User": the actor id and a name snapshot are
-- kept even if that admin account is later removed, and no user delete is ever blocked.

-- One current status per contact: kind UNIVERSITY (partnership stage) or GENERAL (inquiry status).
CREATE TABLE IF NOT EXISTS "AdminContactStatus" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "updatedById" TEXT,
    "updatedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AdminContactStatus_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "AdminContactStatus_kind_contactId_key" ON "AdminContactStatus"("kind", "contactId");

-- Internal notes on a contact (add-only through the API).
CREATE TABLE IF NOT EXISTS "AdminContactNote" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "authorId" TEXT,
    "authorName" TEXT,
    "importedById" TEXT,
    "importKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AdminContactNote_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "AdminContactNote_importKey_key" ON "AdminContactNote"("importKey");
CREATE INDEX IF NOT EXISTS "AdminContactNote_kind_contactId_createdAt_idx" ON "AdminContactNote"("kind", "contactId", "createdAt");

-- TalkMindly moderation log. Append-only: ids and actions only. Never post text and never admin
-- free text (rows cannot be deleted); "hasNote" only says whether the admin wrote a note, which
-- itself lives in "AuditLog", where it can be erased.
CREATE TABLE IF NOT EXISTS "AdminModerationLog" (
    "id" TEXT NOT NULL,
    "itemType" TEXT NOT NULL,
    "itemId" TEXT,
    "action" TEXT NOT NULL,
    "hasNote" BOOLEAN NOT NULL DEFAULT false,
    "actorId" TEXT,
    "actorName" TEXT,
    "source" TEXT NOT NULL DEFAULT 'SERVER',
    "importedById" TEXT,
    "importKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AdminModerationLog_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "AdminModerationLog_importKey_key" ON "AdminModerationLog"("importKey");
CREATE INDEX IF NOT EXISTS "AdminModerationLog_createdAt_idx" ON "AdminModerationLog"("createdAt");
CREATE INDEX IF NOT EXISTS "AdminModerationLog_itemId_idx" ON "AdminModerationLog"("itemId");

-- Enforce append-only in the database too: any UPDATE or DELETE of a log row fails.
CREATE OR REPLACE FUNCTION "admin_moderation_log_append_only"() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'AdminModerationLog is append-only';
END;
$$ LANGUAGE plpgsql;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'AdminModerationLog_append_only'
          AND tgrelid = '"AdminModerationLog"'::regclass
    ) THEN
        CREATE TRIGGER "AdminModerationLog_append_only"
            BEFORE UPDATE OR DELETE ON "AdminModerationLog"
            FOR EACH ROW EXECUTE FUNCTION "admin_moderation_log_append_only"();
    END IF;
END
$$;
