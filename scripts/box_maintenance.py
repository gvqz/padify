#!/usr/bin/env python3
"""Weekly box upkeep over the deploy SSH channel — yt-dlp keepfresh.

Runs from GitHub Actions ("Box maintenance (yt-dlp keepfresh)" workflow) and
locally. The same credentials and host-key pinning as deploy_box.py (imported,
not duplicated): the deploy key is the ONLY secret.

    AD_SSH_KEY          private key (OpenSSH format)            [required]
    AD_SSH_HOST         defaults: ssh-functionhost.alwaysdata.net
    AD_SSH_USER         defaults: functionhost
    AD_SSH_KNOWN_HOSTS  optional known_hosts blob — pins the host key

What it does on the box (idempotent — a healthy nothing-to-do run is quiet):

  1. Upgrades yt-dlp. YouTube rotates its player and the bot-wall comes
     back every few weeks; a stale yt-dlp is THE classic "everything plays
     as a 30-second preview" cause (issue #184, 804 of one week's 502s).
     Three install channels, first workable wins:
       a. pip --user        — when this account owns ~/.local
       b. a private venv    — ~/.padify-tools/yt-dlp-venv (the usual case:
                              ~/.local was created by a different SSH user)
       c. pip --target + a wrapper script — the last resort
     If the winner is not on server/music.ts's default search path
     (PATH, ~/.local/bin), the script appends YTDLP_PATH=<bin> to
     ~/padify/server/.env (create-only, with a backup copy) — env is read
     at boot, and the site cold-boots ~12x/day, so the line lands within
     ~2 h without anyone restarting anything.
  2. Probes one real resolve through the new binary (the bot-wall test).
     Non-fatal: the box watchdog's music-degraded issue carries the
     runbook when real traffic confirms a wall.
  3. Retires legacy files from the 2026-12 audit: the one-shot
     spotify-fallback-watch.sh bootcheck, the empty ~/backup-test, and
     ~/.turso (an unused turso-CLI login — backup.sh reads server/.env,
     nothing on the box reads ~/.turso). All removals are printed.
  4. Prints the home filesystem usage and the newest local dumps, so the
     weekly run doubles as a slow-drift gauge.

Exit codes: 0 ok, 3 = yt-dlp could not be upgraded (the run goes red and
the workflow's failure step files a durable issue).
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from deploy_box import connect, run  # noqa: E402 — same hardened channel

REMOTE_SCRIPT = r"""
set -u
VENV="$HOME/.padify-tools/yt-dlp-venv"
TARGET="$HOME/.padify-tools/yt-dlp-target"
WRAPPER="$HOME/.padify-tools/yt-dlp"
ENVF="$HOME/padify/server/.env"
LOG() { printf '[box] %s\n' "$*"; }

# --- 1. yt-dlp upgrade ----------------------------------------------------
OLDBIN="$(command -v yt-dlp 2>/dev/null || true)"
[ -z "$OLDBIN" ] && [ -x "$HOME/.local/bin/yt-dlp" ] && OLDBIN="$HOME/.local/bin/yt-dlp"
[ -z "$OLDBIN" ] && [ -x "$VENV/bin/yt-dlp" ] && OLDBIN="$VENV/bin/yt-dlp"
OLD="none"
[ -n "$OLDBIN" ] && OLD="$(timeout 30 "$OLDBIN" --version 2>/dev/null | head -1)"
LOG "yt-dlp before: $OLD"

BIN=""
if [ -d "$HOME/.local" ] && [ -w "$HOME/.local" ]; then
  LOG "channel: pip --user (this account owns ~/.local)"
  if python3 -m pip install -U --user --no-cache-dir yt-dlp; then
    BIN="$HOME/.local/bin/yt-dlp"
  else
    LOG "pip --user failed — trying the next channel"
  fi
fi
if [ -z "$BIN" ] && python3 -c "import venv" >/dev/null 2>&1; then
  LOG "channel: private venv at $VENV"
  [ -x "$VENV/bin/pip" ] || python3 -m venv "$VENV" || LOG "venv creation failed"
  if [ -x "$VENV/bin/pip" ] && "$VENV/bin/pip" install -U --no-cache-dir --quiet yt-dlp; then
    BIN="$VENV/bin/yt-dlp"
  else
    LOG "venv pip failed — trying the last channel"
  fi
fi
if [ -z "$BIN" ] && python3 -m pip --version >/dev/null 2>&1; then
  LOG "channel: pip --target at $TARGET + wrapper"
  if python3 -m pip install -U --no-cache-dir --target "$TARGET" yt-dlp \
     && [ -d "$TARGET/yt_dlp" ]; then
    printf '#!/bin/sh\nPYTHONPATH="%s" exec python3 -m yt_dlp "$@"\n' "$TARGET" > "$WRAPPER"
    chmod 755 "$WRAPPER"
    BIN="$WRAPPER"
  else
    LOG "pip --target failed"
  fi
