# Database migrations

Production schema changes go through `prisma migrate deploy`, run by an Elastic
Beanstalk predeploy hook before a new version is swapped in. The hook ships
**inert**: it does nothing until the one-time baseline below is done and
`prisma/MIGRATIONS_ENABLED` is added.

## How it works

- Hook: `.platform/hooks/predeploy/10_prisma_migrate.sh` (runs as root in
  `/var/app/staging`).
- If `prisma/MIGRATIONS_ENABLED` is not in the bundle, it exits 0 immediately.
- If it is, it reads `DATABASE_URL` from the EB environment
  (`/opt/elasticbeanstalk/bin/get-config environment`, value never printed),
  runs `npx prisma migrate status` (informational), then
  `npx prisma migrate deploy` (300 s timeout). Output lines containing
  connection strings or the datasource host are filtered.
- A non-zero exit makes EB abort the deployment; the previous version keeps
  serving.
- The deploy zip includes `.platform` and `prisma.config.ts`; `prisma` is a
  runtime dependency so the CLI is installed on the instance.
- The hook is under `hooks/` only (code deploys). It deliberately does not run
  on environment-variable-only changes (`confighooks/`).

Kill switch: delete `prisma/MIGRATIONS_ENABLED` in a PR, or on the instance
`rm /var/app/staging/prisma/MIGRATIONS_ENABLED` before a manual redeploy.

## Reaching production from the laptop (SSM tunnel)

The production database is not publicly accessible. Every laptop step in this
file goes through the SSM port-forwarding tunnel in `wellmindly-infra`
`docs/runbooks.md` ("Reach the database (SSM tunnel)"): the database appears on
`localhost:5433`. Confirm the AWS account is 483591406664 before opening it.

The database requires SSL, and through the tunnel its certificate names the RDS
host, not `localhost`, so each client is told to encrypt without checking the
name. Set these only in the terminal you are using, never in a committed `.env`:

- `DATABASE_URL` for the **Prisma CLI** (`migrate status`, `migrate resolve`,
  `migrate deploy`, `db execute`; its engine verifies the certificate):
  `postgresql://postgres:<password>@localhost:5433/wellmindly?sslmode=require&sslaccept=accept_invalid_certs`
  (confirm on the laptop).
- `PSQL_URL` for **psql** (libpq rejects the `sslaccept` parameter):
  `postgresql://postgres:<password>@localhost:5433/wellmindly?sslmode=require`.
- `scripts/clear-talkmindly.ts` and `scripts/reset-uni-pass.ts` build their own
  node-postgres client with SSL always on, so `localhost:5433` works for them.
- Code importing `src/lib/prisma.ts` (`scripts/audit-and-deduplicate.ts`,
  `scripts/restore-and-classify-subscribers.ts`, `prisma/seed-hotlines.ts`) turns
  SSL **off** for `localhost` / `127.0.0.1` URLs, and the database refuses that.
  Only for those, use the hosts-file alias `prod-db-tunnel` from the infra
  runbook instead of `localhost` (confirm on the laptop). None of the steps
  below need it.

