#!/usr/bin/env bash
# Creates the dedicated `genui` Postgres role plus the genui_loom and
# genui_domain databases, then loads app tables and the sales+inventory seed.
# Idempotent: safe to re-run (re-runs reset the domain seed data).
#
# PORT: this script defaults PGPORT to 5432 (a system Postgres). The dedicated local cluster
# started by `pnpm db:local:start` (scripts/pg-local.sh) listens on 5433, so for it run
#   PGPORT=5433 pnpm db:setup
# (or put PGPORT=5433 in .env, which this script sources). It connects as PGSUPERUSER
# (default postgres) with PGSUPERPASS (default empty - fine for the trust-auth local cluster);
# there is no interactive password prompt.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

PGBIN="${PGBIN:-/Library/PostgreSQL/17/bin}"
if [ ! -x "$PGBIN/psql" ]; then PGBIN="$(dirname "$(command -v psql)")"; fi
PGHOST="${PGHOST:-localhost}"
PGPORT="${PGPORT:-5432}"
SUPERUSER="${PGSUPERUSER:-postgres}"
GENUI_PG_PASSWORD="${GENUI_PG_PASSWORD:-genui_dev_password}"

echo "==> Target Postgres: ${PGHOST}:${PGPORT} (the local cluster is on 5433; set PGPORT=5433 for it)"
echo "==> Creating role 'genui' + databases (as superuser '$SUPERUSER'; password from PGSUPERPASS, default empty)"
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