fi

if [ -n "$BIN" ] && [ -x "$BIN" ]; then
  NEW="$(timeout 60 "$BIN" --version 2>&1 | head -1)"
  LOG "yt-dlp after: $NEW ($BIN)"
  printf 'YTDLP_BIN=%s\nYTDLP_VERSION=%s\n' "$BIN" "$NEW"
else
  LOG "UPGRADE FAILED — no working yt-dlp binary after all install channels"
  printf 'YTDLP_BIN=\nYTDLP_VERSION=\n'
  exit 3
fi

# Point the server at the binary when it is not on music.ts's default
# search path. Create-only: an operator's explicit line always wins.
case "$BIN" in
  "$HOME/.local/bin/yt-dlp") ;;
  *)
    if [ -f "$ENVF" ] && ! grep -q '^YTDLP_PATH=' "$ENVF"; then
      cp "$ENVF" "$ENVF.bak-maintenance"
      printf '\n# Managed by scripts/box_maintenance.py (GitHub Actions) — yt-dlp install channel\nYTDLP_PATH=%s\n' "$BIN" >> "$ENVF"
      chmod 600 "$ENVF"
      LOG "YTDLP_PATH appended to server/.env (backup at .env.bak-maintenance; takes effect at the next natural cold boot, within ~2h)"
    fi
    ;;
esac

# --- 2. one real resolve through the new binary (bot-wall test) -----------
LOG "probe: one --simulate resolve through the new binary"
if timeout 120 "$BIN" --simulate --no-warnings -f bestaudio \
     "ytsearch1:daft punk around the world" >/dev/null 2>&1; then
  LOG "probe: resolve OK — not bot-walled"
  printf 'YTDLP_PROBE=ok\n'
else
  LOG "probe: FAILED — bot-walled or transient; the watchdog's music-degraded issue carries the runbook if real traffic confirms"
  printf 'YTDLP_PROBE=failed\n'
fi

# --- 3. legacy retirement (2026-12 audit follow-ups, all idempotent) ------
for f in "$HOME/spotify-fallback-watch.sh" "$HOME/spotify-fallback-bootcheck.txt"; do
  if [ -e "$f" ]; then
    LOG "removing legacy $f"
    rm -f "$f"
  fi
done
if [ -d "$HOME/backup-test" ]; then
  if rmdir "$HOME/backup-test" 2>/dev/null; then
    LOG "removed empty ~/backup-test"
  else
    LOG "~/backup-test is not empty — left in place"
  fi
fi
if [ -d "$HOME/.turso" ]; then
  LOG "removing ~/.turso (turso-CLI login; nothing on the box reads it — backup.sh uses server/.env):"
  ls -la "$HOME/.turso" | sed 's/^/    /'
  rm -rf "$HOME/.turso"
fi

# --- 4. drift gauges for the weekly log -----------------------------------
df -h "$HOME" | tail -1 | sed 's/^/[box] home fs: /'
ls -1t "$HOME/padify/server/backups"/padify-db-*.sql.gz 2>/dev/null | head -3 | sed 's/^/[box] newest local dumps: /'
exit 0
"""


def run_script(client, script: str, timeout=600):
    """Runs a remote script fed over STDIN (`sh -s`) — the program never
    lands on disk (S3). The old upload-then-execute flow wrote the script
    to a FIXED, world-writable /tmp path first; on a shared host another
    tenant could pre-create or swap that path between the upload and the
    `sh` (a symlink or rename race) and run code as the deploy user. A
    channel read has no attacker-reachable filesystem step."""
    _, stdout, stderr = client.exec_command("sh -s", timeout=timeout)
    channel = stdout.channel
    channel.settimeout(timeout)
    channel.sendall(script.encode("utf-8"))
    channel.shutdown_write()
    out = stdout.read().decode(errors="replace")
    err = stderr.read().decode(errors="replace")
    code = channel.recv_exit_status()
    if code != 0:
        raise SystemExit(f"remote script failed ({code}): {err[:500]}")
    return out


def main() -> int:
    client = connect()
    try:
        out = run_script(client, REMOTE_SCRIPT, timeout=600)
        print(out)
        outputs = os.environ.get("GITHUB_OUTPUT")
        if outputs:
            with open(outputs, "a", encoding="utf-8") as handle:
                for line in out.splitlines():
                    if line.startswith(("YTDLP_BIN=", "YTDLP_VERSION=", "YTDLP_PROBE=")):
                        handle.write(line.strip().lower() + "\n")
    finally:
        client.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
