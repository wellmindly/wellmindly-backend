# Wellmindly backend

Node 20+, TypeScript (CommonJS), Express 5, Prisma 7 (`@prisma/adapter-pg`), PostgreSQL, zod, vitest + supertest. API for the student, counselor, university and admin apps. Workspace rules (never push to `main`, draft/non-draft PRs only, no production credentials) are in `../wellmindly-workspace/CLAUDE.md`.

## Commands

```bash
npm ci && npx prisma generate        # client is generated into src/generated/prisma (gitignored)
npm run dev                          # nodemon + ts-node on :5000
npm run build                        # tsc -p tsconfig.build.json (tests excluded) -> dist/
npx prisma migrate deploy && npx prisma db seed   # local/test DB setup
DATABASE_URL=postgresql://postgres@localhost:5432/wellmindly_test JWT_SECRET=test-secret npx vitest run src/tests
```

Tests need a **local Postgres** with a migrated `wellmindly_test` database (CI uses a postgres:16 service). Many tests mock `../lib/prisma`; some use the real DB, so a missing DB fails those. `src/tests/setup.ts` mocks the auth re-check. Access-control tests write `data/access-control.json`; run `git checkout data/access-control.json` before committing. Never commit `dist/` or `*.tsbuildinfo`.

## Structure

- `src/app.ts` middleware, rate limits, route mounting (`/api/auth|quizzes|students|admin|university|chat|contacts|talk`, `/api/v1/admin|counselors|students`).
- `src/routes/` handlers; `src/routes/v1/` counselor booking system. `src/services/` booking, slot generation, access control, counselor pipeline. `src/lib/` prisma client, jwt, crisis detection, hotlines, wellbeing bands. `src/utils/` mailer, email queue, jitsi, s3, reminders, response helpers. `src/config/env.ts` zod-validated env.
- `prisma/schema.prisma`, `prisma/migrations/`, `prisma/data/hotlines.json`, `data/access-control.json` (shipped in the deploy zip).

## Deploy

Merge to `main` triggers `.github/workflows/deploy.yml`: build, zip `dist prisma data package.json package-lock.json .ebextensions`, assume the AWS role `wellmindly-deploy-backend` via GitHub OIDC, deploy to Elastic Beanstalk (`wellmindly-backend` / `wellmindly-backend-env`, ap-south-1). Production deploys on merge, so work on a branch and leave merging to the owner. PR CI (`ci.yml`) runs build, `migrate deploy`, seed and vitest.

## Migrations

Production schema changes are not applied by the deploy yet. The plan (an inert EB predeploy hook plus a one-time baseline run by the owner) is in `docs/MIGRATIONS.md` once that PR is merged. Until then, write additive, idempotent migrations (`IF NOT EXISTS`) and say in the PR that the owner must run them. Never use `prisma db push` against production.

Backlog (not additive, needs an owner snapshot first): drop `User.faculty` and its CHECK constraint. It is no longer collected (privacy policy 2026-12-23) and nothing reads or writes it.

## Environment variables (names only; never commit values)