> **Through the tunnel, never run `prisma migrate dev`, `prisma migrate reset`,
> `prisma db push` or `prisma db seed`. They treat localhost as a local database.
> Close the terminal when done.** The seed (`prisma/seed.ts`) is never run
> against production. `src/lib/seedGuard.ts` and `prisma.config.ts` refuse these
> commands and the seed on port 5433 and on `prod-db-tunnel` (#113), but do not
> rely on it.

## One-time baseline (owner, from the laptop)

Production was built with `prisma db push` and has probably never had its
history recorded, so `migrate deploy` would fail with P3005 until the early
migrations are marked as applied. Confirm the AWS account is 483591406664 first.

1. Snapshot the database first: Operations workflow in the infra repo, task
   `snapshot-database`. This is the rollback anchor.
2. Open the tunnel and set `DATABASE_URL` and `PSQL_URL` as in "Reaching
   production from the laptop" above. From a checkout of this repo:
   ```
   npx prisma migrate status
   psql "$PSQL_URL" -c 'select migration_name, finished_at from _prisma_migrations'
   ```
   The table may not exist. Skip any `resolve` below that is already recorded.
3. Mark as applied the migrations whose schema already exists in production
   (verify with `\d "<Table>"` if unsure):
   ```
   for m in 20260529184213_init \
            20260704140251_add_talkmindly_models \
            20261020_add_access_control_tables \
            20261030_newsletter_waitlist_duplicate_prevention; do
     npx prisma migrate resolve --applied "$m"
   done
   ```
4. Do **not** resolve the last three. They are idempotent (`IF NOT EXISTS`,
   guarded `DO` blocks, a guarded data `UPDATE`), so `migrate deploy` is safe
   whether or not production already has their objects:
   - `20261109000000_baseline_undocumented_schema`: booking, audit and
     notification tables, User columns, enum values. Production may have these
     from `db push`; this migration fills any gaps.
   - `20261114000000_add_apple_id`: `User.appleId` and its unique index.
     Check with `\d "User"`; the code already depends on this column.
   - `20261123000000_close_activated_counselor_invitations`: data-only backfill.
5. Run `npx prisma migrate deploy`, then check
   `psql "$PSQL_URL" -c '\d "User"'` shows `appleId` and
   `User_appleId_key`, and `migrate status` reports the database is up to date.
6. Open a PR that adds an empty file `prisma/MIGRATIONS_ENABLED`. Its deploy is
   the first to run the hook (a no-op, nothing pending). From then on every
   deploy applies pending migrations before the swap.

## Adding a migration afterwards

Write it so the previous app version still works against the new schema
(additive: new nullable columns, new tables). Ship it in the same PR as the code
that needs it; the hook applies it before the new code serves traffic.

## Rollback

- App: roll back the EB version (infra `docs/runbooks.md`,
  `update-environment --version-label <label>`). Additive migrations are
  ignored by the older code.
- Migrations are forward-only. There is no automatic down-migration. Prisma does
  **not** wrap a migration file in one transaction (only 20261030 has its own
  BEGIN/COMMIT): statements that ran before a failure stay applied. That is why
  every statement here must be guarded (`IF NOT EXISTS`, `DO` blocks), so a
  re-run after a partial failure is safe. The failed hook leaves the old version serving.
- Data loss or a bad migration: restore the pre-change snapshot to a **new**
  instance and cut over, only with the owner.
- A failing hook blocks all deploys until fixed or disabled (kill switch above).
- After a failed migration, Prisma records it as failed and every later
  `migrate deploy` stops with **P3009**. Recovery (owner, from the laptop,
  through the SSM tunnel, with `DATABASE_URL` and `PSQL_URL` set as in
  "Reaching production from the laptop"):
  1. Take a snapshot first, as in step 1 of the baseline above (Operations
     workflow, task `snapshot-database`, account 483591406664).
  2. `npx prisma migrate status` to see which migration failed and why.
  3. Check by hand what the failed migration already applied (`\d "Table"` in
     `psql "$PSQL_URL"`, or a `SELECT` on `information_schema.columns` / `pg_indexes`). Only `IF NOT EXISTS` / guarded statements are safe
     to run twice; an unguarded statement that already ran will fail again.
  4. Fix the cause:
     - Transient (lock timeout, connection drop): no file change; retry off-hours.
     - Bad statement: fix **the failed migration's own file** in a PR (it was
       never applied, so this is allowed). A fix in a new migration never runs,
       because Prisma retries the failed one first and stops again.
  5. `npx prisma migrate resolve --rolled-back <migration_name>`. This only
     edits the `_prisma_migrations` table; it does not undo any schema change.
  6. Redeploy (re-run the backend deploy workflow, or merge the fix). The hook
     applies the migration again. If it fails again, repeat from step 2
     (another `--rolled-back` is needed each time).

## Erasure from AdminModerationLog

`AdminModerationLog` is append-only: a trigger (`AdminModerationLog_append_only`)
rejects every UPDATE and DELETE, so the app and the API can never remove a row.
It holds only ids, actions, admin id and name, and a `hasNote` flag (never post
text or admin notes; those live in `AuditLog` and the Talk tables, which can be
erased). If rows must still be erased (for example an erasure request naming an
admin), that needs the owner and is done in a migration, never by hand:

1. Snapshot the database first (infra Operations workflow, `snapshot-database`).
2. Write a migration that, in one transaction, disables the trigger, deletes
   exactly the rows concerned, and re-enables the trigger:
   ```sql
   ALTER TABLE "AdminModerationLog" DISABLE TRIGGER "AdminModerationLog_append_only";
   DELETE FROM "AdminModerationLog" WHERE "actorId" = '<id>';  -- the exact rows only
   ALTER TABLE "AdminModerationLog" ENABLE TRIGGER "AdminModerationLog_append_only";
   ```
3. Ship it as its own PR with the owner's approval; the predeploy hook applies
   it. Check afterwards that the trigger is enabled again
   (`SELECT tgenabled FROM pg_trigger WHERE tgname = 'AdminModerationLog_append_only'` returns `O`).

## Other schema writers

The app still runs some boot-time `CREATE ... IF NOT EXISTS` code
(`src/services/contactSchema.ts`, `src/services/accessControl.ts`). These are
unchanged by this hook.
