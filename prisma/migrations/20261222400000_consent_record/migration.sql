-- Additive and idempotent: safe to run more than once. Applied by `prisma migrate deploy` in the
-- EB predeploy hook (prisma/MIGRATIONS_ENABLED is present). One new table; no existing table,
-- column or row changes, so the previous app version is unaffected.
--
-- Consent records: which version of the Terms, the Privacy Policy or the university staff notice
-- a user accepted, how, and when. One row per (user, document, version); cascades on user deletion.
CREATE TABLE IF NOT EXISTS "ConsentRecord" (
  "id"         TEXT NOT NULL,
  "userId"     TEXT NOT NULL,
  "document"   TEXT NOT NULL,
  "version"    TEXT NOT NULL,
  "source"     TEXT NOT NULL,
  "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ConsentRecord_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ConsentRecord_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "ConsentRecord_userId_document_version_key" ON "ConsentRecord"("userId", "document", "version");
