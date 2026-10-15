#!/usr/bin/env bash
# A dedicated Postgres cluster running under YOUR user account — no superuser
# password, no sudo, and it never touches the system EDB install on :5432.
# Uses the EDB binaries but its own data dir (~/.genui/pgdata) on port 5433 (GENUI_PG_LOCAL_PORT).
#
#   scripts/pg-local.sh start|stop|status
#
# To switch genUI back to the system Postgres later, just point DATABASE_URL_*
# in .env at :5432 and stop this cluster.
set -euo pipefail

PGBIN="${PGBIN:-/Library/PostgreSQL/17/bin}"
if [ ! -x "$PGBIN/pg_ctl" ]; then PGBIN="$(dirname "$(command -v pg_ctl)")"; fi
DATADIR="${GENUI_PGDATA:-$HOME/.genui/pgdata}"
PORT="${GENUI_PG_LOCAL_PORT:-5433}"

case "${1:-status}" in
  start)
    if [ ! -f "$DATADIR/PG_VERSION" ]; then
      echo "==> Initializing local cluster at $DATADIR (trust auth, owner 'postgres')"
      mkdir -p "$DATADIR"
      "$PGBIN/initdb" -D "$DATADIR" -U postgres --auth=trust -E UTF8 >/dev/null
    fi
    if "$PGBIN/pg_ctl" -D "$DATADIR" status >/dev/null 2>&1; then
      echo "==> Already running on port $PORT"
    else
      "$PGBIN/pg_ctl" -D "$DATADIR" -o "-p $PORT -k /tmp" -l "$DATADIR/server.log" start
    fi
    ;;
  stop)
    "$PGBIN/pg_ctl" -D "$DATADIR" stop
    ;;
  status)
    "$PGBIN/pg_ctl" -D "$DATADIR" status
    ;;
  *)
    echo "usage: $0 start|stop|status" >&2
    exit 1
    ;;
esac
