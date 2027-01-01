# Cloud sync — setup guide (Turso)

Padify keeps notes in the browser (IndexedDB, with a localStorage fallback) so everything works offline.
Cloud sync adds a durable backup on top: signed-in users get their notes
restored on any device, and offline edits upload automatically once the
device is back online.

The stack has three pieces:

- **Netlify** — serves the built app (`dist/`) and proxies `/api/*` to the
  API below, so everything is same-origin.
- **The padify API** (`server/` in this repo) — a tiny zero-dependency Bun
  service that handles accounts (email + password), note sync and share
  links. It runs as one always-on process on **AlwaysData** (SSH + Bun;
  see step 2).
- **[Turso](https://turso.tech)** (libSQL/SQLite) — the database the API
  talks to. Free tier comfortably covers a notepad; the client's data lives
  in *your* Turso database.

The web app never talks to the database directly — every request goes
through the API, so no secrets ship in the browser bundle.

## 1. Create the Turso database

```bash
# Install the CLI once: curl -sSfL https://get.tur.so/install.sh | bash
turso auth signup          # or: turso auth login
turso db create padify
turso db show padify --url        # → libsql://padify-<you>.turso.io
turso db tokens create padify     # → eye-eye… (a database-scoped token)
```

The schema is applied automatically by the API on first boot. To do it by
hand instead:

```bash
turso db shell padify < server/schema.sql
```

## 2. Run the API

The API runs anywhere Bun runs. The recommended home is **AlwaysData** —
one small always-on process with SSH access; the rest of this section is
the AlwaysData recipe (any host that keeps a process alive works the same:
a VPS, Fly.io, Railway, a home server).

### 2a. AlwaysData, step by step

1. **Install Bun over SSH** (AlwaysData gives full SSH; Bun is not
   preinstalled but lands in your home directory):

   ```bash
   ssh your-account@ssh-YOUR-ACCOUNT.alwaysdata.net
   curl -fsSL https://bun.sh/install | bash
   # → ~/.bun/bin/bun  (log out/in or source ~/.bashrc to get it on PATH)
   ```

2. **Get the server code onto the box** — clone the repo (or `rsync` just
   `server/`; the API has zero npm dependencies, so there is nothing to
   `install`):

   ```bash
   git clone https://github.com/gvqz/padify.git ~/padify
   ```

3. **Launch it** with the Turso credentials from step 1:

   ```bash
   cd ~/padify/server
   PORT=3041 \
   TURSO_DATABASE_URL='libsql://padify-<you>.turso.io' \
   TURSO_AUTH_TOKEN='<token from step 1>' \
   ~/.bun/bin/bun index.ts
   ```

4. **Keep it alive** from the AlwaysData panel: create a site backed by
   your account whose start command is the launch line above (adapt the
   site type — a Node/program site with a custom command works; the exact
   naming depends on your plan). AlwaysData fronts sites with HTTPS on
   your account domain, which is what Netlify will proxy to (step 3).

   **Deploys restart the server themselves — if you let them.** The
   deploy script uploads the source and stamps `server/.build-id`, but
   the running process lives on alwaysdata's web node, where neither SSH
   pids nor kills reach (an empty process table over SSH while health
   keeps answering is the tell). Two ways to close that gap:

   - Add `PADIFY_EXIT_ON_NEW_BUILD=1` to the site's start command (the
     launch line above). A running server that sees a health call while
     a NEWER stamp sits on disk answers once with `stale: true` and
     exits — the supervisor boots the fresh code, and the deploy's
     verification (which polls `/api/health` until it names the deployed
     commit) goes green on its own.
   - Without the flag, a deploy whose server did not change reports it
     loudly: `RESTART VERIFICATION FAILED …` — restart the site from the
     panel (Web > Sites > Restart) and re-run the deploy.

   **The hour-long backoff (2026-11-22 lesson).** A start that FAILS
   puts the platform's supervisor into a backoff — the site logs read
   `Upstream … previously failed to start, will not start again until …`
   for roughly an hour. A deploy that uploads code the server cannot
   boot therefore keeps the API dark long after the files are fixed:
   the deploy's verification window is minutes, the backoff is sixty of
   them. The deploy's SSH bridge serves through a backoff, and the
   **box watchdog** workflow finishes the job: every 30 minutes it
   probes `/api/health` and, when the API is down, revives it over SSH
   with the deploy key (`scripts/deploy_box.py --revive-only`). A dead
   API heals itself within half an hour; a revival that cannot succeed
   turns the watchdog run red, and GitHub emails workflow failures to
   the repo owner.

   **The deploy ships every non-test source under `server/` and
   `shared/`** — never a hand-picked file list, and not `.ts` files
   alone: the runtime files the server reads from disk ride too
   (`schema.sql` is the one whose absence caused the 2026-12-01 outage),
   and `missing_runtime_reads()` fails the deploy before the box is
   touched if a disk-read dependency is missing. The 2026-11-22 outage
   was exactly a hand-picked list: `shared/` shipped `wire.ts` alone
   while `server/attachments.ts` imported `shared/att-refs.ts`; the
   module never reached the box, and every boot crashed on it.

