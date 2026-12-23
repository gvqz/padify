# Box automation — the hands-off map

How the alwaysdata box runs with nobody logging into it. Every path below
starts in this repo; the box itself holds no GitHub credentials, no
off-site copy credentials, and nothing that needs a human on a schedule.

## The map

| Workflow | Cadence | What it does | Secrets it uses |
| --- | --- | --- | --- |
| `ci.yml` | every push/PR | the gate: typecheck, lint, unit, coverage ratchet, build, boot smoke, e2e ×3 shards, e2e-prod, perf | — |
| `deploy-box.yml` | after green CI on main | builds the site with the box recipe, md5-diffs and uploads over SSH, verifies health names the build | `AD_SSH_KEY` |
| `box-watchdog.yml` | every 30 min | probes health, revives a dark API over SSH, files `incident`/`music-degraded` issues | `AD_SSH_KEY` |
| `box-maintenance.yml` | Mondays 04:23 UTC | upgrades yt-dlp on the box (the recurring YouTube bot-wall fix), probes one resolve, retires legacy files, prints drift gauges | `AD_SSH_KEY`, `AD_SSH_KNOWN_HOSTS` |
| `offsite-backup.yml` | Sundays 04:37 UTC | pulls the newest nightly dump, proves it restores in sqlite3, publishes it to the private `gvqz/padify-backups` repo (5-snapshot window) | `AD_SSH_KEY`, `AD_SSH_KNOWN_HOSTS`, `BACKUP_REPO_KEY` |
| `dependabot-auto-merge.yml` | on dependabot PR | watches the PR's checks, squash-merges on all-green, leaves red for a human | — |
| `commit-author.yml` | every push/PR | the identity policy (canonical email; the one bot exemption is dependabot) | — |

All SSH work rides one channel: the deploy key (`AD_SSH_KEY`), user
`functionhost`. Host-key pinning (`AD_SSH_KNOWN_HOSTS`) turns the
channel from trust-on-first-use into a pinned one — set once, verified
against two independent connections.

## yt-dlp escalation ladder

The "every song is a 30-second preview" failure, in order of what to try.
Step 1 is automated; the rest exist so a bad week has a written answer.

1. **Weekly upgrade (automated).** `box-maintenance.yml` runs
   `pip install -U yt-dlp` on the box every Monday through the venv
   channel (`~/.padify-tools/yt-dlp-venv`, with `YTDLP_PATH` in
   `server/.env` pointing at it — create-only, effective at the next
   natural cold boot, ~2 h at worst). The workflow also probes one real
   resolve and reports the health endpoint's `music.botWalled` verdict.
   If the upgrade fails, the run goes red and files a `box-maintenance`
   issue.
2. **Bot-wall persists after a fresh yt-dlp?** Export a signed-in
   browser's cookies to Netscape format, upload to
   `~/padify/server/cookies.txt` (mode 600), and add
   `YTDLP_COOKIES_FILE=~/padify/server/cookies.txt` to
   `~/padify/server/.env`. Restart the site once (panel → Sites →
   restart) — cookies are read per resolve, but the env line is read at
   boot. This is the documented fallback the server logs itself.
3. **Music is actively harming the box (CPU, 502 storm).** Set
   `MUSIC_OFFLINE=1` in `server/.env` — every music route answers 503
   immediately, the rest of the app is unaffected. Unset it when the
   ladder's earlier steps are green again.
4. **Still broken?** The `music-degraded` issue the watchdog files links
   here; attach the health body and the maintenance run log. The next
   steps live in the server's own comments (music.ts's SSRF-guarded
   resolver and its SoundCloud/Audius/JioSaavn free-engine fallbacks
   take over when YouTube refuses the host).

## Backups — layers and the restore runbook

Two layers, deliberately different:

