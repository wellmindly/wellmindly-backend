-- Additive and idempotent: safe to run more than once. Applied by `prisma migrate deploy`
-- in the EB predeploy hook. Indexes only: no table, column or data changes, and the previous
-- app version is unaffected, so an app rollback needs no schema change.
--
-- B-19 (deferred from backend #21 until migrations shipped): indexes for the queries that
-- otherwise scan whole tables. Created without CONCURRENTLY on purpose: the tables are small,
-- each build takes milliseconds, and Prisma runs a migration in a transaction (CONCURRENTLY is
-- not allowed there). A plain CREATE INDEX briefly blocks writes to that table only.

-- University metrics (affiliated students per university; also the unindexed FK).
CREATE INDEX IF NOT EXISTS "User_universityId_role_idx" ON "User"("universityId", "role");
-- Admin student list and count: role = STUDENT, newest first.
CREATE INDEX IF NOT EXISTS "User_role_createdAt_idx" ON "User"("role", "createdAt");
-- Admin quiz-results list (completedAt desc, paged) and dashboard counts.
CREATE INDEX IF NOT EXISTS "QuizResult_completedAt_idx" ON "QuizResult"("completedAt");
-- Per-quiz lookups and the Quiz -> QuizResult cascade (unindexed FK).
CREATE INDEX IF NOT EXISTS "QuizResult_quizId_idx" ON "QuizResult"("quizId");
-- TalkMindly moderation queues: status FLAGGED / PENDING / REJECTED, newest first.
CREATE INDEX IF NOT EXISTS "TalkNote_status_createdAt_idx" ON "TalkNote"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "TalkReply_status_createdAt_idx" ON "TalkReply"("status", "createdAt");
-- Reports loaded with each queued note / reply, and the cascades on delete (unindexed FKs).
CREATE INDEX IF NOT EXISTS "TalkReport_noteId_idx" ON "TalkReport"("noteId");
CREATE INDEX IF NOT EXISTS "TalkReport_replyId_idx" ON "TalkReport"("replyId");
-- Admin calendar / sessions (date range and order across all counselors) and the reminder
-- scheduler's startTime window every 5 minutes.
CREATE INDEX IF NOT EXISTS "CounselorSession_startTime_idx" ON "CounselorSession"("startTime");
-- Escalation / risk-flag history and auto-flag lookups by target, newest first.
CREATE INDEX IF NOT EXISTS "AuditLog_targetId_createdAt_idx" ON "AuditLog"("targetId", "createdAt");
-- Per-user crisis rate checks (actorId + createdAt window), and the actor FK.
CREATE INDEX IF NOT EXISTS "AuditLog_actorId_createdAt_idx" ON "AuditLog"("actorId", "createdAt");