### 2b. Memory footprint (measured, Bun 1.3)

| Stage | RSS |
|---|---|
| Idle after boot | ~46 MB |
| During a sign-in (scrypt hashing) | ~180 MB peak |

The peak is the password hash doing its job (scrypt is *designed* to be
memory-hard): the current cost (N=2^17, `server/auth.ts`) holds a 128 MiB
working set — measured 2026-12-29 on Bun 1.3.14 at +133 MB RSS for one
call. Every scrypt the server runs goes through ONE slot, so two
sign-ins — or a sign-in's timing dummy — never overlap: the peak is one
working set, ~180 MB, against the plan's 256 MB shared with sibling
sites. The headroom is thin: re-measure before raising the cost, and
never run two at once. (The pre-slot shape ran the row verify and the
dummy in parallel — ~300 MB for one existing-account sign-in.) The server also has explicit
guardrails so memory cannot creep:

- request bodies are capped at 2 MB at the runtime level (rejected with
  413 before any handler runs);
- the per-IP rate-limit map sweeps expired entries every 5 minutes
  (IPs that never return cannot accumulate);
- note sync pushes batch all rows into one request (one round-trip to
  Turso instead of one per row);
- there is no caching of query results — rows exist only while a request
  is being served.

Other environment variables:

- `PORT` — defaults to `3041`. A supervisor-provided `PORT` wins (alwaysdata
  sites hand their assigned port over this way, along with the internal
  listen address in `IP`).
- `PATH_PREFIX` — the mount point when the API is served under a subpath of
  a shared domain (alwaysdata sites proxy the full original path to the
  process, so an app mounted at `host/padifyapi` receives
  `/padifyapi/api/health`; the prefix is stripped before routing). Unset or
  `/` = root deployment, nothing stripped.
- `TURSO_DATABASE_URL` — omit it (or use `file:`) to run with a local SQLite
  file at `server/local.db` instead of Turso (great for local dev).
- `ALLOWED_ORIGINS` — comma-separated origins allowed to call the API from a
  browser. Not needed when the API is served under the same origin as the
  app (see below — the Netlify redirect in step 3 makes everything
  same-origin).
