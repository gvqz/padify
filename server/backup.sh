#!/usr/bin/env bash
# Padify database backup — the durable copy of every synced note lives in
# this one database, and nothing else holds a second copy. This script is
# the safety net: a gzipped SQL dump written before anything can go wrong
# (a bad deploy, a deleted database, a migration that went sideways).
#
# Usage:
#   server/backup.sh [output-dir]        # default: ./backups next to this script
#
# Environment (same variables the API reads — the script loads the
# server's own .env first, so scheduled environments that start with a
# clean slate still see them):
#   TURSO_DATABASE_URL    libsql://… or https://… → dumps through the
#                         stdlib pipeline client in turso-dump.py (needs
#                         TURSO_AUTH_TOKEN); file:… or unset → plain
#                         sqlite3 dump of that file
#   TURSO_AUTH_TOKEN      (Turso only) a token with read access
#
# Retention: dumps older than BACKUP_KEEP_DAYS (default 14) are deleted.
#
# OFF-SITE COPIES — the one gap this script cannot close on its own: the
# default output lives on the SAME HOST (and filesystem) as the database,
# so a lost box is a lost database AND every backup in one event. Set
# BACKUP_OFFSITE_CMD to a command that copies $OUT_FILE off the host
# (rclone, scp, an object-store CLI — whatever the host has):
#
#   BACKUP_OFFSITE_CMD='rclone copy "%%BACKUP_PATH%%" remote:padify-backups/'
#
# The literal %%BACKUP_PATH%% is replaced with the dump's path; a failed
# off-site copy FAILS the backup run (exit 1) — a silent off-site gap is
# a false green, exactly what the deploy's health verification exists to
# prevent. An unset variable keeps the script's old behavior, but the
# log line below says so every time.
#
# Cron — nightly at 03:15, keeping a log:
#   15 3 * * * cd /path/to/padify/server && ./backup.sh >> backups/backup.log 2>&1
set -euo pipefail

cd "$(dirname "$0")"

# Scheduled environments (cron, panel tasks) do not inherit the API's env;
# load the server's own .env so TURSO_* reaches the dump paths below.
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

OUT_DIR="${1:-backups}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

mkdir -p "$OUT_DIR"

URL="${TURSO_DATABASE_URL:-}"
OUT_FILE="$OUT_DIR/padify-db-$STAMP.sql.gz"

dump_turso() {
  : "${TURSO_DATABASE_URL:?TURSO_DATABASE_URL is required to dump a Turso database}"
  : "${TURSO_AUTH_TOKEN:?TURSO_AUTH_TOKEN is required to dump a Turso database}"
  command -v python3 >/dev/null 2>&1 || {
    echo "backup.sh: python3 is required to dump a Turso database" >&2
    exit 1
  }
  # The turso CLI's shell needs an interactive platform login; the stdlib
  # dumper speaks the same HTTP pipeline as server/db.ts with just the token.
  python3 "$(dirname "$0")/turso-dump.py"
}

dump_local() {
  command -v sqlite3 >/dev/null 2>&1 || {
    echo "backup.sh: sqlite3 is not installed (apt install sqlite3 / brew install sqlite)" >&2
    exit 1
  }
  # Default mirrors server/db.ts: server/local.db when no URL is set.
  local db_path
  db_path="${URL#file:}"
  db_path="${db_path:-local.db}"
  sqlite3 "$db_path" .dump
}

if [[ "$URL" =~ ^(libsql|https?):// ]]; then
  dump_turso | gzip -c >"$OUT_FILE"
else
  dump_local | gzip -c >"$OUT_FILE"
fi

# The dump holds every note in the account — group-readable is plenty
# (the restricted functionhost_3 account can verify backups), world-readable
# is not. The cron runs with a permissive umask, so set the mode explicitly.
chmod 640 "$OUT_FILE"

# A dump that failed halfway through is worse than no dump — it looks like
# a backup. Refuse to keep anything suspiciously small.
MIN_BYTES=256
if [[ "$(wc -c <"$OUT_FILE")" -lt "$MIN_BYTES" ]]; then
  echo "backup.sh: $OUT_FILE is suspiciously small — removing it (dump likely failed)" >&2
  rm -f "$OUT_FILE"
  exit 1
fi

# The size floor only catches total failures. A dump KILLED mid-stream
# (a locked database, a dying sqlite3) still gzips cleanly and restores
# as valid SQL with a complete schema — a backup that silently misses
# rows, the worst shape there is. `sqlite3 .dump` wraps everything in
# BEGIN TRANSACTION; … COMMIT; — a complete dump's last line is that
# COMMIT. Anything else means the stream was cut: refuse to keep it.
# (pipefail above already turns sqlite3's own exit code into a failure;
# this catches the cuts that exit 0 — SIGPIPE mid-table, a killed
# pipeline stage.)
LAST_SQL_LINE="$(gunzip -c "$OUT_FILE" | tail -n 1 || true)"
if [[ "$LAST_SQL_LINE" != "COMMIT;" ]]; then
  echo "backup.sh: $OUT_FILE is a truncated dump (last line: '$LAST_SQL_LINE') — removing it" >&2
  rm -f "$OUT_FILE"
  exit 1
fi

# Retention: keep the newest BACKUP_KEEP_DAYS days of dumps.
find "$OUT_DIR" -name 'padify-db-*.sql.gz' -type f -mtime +"$KEEP_DAYS" -delete

# The off-site copy — a backup that only exists on the machine it backs
# up is a hypothesis, not a copy. See the header for the contract: unset
# logs the gap loudly, a failed copy fails the run, a success says where
# it went.
if [ -n "${BACKUP_OFFSITE_CMD:-}" ]; then
  RESOLVED_CMD="${BACKUP_OFFSITE_CMD//%%BACKUP_PATH%%/$OUT_FILE}"
  if eval "$RESOLVED_CMD"; then
    echo "backup.sh: off-site copy ran (${RESOLVED_CMD%% *})"
  else
    echo "backup.sh: OFF-SITE COPY FAILED — $OUT_FILE exists only on this host" >&2
    exit 1
  fi
else
  echo "backup.sh: warning — no BACKUP_OFFSITE_CMD set; the dump exists only on this host" >&2
fi

echo "backup.sh: wrote $OUT_FILE ($(du -h "$OUT_FILE" | cut -f1))"
