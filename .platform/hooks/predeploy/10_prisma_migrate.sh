#!/bin/bash
# Elastic Beanstalk predeploy hook: apply Prisma migrations before the new
# version is swapped in. Runs as root in /var/app/staging.
#
# INERT BY DEFAULT: does nothing unless prisma/MIGRATIONS_ENABLED exists in
# the deployed bundle. See docs/MIGRATIONS.md for the one-time baseline that
# must happen before that file is added.
#
# A non-zero exit makes EB abort the deployment and keep the old version.
# DATABASE_URL is read from the EB environment and is never printed.

set -uo pipefail

APP_DIR="${MIGRATE_APP_DIR:-/var/app/staging}"
GET_CONFIG="${EB_GET_CONFIG:-/opt/elasticbeanstalk/bin/get-config}"

log() { echo "[prisma-migrate] $*"; }

cd "$APP_DIR" || { log "cannot cd to $APP_DIR"; exit 1; }

if [ ! -f prisma/MIGRATIONS_ENABLED ]; then
  log "prisma/MIGRATIONS_ENABLED not present: migrations skipped"
  exit 0
fi

log "migrations enabled"

# Hooks do not always inherit the node PATH.
if ! command -v npx >/dev/null 2>&1; then
  for d in /opt/elasticbeanstalk/node-install/node-*/bin /usr/local/bin; do
    [ -x "$d/npx" ] && PATH="$d:$PATH" && break
  done
  export PATH
fi
command -v npx >/dev/null 2>&1 || { log "npx not found"; exit 1; }
[ -x node_modules/.bin/prisma ] || { log "prisma CLI missing from node_modules (must be a dependency)"; exit 1; }
[ -f prisma.config.ts ] || { log "prisma.config.ts missing from the bundle"; exit 1; }

# Pull only DATABASE_URL out of the EB environment (JSON). Never echo it.
if [ -z "${DATABASE_URL:-}" ]; then
  env_json="$("$GET_CONFIG" environment 2>/dev/null)" || { log "get-config failed"; exit 1; }
  if command -v jq >/dev/null 2>&1; then
    DATABASE_URL="$(printf '%s' "$env_json" | jq -r '.DATABASE_URL // empty')"
  else
    DATABASE_URL="$(printf '%s' "$env_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).DATABASE_URL||"")}catch(e){}})')"
  fi
  unset env_json
fi
[ -n "${DATABASE_URL:-}" ] || { log "DATABASE_URL is not set in the EB environment"; exit 1; }
export DATABASE_URL
export PRISMA_HIDE_UPDATE_MESSAGE=1

# Prisma prints the database host and may echo connection strings in errors.
scrub() { grep -v -E 'postgres(ql)?://|Datasource "'; }

log "migrate status (informational)"
npx prisma migrate status 2>&1 | scrub
# status exits 1 when migrations are pending; that is expected, deploy follows.

log "migrate deploy"
timeout 300 npx prisma migrate deploy 2>&1 | scrub
rc=${PIPESTATUS[0]}
if [ "$rc" -ne 0 ]; then
  log "FAILED (exit $rc). Deployment aborted; the previous version keeps serving."
  log "If the output mentions P3005 the database has not been baselined: see docs/MIGRATIONS.md."
  exit 1
fi
log "migrations applied"
