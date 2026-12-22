-- Additive and idempotent: safe to run more than once. Applied by `prisma migrate deploy` in the
-- EB predeploy hook (prisma/MIGRATIONS_ENABLED is present). One new table; no existing table,
-- column or row changes, so the previous app version is unaffected.
--
-- TalkMindly blocking (Apple guideline 1.2, Google Play user-generated content): a student hides
-- another student's posts from themselves. One row per (blocker, blocked); both cascade on user
-- deletion. nickname/avatar: what the blocked post showed, for the student's own block list.
CREATE TABLE IF NOT EXISTS "TalkBlock" (
  "id"        TEXT NOT NULL,
  "blockerId" TEXT NOT NULL,
  "blockedId" TEXT NOT NULL,
  "nickname"  TEXT NOT NULL,
  "avatar"    TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TalkBlock_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TalkBlock_blockerId_fkey" FOREIGN KEY ("blockerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "TalkBlock_blockedId_fkey" FOREIGN KEY ("blockedId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "TalkBlock_blockerId_blockedId_key" ON "TalkBlock"("blockerId", "blockedId");
