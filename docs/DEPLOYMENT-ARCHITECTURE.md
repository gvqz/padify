# Padify — where everything actually runs (deployment architecture)

Written 2026-12-01, the day the pairing push took the API down — because the
outage proved this map existed nowhere. Every claim is grounded in a file, a
workflow, or the alwaysdata panel; the incident's full evidence chain is
`qa/evidence/incident-2026-12-01.md`.

---

## 1. The map

```
browser
  │  https://functionhost.alwaysdata.net/padify/     ← the app (static files)
  │  https://functionhost.alwaysdata.net/padifyapi/  ← the API (same origin, subpath)
  ▼
alwaysdata account "functionhost"  (Free plan: 1 GB disk · 256 MB RAM · 0.25 CPU)
  ├─ site "# padify web app"  — static files, /home/functionhost/padify/www/site
  │    (built by CI with VITE_BASE_PATH=/padify/, VITE_API_BASE=…/padifyapi)
  ├─ site "# padify API"      — one Bun process, run.sh, supervised by the platform
  │    code: /home/functionhost/padify/server (+ shared/)
  │    listens on the platform's internal $IP:$PORT; apache fronts it at /padifyapi
  └─ three other sites (reverse proxy, comedapi, view-pdf) — not padify's
       ▼
Turso (libSQL cloud database)  — ALL production data lives here, NOT on the box
       main-zrzi.aws-us-east-2.turso.io · creds in server/.env on the box only
```

The repo also carries `netlify.toml` (a root-deploy recipe of the same app);
the alwaysdata box is the deployment this file is about.

## 2. The deploy pipeline (push → box)

1. **CI** (`.github/workflows/ci.yml`) — 10 checks: typecheck, lint, format,
   build, 2,185 unit tests, Playwright e2e, headers/sw invariants.
2. **Deploy** (`deploy-box.yml`, triggers on CI success via `workflow_run`):
   - **freshness gate** — deploys only when the CI-validated commit is still
     the tip of main (a late older result can never roll the box back);
   - builds the site with the box recipe;
   - `scripts/deploy_box.py` over SSH: md5-diff upload (only changed bytes),
     **manifest-completeness gate** (`missing_runtime_reads()` — fails before
     touching the box if the server reads a file from disk that the deploy
     does not carry), stamps `.build-id`, arms self-retire, restarts, then
     **polls the PUBLIC health endpoint until the NEW process names the new
     build** and byte-verifies the public site against `dist/`.
3. **box-watchdog** (`box-watchdog.yml`) — every 30 minutes probes
   `/api/health`; if the API is down it revives over SSH (the deploy key is
   the only credential it needs). A revival that cannot succeed goes red, and
   GitHub emails workflow failures — that is the "a human must look" signal.

## 3. The alwaysdata account limits — the actual numbers

From the panel (Usage page, 2026-12-01): plan **Free — 1 GB disk, 256 MB RAM,
0.25 CPU**, and alwaysdata's own warning that the account **reached its limit
several times in the last 30 days** (which the panel says causes "slowdowns
or outages"). Disk is NOT the problem: **247.76 MB used of 1 GB (24.2%)** —
across ALL five sites on the account. The peaks that tripped the warning are
CPU/RAM, and padify's share of those is small (see §4); the other sites on
this account share the same 0.25 CPU and 256 MB RAM pool.

Measured padify footprints (`docs/CLOUD_SETUP.md` §2b, Bun 1.3):

| thing | measured | budget it must fit |
|---|---|---|
| Bun idle RSS | ~46 MB | 256 MB RAM (account-wide, shared with the other sites) |
| sign-up peak (scrypt) | ~66 MB, transient | same |
| music resolve (yt-dlp) | ~55 MB peak per process | capped: `MUSIC_RESOLVE_CONCURRENCY` default 2, cap 4 |
| server + shared sources on disk | ~280 KB | 1 GB disk |
| `schema.sql` | 10 KB | 1 GB disk |
| built site on disk | a few MB | 1 GB disk |
| bandwidth | audio streams browser→googlevideo directly; the API only resolves ~10 KB URLs | 10 GB/month, kept "essentially untouched" by design |

## 4. Should it be there? — component by component

| component | on the box? | verdict |
|---|---|---|
| static site (`www/site`) | yes | yes — that is the app; a few MB, rebuilt idempotently |
| server + shared `.ts` sources | yes | yes — ~280 KB, zero npm dependencies, nothing to install |
| `server/schema.sql` | **yes** | **yes — this is the one that MUST be there**: the boot reads it from disk (`db.ts applySchema`), and its absence on 2026-12-01 was the outage. 10 KB. Now guarded by the manifest gate. |
| `.build-id` stamp, `boot.log`, `run.sh`, `.env` (Turso creds) | yes | yes — deploy-written/platform-owned plumbing; the stamp is what makes restart verification honest |
| **the production database** | **NO** | **deliberately not on the box.** Notes, attachments (base64 blobs, 5 MB each), sessions, pairing codes all live in Turso. The box's disk quota could not carry a blob store, and a quota-exhausted disk is exactly the "random malfunctions" class alwaysdata warns about. Turso Free gives 5 GB / 100 databases. The local-SQLite path exists ONLY for dev, and the deploy's revive refuses to boot a server that fell back to it (it would serve empty data). |
| pairing data (`device_pairings`, `device_pairing_claims`) | no — in Turso | yes-in-Turso: two tiny rows per offer (a sha256 hex + timestamps), swept after 5 minutes; a 6-digit code validated anywhere but the server would be worthless, so the feature needs server-side state — and it costs Turso bytes, never box bytes |
| hourly sweeps | in-process timer | yes — inside the same Bun process (no extra cron slot, no extra RAM); `unref`'d so it never holds the process open |
| backups (`server/backup.sh`, nightly cron) | on-box dumps by default | watch this one: dumps grow with your data and DO count against the 1 GB — the script prunes after 14 days, and `CLOUD_SETUP.md` §2c recommends rsync/rclone off-box |
| music resolve (yt-dlp) | on-box | yes but the CPU-heaviest thing padify does; on a 0.25 CPU shared with other sites, keep concurrency at 1–2 |

## 5. What the 2026-12-01 outage changed (the three defenses)

The chain: the deploy manifest shipped `.ts` files only → the pairing commit's
`schema.sql` never reached the box → a platform restart three minutes after a
false-green deploy cold-booted code whose sweep queried a table the stale
schema had never created → the uncaught throw died before `Bun.serve` → the
platform's start-backoff kept the API dark. Full evidence:
`qa/evidence/incident-2026-12-01.md`.

Fixed in `f4e5b8d`, each defense aimed at one link:

1. **The manifest carries what the boot reads** — every non-test source ships,
   and `missing_runtime_reads()` fails the deploy before the box is touched if
   a disk-read dependency is missing. (The guard's first draft could never
   fire — a guard that cannot fire is a comment, not a guard.)
2. **The sweep no longer gates the door** — boot maintenance runs in a
   try/catch; a failing sweep is logged and retried hourly, and the API keeps
   serving (500s only on the paths the broken sweep would have touched).
3. **The restart verification cannot lie** — the boot build id is read eagerly
   at module load, so a deploy can only verify green when the NEW process
   answers. The old lazy read is how a deploy "succeeded" while the box ran
   the previous code — and crashed the moment the platform actually recycled
   it.
