#!/usr/bin/env bash
# Creates the dedicated `genui` Postgres role plus the genui_loom and
# genui_domain databases, then loads app tables and the sales+inventory seed.
# Idempotent: safe to re-run (re-runs reset the domain seed data).
#
# PORT: this script defaults PGPORT to 5432 (a system Postgres). The dedicated local cluster
# started by `pnpm db:local:start` (scripts/pg-local.sh) listens on 5433, so for it run
#   PGPORT=5433 pnpm db:setup
# (or put PGPORT=5433 in .env, which this script sources). Precedence: command line > .env > default.
# `scripts/db-setup.sh --print-target` prints the resolved target and exits before connecting. It is an
# ARGUMENT on purpose (no env knob): a variable could be flipped by .env and silently change a destructive run.
# It connects as PGSUPERUSER
# (default postgres) with PGSUPERPASS (default empty - fine for the trust-auth local cluster);
# there is no interactive password prompt. The script never prints PGSUPERPASS (xtrace is also suspended
# while it is handled). The final "Done" URLs DO include the genui role password (GENUI_PG_PASSWORD),
# on purpose: the output is meant to be pasted into .env.
set -euo pipefail
cd "$(dirname "$0")/.."

# Precedence for PGHOST / PGPORT / PGSUPERUSER / PGSUPERPASS: command line > .env > default.
# (bash 3.2 compatible: no associative arrays.) Snapshot what the caller exported, source .env,
# then restore the caller's values.
# Suspend xtrace so `bash -x` never traces the password; restore only if it was on.
xt=0
case $- in *x*) xt=1;; esac
{ set +x; } 2>/dev/null
for v in PGHOST PGPORT PGSUPERUSER PGSUPERPASS; do
  if [ -n "${!v+x}" ]; then
    eval "CLI_$v=\${$v}; CLISET_$v=1"
  fi
done
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi
resolve() { # name default -> sets $name and src_$name
  local v="$1" def="$2" cs="CLISET_$1" cv="CLI_$1"
  if [ -n "${!cs+x}" ]; then printf -v "$v" '%s' "${!cv}"; printf -v "src_$v" '%s' "command line"
  elif [ -n "${!v+x}" ]; then printf -v "src_$v" '%s' ".env"
  else printf -v "$v" '%s' "$def"; printf -v "src_$v" '%s' "default"; fi
}
resolve PGHOST localhost
resolve PGPORT 5432
resolve PGSUPERUSER postgres
resolve PGSUPERPASS ""
export PGHOST PGPORT PGSUPERUSER PGSUPERPASS
if [ "$xt" = 1 ]; then set -x; fi

PGBIN="${PGBIN:-/Library/PostgreSQL/17/bin}"
SUPERUSER="$PGSUPERUSER"
GENUI_PG_PASSWORD="${GENUI_PG_PASSWORD:-genui_dev_password}"

# Printed BEFORE anything destructive (this script resets the domain seed data). Never prints a password.
echo "==> Target Postgres: ${PGHOST}:${PGPORT} as '$SUPERUSER'"
echo "    PGHOST from ${src_PGHOST}; PGPORT from ${src_PGPORT}; PGSUPERUSER from ${src_PGSUPERUSER}; PGSUPERPASS from ${src_PGSUPERPASS}"
echo "    (the local cluster is on 5433: PGPORT=5433 pnpm db:setup)"
if [ "${1:-}" = "--print-target" ]; then exit 0; fi

if [ ! -x "$PGBIN/psql" ]; then PGBIN="$(dirname "$(command -v psql)")"; fi
echo "==> Creating role 'genui' + databases (as superuser '$SUPERUSER'; password from PGSUPERPASS, default empty)"
{ set +x; } 2>/dev/null
PGPASSWORD="${PGSUPERPASS:-}" "$PGBIN/psql" -h "$PGHOST" -p "$PGPORT" -U "$SUPERUSER" -d postgres -v ON_ERROR_STOP=1 <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'genui') THEN
    CREATE ROLE genui LOGIN PASSWORD '${GENUI_PG_PASSWORD}';
  ELSE
    ALTER ROLE genui LOGIN PASSWORD '${GENUI_PG_PASSWORD}';
  END IF;
END \$\$;
SELECT 'CREATE DATABASE genui_loom OWNER genui'
  WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'genui_loom')\gexec
SELECT 'CREATE DATABASE genui_domain OWNER genui'
  WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'genui_domain')\gexec
SQL

echo "==> Loading app tables into genui_loom"
PGPASSWORD="$GENUI_PG_PASSWORD" "$PGBIN/psql" -h "$PGHOST" -p "$PGPORT" -U genui -d genui_loom \
  -v ON_ERROR_STOP=1 -q -f scripts/app-tables.sql

echo "==> Seeding sales + inventory data into genui_domain (90 days)"
PGPASSWORD="$GENUI_PG_PASSWORD" "$PGBIN/psql" -h "$PGHOST" -p "$PGPORT" -U genui -d genui_domain \
  -v ON_ERROR_STOP=1 -q -f scripts/seed-domain.sql

PGPASSWORD="$GENUI_PG_PASSWORD" "$PGBIN/psql" -h "$PGHOST" -p "$PGPORT" -U genui -d genui_domain -t -A \
  -c "SELECT 'orders: ' || count(*) FROM orders" \
  -c "SELECT 'inventory snapshots: ' || count(*) FROM inventory_snapshots"

echo "==> Done. Connection URLs (put in .env):"
echo "    DATABASE_URL_LOOM=postgres://genui:${GENUI_PG_PASSWORD}@${PGHOST}:${PGPORT}/genui_loom"
echo "    DATABASE_URL_DOMAIN=postgres://genui:${GENUI_PG_PASSWORD}@${PGHOST}:${PGPORT}/genui_domain"
