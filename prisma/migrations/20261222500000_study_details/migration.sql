-- Additive and idempotent: safe to run more than once. Applied by `prisma migrate deploy` in the
-- EB predeploy hook (prisma/MIGRATIONS_ENABLED is present). Two new nullable columns with CHECK
-- constraints; no existing column or row changes, so the previous app version is unaffected.
--
-- Optional study details a student may give (year of study, faculty). NULL = not given.
-- Allowed values match src/lib/studyDetails.ts.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "yearOfStudy" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "faculty" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'User_yearOfStudy_check') THEN
    ALTER TABLE "User" ADD CONSTRAINT "User_yearOfStudy_check"
      CHECK ("yearOfStudy" IS NULL OR "yearOfStudy" IN ('FIRST', 'SECOND', 'THIRD', 'FOURTH_PLUS', 'POSTGRADUATE', 'PREFER_NOT'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'User_faculty_check') THEN
    ALTER TABLE "User" ADD CONSTRAINT "User_faculty_check"
      CHECK ("faculty" IS NULL OR "faculty" IN ('ARTS_HUMANITIES', 'BUSINESS', 'ENGINEERING_TECH', 'HEALTH_MEDICINE', 'LAW', 'SCIENCES', 'SOCIAL_SCIENCES', 'OTHER', 'PREFER_NOT'));
  END IF;
END $$;
