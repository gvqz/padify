#!/usr/bin/env python3
"""Weekly off-site copy of the box's nightly Turso dump — with proof.

Runs from GitHub Actions ("Off-site backup (weekly)" workflow) and locally.
Same credentials as deploy_box.py (imported): the deploy key is the ONLY
secret — no Turso tokens ride this path at all.

    AD_SSH_KEY          private key (OpenSSH format)            [required]
    AD_SSH_HOST         defaults: ssh-functionhost.alwaysdata.net
    AD_SSH_USER         defaults: functionhost
    AD_SSH_KNOWN_HOSTS  optional known_hosts blob — pins the host key

What it does:

  1. Finds the newest ~/padify/server/backups/padify-db-*.sql.gz on the
     box (the 03:15 nightly job's output) and refuses anything older
     than 30 h — a stale "newest" dump means the NIGHTLY job is broken,
     and copying stale bytes off-site would paint a false green over it.
  2. Sets BACKUP_KEEP_DAYS=5 in server/.env, create-only. The box keeps
     five DAYS of nightly dumps for fast local restores; the off-site
     repo keeps five WEEKLY snapshots for disasters. backup.sh reads
     .env at run time, so no restart is involved.
  3. Downloads the dump (one SFTP session — the box throttles new
     channels hard).
  4. PROVES it restores: gunzip → stock sqlite3 → PRAGMA integrity_check
     → the full schema must be present (10 tables today) → row counts
     printed. A dump that cannot be restored is not a backup; the run
     goes red instead.

The workflow then commits the verified dump to the private
gvqz/padify-backups repo (scripts/offsite_backup.py stops at "verified
bytes on this runner"; the git step lives in the workflow, where the
push key lives).

Exit codes: 0 ok; nonzero otherwise (the remote freshness gates exit 4/5
through deploy_box.run's SystemExit; the run goes red either way, which
is the signal the workflow's failure issue rides on).
"""
import gzip
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from deploy_box import connect, run  # noqa: E402 — same hardened channel

EXPECTED_TABLES = 10  # users, notes, sessions, shares, attachments, sync_counters,
                     # music_resolutions, device_pairings, device_pairing_claims,
                     # user_music (joined the original nine)

REMOTE_SCRIPT = r"""
set -u
DIR="$HOME/padify/server/backups"
ENVF="$HOME/padify/server/.env"
LOG() { printf '[box] %s\n' "$*"; }

NEW="$(ls -1t "$DIR"/padify-db-*.sql.gz 2>/dev/null | head -1)"
if [ -z "$NEW" ]; then
  echo "no padify-db-*.sql.gz under $DIR — the nightly 03:15 job is not producing dumps" >&2
  exit 4
fi
if [ -z "$(find "$NEW" -mmin -1800 2>/dev/null)" ]; then
  echo "stale: newest dump $NEW is older than 30h — the nightly job likely died" >&2
  ls -la "$DIR" | tail -5 >&2
  exit 5
fi
LOG "newest nightly dump: $NEW ($(du -h "$NEW" | cut -f1))"

# Local retention: five days of nightlies. Create-only — an operator's
# explicit line always wins. backup.sh reads .env at run time.
if [ -f "$ENVF" ] && ! grep -q '^BACKUP_KEEP_DAYS=' "$ENVF"; then
  cp "$ENVF" "$ENVF.bak-offsite"
  printf '\n# Managed by scripts/offsite_backup.py (GitHub Actions) — local dump retention\nBACKUP_KEEP_DAYS=5\n' >> "$ENVF"
  chmod 600 "$ENVF"
  LOG "BACKUP_KEEP_DAYS=5 appended to server/.env (backup at .env.bak-offsite; effective at tonight's run)"
fi

printf 'DUMP_PATH=%s\n' "$NEW"
exit 0
"""


def output(name: str, value: str) -> None:
    print(f"{name}={value}")
    gho = os.environ.get("GITHUB_OUTPUT")
    if gho:
        with open(gho, "a", encoding="utf-8") as handle:
            handle.write(f"{name}={value}\n")