- `TRUST_PROXY_HOPS` — how many proxies in front of this server you trust to
  report truthful client addresses. The rate limiter only reads
  `X-Forwarded-For` when this is set, and then uses the value the CLOSEST
  trusted proxy saw — never the first entry (which any client can forge).
  Default `0` trusts nothing: every caller shares one global bucket, which
  is over-strict but cannot be bypassed. Set `1` when exactly one known
  proxy fronts the API (the repo's `Caddyfile`, which sets
  `X-Forwarded-For` to the address it actually saw; a typical
  alwaysdata/nginx setup). Signed-in traffic is always rate-limited per
  account instead of per address, and failed sign-ins are counted per
  account (8 failures locks that account's sign-in for 15 minutes), so
  brute-force protection does not depend on this setting.
- `MUSIC_STREAM_SECRET` — the HMAC key that signs the free-music stream
  proxy tokens (`/api/music/stream`). Unset (the default), a fresh random
  key is drawn at every boot: every stream URL minted by a previous boot
  is then refused, and each affected track needs one fresh re-resolve on
  its next play (the player does this automatically — it is a latency and
  yt-dlp-quota cost, not an outage). Set it to a long random string
  (`openssl rand -hex 32`) when you want cached resolutions to survive
  restarts. It is a signing key, not a login: nothing external depends on
  it, and rotating it just invalidates cached stream URLs for one TTL
  window (~3 h).

### 2c. Backups — the only durable copy

Sync is a *second* copy on the user's device — the database this server
writes is the only *durable* one. A nightly dump is the whole safety net
for "my laptop died" and "I deleted the wrong thing a week ago" alike:

```bash
# once, by hand, to prove it works:
cd server && ./backup.sh

# then nightly (crontab -e) — keeps 14 days by default:
15 3 * * * cd /path/to/padify/server && ./backup.sh >> backups/backup.log 2>&1
```

`server/backup.sh` dumps through `server/turso-dump.py` — the stdlib
pipeline client that speaks the same HTTP API as `server/db.ts`, using
the same `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` the API itself reads
(no `turso` CLI login, no separate database-name variable) — or plain
`sqlite3` for a `file:` database. It gzips the result under
`server/backups/`, refuses to keep a suspiciously small dump, prunes
files older than `BACKUP_KEEP_DAYS` (default 14), and warns loudly when
no off-site copy is configured.

**Off-site copies are the difference between a backup and a hypothesis.**
The default output lives on the same host as the database — a lost box
is a lost database and every backup in one event. Set
`BACKUP_OFFSITE_CMD` (in the server's `.env` or the cron environment) to
any command that copies the dump elsewhere; the literal `%%BACKUP_PATH%%`
is replaced with the dump's path:

```
BACKUP_OFFSITE_CMD='rclone copy "%%BACKUP_PATH%%" remote:padify-backups/'
```

A failed off-site copy fails the whole backup run — a silent gap is a
false green. (An `rsync`/`scp` to a second machine, or pointing the
output directory at a mounted volume, works the same.)

**Prove a restore, once, before you need one.** A backup nobody has ever
restored is a hope with a timestamp:

```bash
cd server
gunzip -c backups/padify-db-<stamp>.sql.gz | sqlite3 /tmp/restore-proof.db
sqlite3 /tmp/restore-proof.db 'select count(*) from users;'
sqlite3 /tmp/restore-proof.db 'select count(*) from notes;'
rm /tmp/restore-proof.db
```

The two counts answer "is this dump the real database" — zero rows in
either means the dump is not what the cron line thinks it is. Run the
proof after the first backup on a new host, and after any backup-path
change (new URL, new token, new off-site target).

The API itself now exits politely: `SIGTERM`/`SIGINT` stop the listener,
wait for in-flight requests to drain (a hard ceiling of 10 s), then close
the database — panel restarts no longer cut a sync push mid-flight.

### Free music (no-login search + playback)

The music player runs through public endpoints on this API
(`GET /api/music/search`, `GET /api/music/direct-search`,
`GET /api/music/popular` and `GET /api/music/resolve` — see
`server/music.ts`). There are no music credentials anywhere — no
accounts, no keys, no Spotify:

- The search catalog is the **iTunes Search API** — a plain server-side
  fetch, so `GET /api/music/capabilities` reports `search: true` with
  zero configuration: proper artist names, album artwork, exact
  durations — and the catalog's 30-second preview URLs ride along as data
  (the player never plays them; a failed resolve is an honest "no full
  version found", not a preview stand-in). `MUSIC_SEARCH_COUNTRY` —
  optional
  storefront code for search (default `"US"`). When the catalog fails,
  search falls back to the yt-dlp pass described below, and an honest
  empty answer is returned as-is.
- The Home view reads **Apple's public RSS charts** (the "Top Songs"
  feeds). `MUSIC_POPULAR_STOREFRONTS` — optional comma-separated
  storefront codes (default `"us,gb,fr,de"`). Each card is fetched
  independently and cached for 6 h; a storefront without a feed drops
  out silently.
- `yt-dlp` — install it on the host (`pip install --user yt-dlp` or a
  distro package) and `GET /api/music/capabilities` flips `resolve` to
  `true`: the server resolves every song into a direct audio stream.
  It also backs `GET /api/music/direct-search`, the player's explicit
  "search by title instead" action. Tracks from that path carry an
  11-character YouTube id, which the resolver turns into the exact
  video (no second search); catalog tracks carry `it:` ids and resolve
  through a two-phase pass — a cheap flat search whose results are
  ranked (duration match first, official "- Topic" uploads preferred,
  loops/karaoke/preview-length clips penalized), then ONE full
  extraction of the best entry. **Keep yt-dlp current** (`pip install
  --user -U yt-dlp` regularly): YouTube changes its innertube protocol
  every few weeks and a stale extractor is half of all "songs stopped
  playing" incidents. The boot log prints the detected version
  (`[padify-api] yt-dlp <version>`) — check it against
  <https://github.com/yt-dlp/yt-dlp/releases> when playback misbehaves.
- `MUSIC_OFFLINE=1` — the deployment-wide off switch: capabilities
  report everything off and every music endpoint answers 503. For
  private deployments that want no music network calls at all (the e2e
  boots use it for determinism too).
- `YTDLP_PATH` — override the yt-dlp binary location (needed when it
  lives outside the server process's `PATH`, e.g. `~/.local/bin`).
- `YTDLP_COOKIES_FILE` — optional path to a Netscape-format
  `cookies.txt` passed to every yt-dlp invocation. YouTube
  bot-walls anonymous datacenter egress ("Sign in to confirm you're
  not a bot"), which kills EVERY resolve on such a host while flat
  searches keep working — that was the failure behind the pre-D1
  symptom "everything only plays 30-second previews" (today it reads
  as "No full version of this song was found" on every song). Export
  cookies from a signed-in browser
  (yt-dlp wiki → "How do I pass cookies to yt-dlp"), copy the file to
  the host — outside the repo, it is a credential — and point this env
  var at it. Resolve recovers immediately, no code change.
- `MUSIC_RESOLVE_CONCURRENCY` — simultaneous yt-dlp processes (default 2,
  capped at 4). A bestaudio resolution peaks around ~55 MB RSS while a
  flat search is ~2 MB; keep it at 1 on hosts with a ~128 MB budget.

Either way, the server resolves direct stream URLs with `--print` +
`-f bestaudio` so only the ~10 KB text URL crosses the wire and audio
streams browser → googlevideo.com directly — the common case. Two named
exceptions flow through the signed same-origin `/api/music/stream`
proxy: IP-bound googlevideo URLs (signed to the host's egress, so the
browser cannot fetch them itself) and SoundCloud HLS (stitched
server-side, bounded by a small LRU). AlwaysData's 10 GB/month budget
stays essentially untouched — "essentially" is the honest word, not a
promise that no byte ever crosses.

Resolved stream URLs are cached in the `music_resolutions` table (TTL 3 h,
swept at boot), so repeat plays are one cheap SELECT and repeat requests for
the same track dedupe into a single yt-dlp run. The player also prefetches:
when a track passes its midpoint, the next queue entry resolves in the
background, so skipping ahead starts from that cache instead of a fresh
yt-dlp run.

#### Resolution failing wholesale — the diagnosis

A failed resolve is an honest "No full version of this song was found"
(since D1 there is no preview stand-in — a preview pretending to be the
song is a lie the player retired). Hearing that OFTEN means resolution
is failing wholesale, and there are exactly two known causes.
(1) **Stale yt-dlp** — update it, see above. (2) **The bot wall** —
YouTube has rate-flagged the host's anonymous IP; the API log carries
one `warnBotWallOnce` line per boot with the remediation, and the
client toast says the server's IP is blocked. The cure for the second
is `YTDLP_COOKIES_FILE` (above). A genuinely missing song — the rare
third case — shows the plain "Could not find a stream" toast and does
not repeat.

### Attachments (the blob store)

Voice notes and future media note types store their bytes on the API, in the
`attachments` table (user-scoped, 5 MB per attachment, bytes kept base64 in
a TEXT column — see `server/schema.sql` for the reasoning). Four routes, all
session-authenticated:

- `GET /api/attachments` — the caller's attachments as metas (no bytes).
- `POST /api/attachments` — raw bytes as the body; the client-chosen id
  rides in `x-padify-id` (retries with the same id and bytes are idempotent,
  same id with different bytes is a 409).
- `GET /api/attachments/:id` — the bytes, ETagged by their sha256
  (`If-None-Match` answers 304).
- `DELETE /api/attachments/:id` — idempotent.

No environment variables are needed. Clients upload pending attachments in
the background after each sync cycle and download other devices' attachments
on demand — blobs never ride along with note sync.

## 3. Point the site at the API

One variable — `VITE_API_BASE` — decides where the API lives for every
part of the deployment. The build bakes it into the client bundle
(`src/cloud/config.ts`), writes the share viewer's config
(`dist/share/config.js`), adds it to the CSP `connect-src`, and — on
Netlify — emits the `/api/*` proxy redirect (`dist/_redirects`). The parts
physically cannot disagree about the API's address:

- **unset or empty** (default) → same-origin `/api`: route `/api/*` to the
  API from whatever serves the site (the bundled `Caddyfile` already does
  this for self-hosting; the Vite dev server proxies to `localhost:3041`).
- **`https://api.example.com`** (an absolute URL) → the app and the share
  viewer call that origin directly (CORS), and the generated `_redirects`
  additionally proxies `/api/*` there so curl and tests on
  the same host work too.
- **`https://host.example.com/padifyapi`** (an absolute URL with a path) →
  for hosts that can only hand out subpaths of one shared domain
  (alwaysdata-style accounts): the front server maps the path onto the
  API and the app calls it in place. Same-origin, so no CORS involved,
  and the service worker carries the path in its network-only bypass so
  live data is never served from a cache.

Set it where the build runs (Netlify: Site settings → Environment
variables), rebuild, deploy. A malformed value — a relative URL, a URL
with a query or fragment — **fails the build** instead of shipping a site
whose parts guessed differently.

### Serving the app under a subpath (`VITE_BASE_PATH`)

Hosts that partition one domain by path — alwaysdata's free accounts, for
example, where an app lives at `functionhost.alwaysdata.net/padify` —
build with `VITE_BASE_PATH=/padify/`. Vite rebases every emitted URL onto
it, the service worker precaches and falls back under it, and share links
resolve inside it; the app itself is otherwise unaware of where it is
mounted. Leave the variable unset for a normal root deploy — both come
from the same source, which is exactly what keeps them from drifting.

That's it: the **Cloud sync** icon appears in the padify navbar, Settings
gains an "Account" section (sync status, storage, shared links), and users
can create accounts and sync.

## 4. Enable share links (/share/)

Share links let signed-in users publish a read-only copy of a note at
`https://your-site/share/?t=<token>`, with a chosen expiry (1/7/30/90 days)
and instant cancellation. The API and the `shares` table are already
configured for it.

The share page is static, so it cannot read `src/cloud/config.ts` — but
it doesn't need to: the build writes its config (`dist/share/config.js`)
from the same `VITE_API_BASE`, so the app and the share page always agree
on the API's address. Nothing to edit by hand.

Behaviour reference:

- The link holds a **copy** of the note; while the note is edited (and the
  owner is signed in) the copy refreshes automatically in the background.
- **Cancelling** a link (share modal → "Cancel link") cuts off access
  immediately, and so does **closing the note** it belongs to.
- Expired and cancelled links become unreadable to anonymous visitors — they
  see "This link isn't available". Owners keep seeing them in the modal so
  they can audit and copy old links.

## 5. Verify

1. Open padify, click the cloud icon in the navbar.
2. Create an account with any email and a password of 6+ characters.
3. Write something — within a couple of seconds the navbar dot turns green
   ("up to date") and the row appears in your Turso database
   (`turso db shell padify "select id, name from notes"`).
4. Open padify in another browser, sign in with the same account, and your
   tabs should appear within seconds.

## Accounts & passwords

- Sign-up is email + password (6+ characters), no confirmation email — the
  API has no mail service, which keeps the stack tiny. Password resets are
  manual for now (the owner can update or delete a user row via the API
  database); the "Forgot password?" link is therefore not shown.
- Passwords are stored as scrypt hashes with per-user salts.
- Sessions are 30-day bearer tokens; only their SHA-256 hash is stored, so a
  database leak cannot impersonate anyone. Signing out revokes the token.
- Sign-in and sign-up are rate-limited per IP (30/min); the rest of the API
  is capped at 300 req/min per IP.

## How sync works (reference)

- **Local-first.** The on-device IndexedDB store stays the source of
  truth; the app never waits on the network. Signed-out installs behave
  exactly like before.
- **Three-way merge.** Two devices editing the same note usually touch
  different spots, which is complementary, not conflicting: the client
  diffs both sides against the last version the cloud agreed to and
  splices the edits together. Only genuinely overlapping edits park the
  losing words on the note itself — a badge in the rail opens a review
  sheet (restore my version / keep the current one / keep both).
- **The unseen-change peek.** A change that lands on a note you are not
  looking at parks the bytes you last had; the next time you open that
  note, a one-shot tracked-changes peek shows what arrived since (the
  note already carries the new version — nothing to resolve).
- **Deletions are trash.** A deleted note's row keeps its content and a
  `deleted_at` stamp, restorable for 30 days from any device under the
  same id (share links survive the round trip); the server and every
  client sweep expired rows on boot. "Delete forever" pushes a sweeper
  row that retires everywhere on the next sync.
- **Sync triggers:** debounced after every change (1.2s), on sign-in, on
  returning to the tab, on network reconnect, and every 30s while visible.
- **Scope:** note tabs on the main page. Snapshots, settings and the mini
  tools stay on the device (roadmap: sync snapshots too).

## Testing without touching production

A runtime override lets you point a dev build at a different API without
editing source:

```js
localStorage.setItem('padifyCloudConfig', JSON.stringify({
  apiBase: 'http://localhost:3041'
}));
```

(The storage layer reads this key through its mirrors, so the plain
localStorage call works. The override is a dev escape hatch: production
ships a CSP whose `connect-src` admits only the baked-in origin, so a
runtime override to a different origin works only where the headers are
absent — i.e. on `vite dev`/`vite preview`.)

Remove the key (or rely on the Vite proxy — `vite.config.ts` already proxies
`/api` to `localhost:3041` in dev) to go back to the default.