- **Box, nightly 03:15 (panel job #34065):** `server/backup.sh` dumps
  the Turso DB through the stdlib HTTP pipeline (`.env`'s URL+token —
  no turso CLI anywhere), gzips to `~/padify/server/backups/`, keeps
  `BACKUP_KEEP_DAYS=5` (set create-only by the offsite workflow; an
  explicit line in `.env` always wins).
- **Off-site, weekly (this repo's `offsite-backup.yml`):** pulls the
  newest nightly dump over the deploy channel, **proves it restores**
  (gunzip → stock sqlite3 → `PRAGMA integrity_check` + the full
  schema must be present — 10 tables today, `user_music` joined the
  original nine), then publishes it to the **private**
  `gvqz/padify-backups` repo. The repo holds exactly the five most
  recent weekly snapshots (orphan-committed, force-pushed: it stays
  five dumps large forever). Older snapshots are intentionally
  discarded — the box's nightlies are the fine-grained layer.

The dump holds every note of every account; that is why the off-site
home is a private repo and the push credential is a deploy key scoped
to that one repo (`BACKUP_REPO_KEY` can write nothing else, and can
never read this repo).

### Restoring (the real runbook — do it in a scratch DB first)

```sh
git clone git@github.com:gvqz/padify-backups.git      # or download from the panel
gunzip -c padify-backups/padify-db-<stamp>.sql.gz > dump.sql
sqlite3 check.db < dump.sql
sqlite3 check.db 'PRAGMA integrity_check; SELECT count(*) FROM users;'

# satisfied? restore into a FRESH Turso database, then repoint .env:
turso db create padify-restored
turso db show padify-restored --url          # -> TURSO_DATABASE_URL
turso db tokens create padify-restored       # -> TURSO_AUTH_TOKEN
# edit ~/padify/server/.env with both values, panel-restart the site,
# verify: curl https://functionhost.alwaysdata.net/padifyapi/api/health
```

The `users`, `notes`, `sessions`, `shares`, `attachments`,
`sync_counters`, `music_resolutions`, `device_pairings`,
`device_pairing_claims`, `user_music` tables (and their rows) all come
back; the dump
is plain SQLite SQL, byte-compatible with both sqlite3 and libSQL.

## What was retired from the box, and why

The maintenance workflow removes these (idempotently) as part of the
2026-12 audit's follow-ups:

- `~/spotify-fallback-watch.sh` + `~/spotify-fallback-bootcheck.txt` —
  a one-shot v2 bootcheck that verified a 2026 music deploy landed;
  served its purpose, project has no Spotify path.
- `~/backup-test/` — the empty dir left after the group-readable stray
  `.env` (holding a real DB token) was deleted on 2026-12-22.
- `~/.turso/` — a turso-CLI login no process on the box reads
  (backup.sh uses `server/.env`); removing it shrinks the token sprawl
  the audit flagged.

`functionhost_1` (the password-SSH user the audits used) is no longer
needed by any automation — everything above runs as `functionhost` via
the deploy key. It can be deleted from the account once you trust the
new workflows (a week of green runs is a reasonable bar); recreate a
user from the panel if hands-on SSH is ever needed again.

## Capacity — where growth actually lands

- **Data lives in Turso, not on the box.** Notes and attachments are
  rows (attachments as base64 TEXT), so per-user growth hits Turso's
  free tier: 100 databases, 5 GB storage, 500 M row reads / 10 M row
  writes per month. A maxed-out account (25 MB notes + 200 MB
  attachments) costs ~292 MB of Turso storage — roughly 17 maxed users
  before the 5 GB line; real usage is far below that today.
- **The box holds almost nothing that grows:** app code, a few
  retention-capped dumps (KB-scale now), and platform logs. The free
  plan's ~1 GB disk is not the constraint.
- **The box's real load is music:** yt-dlp subprocess CPU at resolve
  time and the stream proxy's bandwidth. That is bounded by
  `MUSIC_RESOLVE_CONCURRENCY` (default 2), the resolver semaphore, and
  the `MUSIC_OFFLINE` breaker. If AlwaysData ever throttles, step 3 of
  the ladder is the switch.
- **Quota alarms:** a red `box-maintenance` or `offsite-backup` run (or
  the watchdog's `incident` issue) is the "box needs a human" signal;
  the weekly maintenance log prints the home filesystem usage as a
  drift gauge.