def verify_restore(dump_path: str) -> None:
    """gunzip → sqlite3 → integrity + schema checks. Raises on any doubt."""
    if shutil.which("sqlite3") is None:
        raise RuntimeError("sqlite3 CLI not found on this runner")
    with tempfile.TemporaryDirectory(prefix="padify-restore-") as workdir:
        sql_path = os.path.join(workdir, "dump.sql")
        db_path = os.path.join(workdir, "restored.db")
        with gzip.open(dump_path, "rb") as src, open(sql_path, "wb") as dst:
            shutil.copyfileobj(src, dst)
        # A dump KILLED mid-stream still gzips cleanly and restores as
        # valid SQL with a complete schema — a "verified" backup that
        # silently misses rows. `sqlite3 .dump` wraps everything in
        # BEGIN TRANSACTION; … COMMIT; — a complete dump's last line is
        # that COMMIT. Anything else is a cut stream: fail the proof.
        with open(sql_path, "rb") as handle:
            tail = handle.read()[-64:].decode(errors="replace").strip()
        if not tail.endswith("COMMIT;"):
            raise RuntimeError(
                "the dump's stream is cut (its last line is not the dump's "
                f"terminating COMMIT: {tail[-40:]!r}) — a partial backup is "
                "worse than none"
            )
        with open(sql_path, "rb") as sql_file:
            proc = subprocess.run(
                ["sqlite3", db_path], stdin=sql_file, capture_output=True, timeout=600
            )
        if proc.returncode != 0:
            raise RuntimeError(
                "sqlite3 rejected the dump: "
                + proc.stderr.decode(errors="replace")[:500]
            )
        con = sqlite3.connect(db_path)
        try:
            integrity = con.execute("PRAGMA integrity_check").fetchone()[0]
            tables = con.execute(
                "SELECT count(*) FROM sqlite_master "
                "WHERE type='table' AND name NOT LIKE 'sqlite_%'"
            ).fetchone()[0]
            print(f"[restore] integrity_check: {integrity}")
            print(f"[restore] tables: {tables} (schema expects {EXPECTED_TABLES})")
            for table in ("users", "notes", "attachments", "sessions"):
                count = con.execute(f'SELECT count(*) FROM "{table}"').fetchone()[0]
                print(f"[restore] {table}: {count} rows")
            if integrity != "ok":
                raise RuntimeError(f"integrity_check said: {integrity}")
            if tables < EXPECTED_TABLES:
                raise RuntimeError(
                    f"only {tables} tables restored (expected {EXPECTED_TABLES}) — "
                    "the dump is missing schema"
                )
        finally:
            con.close()


def main() -> int:
    client = connect()
    try:
        out = run(client, REMOTE_SCRIPT, timeout=120)
        print(out)
        remote_dump = ""
        for line in out.splitlines():
            if line.startswith("DUMP_PATH="):
                remote_dump = line.partition("=")[2].strip()
        if not remote_dump:
            raise SystemExit("the remote script did not name a dump — aborting")
    finally:
        # Keep the SSH session for the download below only when it is needed;
        # a single connection is reused for find + fetch (channel throttling).
        pass

    # Download over the same connection before closing it.
    sftp = client.open_sftp()
    local_dir = tempfile.mkdtemp(prefix="padify-offsite-")
    local_dump = os.path.join(local_dir, os.path.basename(remote_dump))
    try:
        sftp.get(remote_dump, local_dump)
    except Exception as exc:  # noqa: BLE001 — reported as exit code 7
        print(f"[sftp] download failed: {exc}", file=sys.stderr)
        return 7
    finally:
        sftp.close()
        client.close()

    size = os.path.getsize(local_dump)
    if size < 256:  # backup.sh's own minimum — refuse suspiciously small
        print(f"[sftp] {local_dump} is only {size} bytes — refusing", file=sys.stderr)
        return 6
    output("dump_path", local_dump)
    output("dump_name", os.path.basename(remote_dump))
    output("dump_bytes", str(size))

    try:
        verify_restore(local_dump)
    except Exception as exc:  # noqa: BLE001 — exit code 6, run goes red
        print(f"[restore] FAILED: {exc}", file=sys.stderr)
        return 6
    print(f"[restore] the dump restores cleanly — {size} bytes, verified")
    return 0


if __name__ == "__main__":
    sys.exit(main())