Required: `DATABASE_URL`, `JWT_SECRET`. Optional: `PORT`, `ALLOWED_ORIGINS`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_IDS`, `GOOGLE_CLIENT_SECRET`, `APPLE_BUNDLE_ID`, `APPLE_CLIENT_IDS`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`, `APPLE_TOKEN_KEY` (Apple token revocation on account deletion runs only when these four are set; `APPLE_TOKEN_KEY` is 32 random bytes, base64 or hex, that encrypt the stored refresh token, see `src/lib/appleTokenCrypto.ts`), `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `RESEND_API_KEY`, `CONTACT_NOTIFY_TO`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `CHAT_SESSION_MAX_REQUESTS`, `RATE_LIMIT_MAX`, `AUTH_RATE_LIMIT_MAX`, `ENABLE_REMINDER_SCHEDULER`, `AWS_REGION`, `AWS_S3_BUCKET`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `S3_UPLOADS`, `COUNSELOR_PORTAL_URL`, `STUDENT_PORTAL_URL`, `ADMIN_PORTAL_URL`, `JITSI_DOMAIN`, `JITSI_APP_ID`, `JITSI_APP_SECRET`, `FCM_SERVICE_ACCOUNT_JSON`, `FCM_PROJECT_ID` (push; unset means pushes are recorded in-app only, see `src/services/pushSender.ts`), `WAITLIST_RATE_LIMIT_*`, `CAPTCHA_SECRET_KEY`, `WAITLIST_FORM_TOKEN_REQUIRED`, `ENABLE_DOUBLE_OPT_IN`, `TRUST_PROXY`, `TRUST_CLOUDFRONT`, `DOTENV_NO_OVERRIDE`. `.env` wins over the shell unless `DOTENV_NO_OVERRIDE=1`. See `.env.example`.

## Crisis detection (safety critical)

`src/lib/crisisDetection.ts` is the deterministic, no-AI, no-network detector shared by TalkMindly and WriteMindly chat (`routes/chat.ts`, `routes/talk.ts`, `utils/ai.ts`). Review rules:
- **Recall wins.** A false positive shows an unneeded helpline; a false negative can cost a life. When in doubt a phrase is in. Never narrow a pattern to cut false positives without the owner's say-so.
- `LEGACY_CRISIS_PATTERNS` (the original TalkMindly regexes) are kept **verbatim**; never edit or remove them, only add.
- Every change needs cases in `src/tests/crisisDetection.test.ts` (and the chat/talk crisis tests) for both the new match and the phrases deliberately not matched. The crisis response must still work when the AI is down.
- Hotlines come from `prisma/data/hotlines.json` via the seeder; the production table can be stale, so check it after editing the JSON.
- `/api/students/hotlines` serves the JSON file (loaded at startup by `lib/hotlines.ts`); the DB table is only a fallback if the file cannot be read. So a deploy of the JSON changes the live crisis page; the seeder/table does not matter unless the file fails to load.
- Link health: `npx ts-node scripts/check-hotline-links.ts` (add `--json` for raw output) probes every `website`, retries once, and reports OK / REDIRECTED / UNVERIFIED (403/429 bot blocking) / DEAD. It exits 1 on DEAD. Run it from a normal network (some sites block cloud IPs), and never change phone numbers based on it.

## University privacy: k = 10

`lib/universityCohort.ts` `MIN_COHORT_SIZE = 10` (used by `routes/university.ts`): nothing shown to a university may describe fewer than 10 distinct students, and hidden remainders are suppressed too (complementary suppression in `partitionCells`). Do not add university endpoints, filters or exports that bypass it.
- Campus mood trends: 12 complete weeks of daily check-ins (rating only), each week and each band 10+ students or hidden; averages rounded to 0.5, shares to 5%.
- `?groupBy=yearOfStudy` is the only group view; any other value (faculty included) gets a 400. Faculty is no longer collected (privacy policy 2026-12-23; the old column is never read, written or returned, and only `lib/prisma.ts` may name it in code). Never bring back a second dimension: two partitions of the same students (year and faculty) can be subtracted to isolate groups of 1-9, so never add a second dimension or a cross filter. PREFER_NOT and null form one "not given" group. Group sizes, group weeks and group assessment figures each go through `partitionCells` across all groups. Groups get students and average only, never band shares (a groups x bands table can be differenced). Year (and the old faculty column) are omitted from every user query by default (`lib/prisma.ts`); `dataExposure.test.ts` limits which files may name them.
- Known limit: groups use the student's current year, so a student who changes year moves for past weeks too; comparing answers from before and after can shift a past week by one student (averages rounded to 0.5 blur this).
- Tests: `universityCohort.test.ts`, `universityMoodTrends.test.ts` (attacker-style property tests, and a cross-dimension solver that checks no second dimension exists).

## Gotchas

- Counselor sessions use public Jitsi rooms (`meet.jit.si/wellmindly-counseling-<uuid>`, random UUID stored in `CounselorSession.meetingLink`); JWTs are only added when `JITSI_APP_SECRET` is set.
- Sign-in lockout, one-time codes and the counselor reset-link throttle live in the `AuthThrottle` table (`src/lib/authThrottleStore.ts`), keyed by an HMAC of the email; they fall back to process memory only if the database cannot be used. Unit tests that mock prisma get the memory store automatically.
- Some schema is still created at boot (`services/contactSchema.ts`, `services/accessControl.ts`), outside Prisma migrations.
- Do not log or return raw quiz answers or chat text in admin/university responses (`dataExposure.test.ts`).
- Never print backend environment variables or application logs into CI or workflow output.
