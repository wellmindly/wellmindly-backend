-- Additive and idempotent: safe to run more than once, and safe to re-run after a partial
-- failure (Prisma does not wrap this file in a transaction). Applied by `prisma migrate deploy`
-- in the EB predeploy hook before the new code serves traffic. The previous app version ignores
-- these tables, so an app rollback needs no schema change.
--
-- Push notification groundwork (BACKLOG N-01). Nothing is sent yet; the sender is N-02 and will
-- write the existing "Notification" table, which this migration leaves unchanged.
--   "DeviceToken": one row per app install (FCM token). The token is unique: registering it from
--     another account moves the row. Rows go with the user (ON DELETE CASCADE).
--   "NotificationPreference": one row per user. No row means the defaults below.

DO $$ BEGIN
  CREATE TYPE "DevicePlatform" AS ENUM ('android', 'ios', 'web');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "DeviceToken" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "platform" "DevicePlatform" NOT NULL,
    "appVersion" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DeviceToken_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "DeviceToken_token_key" ON "DeviceToken"("token");
CREATE INDEX IF NOT EXISTS "DeviceToken_userId_idx" ON "DeviceToken"("userId");

DO $$ BEGIN
  ALTER TABLE "DeviceToken" ADD CONSTRAINT "DeviceToken_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "NotificationPreference" (
    "userId" TEXT NOT NULL,
    "sessionReminders" BOOLEAN NOT NULL DEFAULT true,
    "talkReplies" BOOLEAN NOT NULL DEFAULT true,
    "dailyCheckIn" BOOLEAN NOT NULL DEFAULT false,
    "quizNudges" BOOLEAN NOT NULL DEFAULT false,
    "dailyReminderTime" TEXT NOT NULL DEFAULT '20:00',
    "timezone" TEXT,
    "quietHoursStart" TEXT NOT NULL DEFAULT '22:00',
    "quietHoursEnd" TEXT NOT NULL DEFAULT '08:00',
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "NotificationPreference_pkey" PRIMARY KEY ("userId")
);

DO $$ BEGIN
  ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
