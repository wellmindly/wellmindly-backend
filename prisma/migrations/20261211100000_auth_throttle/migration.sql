-- Additive and idempotent: safe to run more than once. Applied by `prisma migrate deploy`
-- in the EB predeploy hook before the new code serves traffic. The previous app version
-- ignores this table, so an app rollback needs no schema change.
--
-- Durable sign-in lockout, one-time-code and reset-link throttles (src/lib/authThrottleStore.ts).
-- Shared by every instance and kept across restarts. "keyHash" is an HMAC of the normalised
-- email (never the email itself). Rows are short-lived: the app deletes a row when it returns
-- to empty and sweeps rows untouched for 48 hours. No foreign keys: unknown addresses are
-- throttled exactly like real ones, so the table says nothing about who has an account.
CREATE TABLE IF NOT EXISTS "AuthThrottle" (
    "scope" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "failuresSince" TIMESTAMP(3),
    "lockedUntil" TIMESTAMP(3),
    "lockLevel" INTEGER NOT NULL DEFAULT 0,
    "lastLockedAt" TIMESTAMP(3),
    "events" TIMESTAMP(3)[] DEFAULT ARRAY[]::TIMESTAMP(3)[],
    "codeHash" TEXT,
    "codeExpiresAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AuthThrottle_pkey" PRIMARY KEY ("scope", "keyHash")
);
CREATE INDEX IF NOT EXISTS "AuthThrottle_updatedAt_idx" ON "AuthThrottle"("updatedAt");
