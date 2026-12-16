# SANDBOX_QUIRKS.md

**Read this entirely before doing any work on padify** — code, commits, CI, or deployment.
Every item here was learned the hard way by a previous agent. If you hit a new quirk, add it
here **in the same commit as your change**. A quirk discovered twice is one quirk too many.

## 1. Commit identity — the #1 way agents fail here

- Every push is checked by `.github/workflows/commit-author.yml`: the commit's **author AND
  committer email** must be `119090177+gvqz@users.noreply.github.com`. A wrong email means red
  CI even when the code is perfect.
- **First thing after cloning:**
  ```sh
  git config --local user.email "119090177+gvqz@users.noreply.github.com"
  ```
  The display name is free (see `CONTRIBUTING.md`) — `gvqz` or `Jellybean` preferred.
- Verify before pushing:
  ```sh
  git log -1 --format='author %an <%ae>%ncommitter %cn <%ce>'
  ```

## 2. Secrets and tokens

- Tokens may appear in chat (owner-provided). They are for **clone/push URLs only**. Never write
  a token into a tracked file, script, commit message, issue, or CI config. Never echo one into
  logs.
- Prefer the GitHub MCP/plugin path when connected — it needs no token handling. If cloning via
  HTTPS in a sandbox, put the token only in the remote/push URL, never in a file you might copy.
- Assume any token that has appeared in chat is **exposed**: tell the owner to rotate; never
  "reuse the one from last session" without asking.

## 3. Toolchain split (Bun + Node) — do not deviate

- **Bun owns the lockfile**: `bun install --frozen-lockfile` (`bun.lock` is canonical; there is
  no package-lock.json).
- **Node 22 runs the tooling** (typecheck, lint, format, tests, builds). Running vitest under
  Bun breaks on jsdom/undici — documented in `ci.yml`. Use `npm run test`, not `bun run test`.
- CI-parity gates to run before every push:
  ```sh
  npm run typecheck && npx tsc -p server/tsconfig.json && npm run lint \
    && npm run format:check && npm run test && npm run build
  ```
- Dev loop: `bun run dev` → `http://localhost:3000` (proxies `/api` to `:3041`); API is
  `bun server/index.ts`. E2E: `npm run test:e2e` boots its own Vite (`:5199`) + API (`:3041`)
  and needs Chromium installed.

## 4. CI shape (rebuilt 2026-11-25 — read before "fixing" CI)

- **Docs-only pushes skip CI entirely** (`*.md`, `docs/**`, `qa/**` in `paths-ignore`). A docs
  commit showing no CI run is correct, not a failure.
- `concurrency` cancels superseded runs on the same ref — a missing run may mean *cancelled*,
  not failed.
- Parallel jobs: `checks` (root + server typecheck, lint, format, deploy-guard self-test),
  `unit`, `build`, `boot-smoke` (production boot shape), `e2e` (3 shards), `e2e-prod`. Deploy
  fires **only** on CI success.
- No dist artifact upload, on purpose (storage quota blew up once — see `ci.yml` comments).
- A **Box watchdog** workflow revives the alwaysdata API when it goes dark. If the API is down,
  check that workflow's runs first; don't SSH blind.

## 5. Deployment (alwaysdata) — their docs are outdated

- The API boots with `PATH_PREFIX=/padifyapi`; apache fronts it at that subpath; the supervisor
  provides IP/PORT. `scripts/boot-smoke.mjs` reproduces the production boot shape in CI.
- Server env vars are read in `server/` — grep `process.env` there before assuming a name;
  `PATH_PREFIX` is the confirmed one. The exhaustive list isn't documented yet — verify, then
  add it here.
- The owner has SSH access and edits env vars on the box. Don't invent alwaysdata panel paths —
  verify over SSH first.
- Reference docs: `docs/DEPLOYMENT-ARCHITECTURE.md`, `docs/CLOUD_SETUP.md`, `Caddyfile`,
  `netlify.toml`.

## 6. Repo history quirks

- The pack still carries a deleted 61 MB MP3 blob (D5, deferred in `DECISIONS.md` — a
  `git filter-repo` rewrite is planned and needs coordination). Clones are heavier than the
  working tree suggests. **Do not commit new binaries/audio/artifacts.**
- **Any full e2e run regenerates the `qa/evidence/*.png` shots** (the offline spec's
  `page.screenshot` calls write straight into the tracked directory). After a suite run,
  `git status` will show those PNGs modified — that is the suite's own artifact, not your
  change. Restore them (`git checkout -- qa/evidence/`) unless your change deliberately
  re-baselines the evidence.
- `legacyfeatures/` is retired tooling kept by reference (last real copy at `f2d83e3^`).
  Don't "fix" it and don't delete it on a whim.
- `vendor/` is vendored (excalidraw etc.) — never bump or "clean up" vendor code casually.

## 7. Process rules from the owner

- **Visual/design changes: written analysis first, owner approves before any code changes.**
  The approved backlog is `VISUAL_REVIEW.md` — extend it, don't re-analyze from scratch.
- Working on `main` is authorized. Conventional commits (`feat:`, `fix:`, `docs:`, `chore:`,
  `refactor:`, `ci:`), one logical change per commit.
- Run the §3 gates before pushing; CI is green — keep it that way.
- Padify is a long-lived singleton page: no listener teardown for boot-mounted DOM (see
  `CONTRIBUTING.md` "Listener lifecycle") — bind once at init or delegate; `AbortController`
  only for removable surfaces.

## 8. Sandbox filesystem — reads can serve stale pages (2026-12-08)

- The 2026-12-08 sandbox's root overlay (`volatile` kata rootfs) served **incoherent
  reads**: the same path returned different bytes to different readers seconds apart
  (git saw the clone state, python sometimes saw the fresh write, `od` saw something
  else again). A file that was read once and then rewritten can keep serving its old
  pages to some readers indefinitely.
- What worked: author edits through the **agent's file-write tools** (they land
  reliably), verify with **repeated reads until two agree**, and treat `git diff` /
  `git cat-file` as the ground truth before committing. In-place `sed -i` writes were
  the least reliable path. Fresh paths (a file never read before) read coherently —
  when a verification looks impossible, rewrite the file at a NEW path and read it
  there.
- The e2e evidence shots regenerating is §6's known quirk; this one is the sandbox
  below the repo, and it does not reach GitHub — the pushed commits were verified via
  `git cat-file` and the API's own content sha1s.

- **Confirmed again 2026-12-12, with a sharper edge**: bash-side heredoc
  script writes (`python3 - <<'EOF'` + `open(path,'w').write(...)`) to a
  file other tools had already read are UNRELIABLE IN BOTH DIRECTIONS —
  one edit of a batch landed, the next (same technique, same script, same
  minute) was silently eaten, and the failure surfaced only when the test
  run kept expecting the new behavior. `git diff` caught both. The
  agent's Write/Edit tools stayed reliable for every edit of the session,
  including re-applying what the heredocs lost. Rule of thumb: heredoc
  scripts are fine for READING and for one-shot probe files; for edits to
  tracked sources, use the file-write tools, and after ANY scripted write,
  verify with `git diff` before believing it (a script that prints
  "applied" can still have written nothing that survives).

## 9. Windows dev box (the owner's machine, 2026-12-15)

The repo also gets worked on from a Windows box with Node 26.15.0. Four differences from
the Linux sandbox that read as repo breakage but are not:

- **`format:check` fails on the whole tree.** `core.autocrlf=true` makes the working copy
  CRLF while `.prettierrc` pins `endOfLine: lf`, so prettier flags ~394 files. CI checks out
  LF and is unaffected. Locally: `prettier --check --end-of-line auto .`.
- **`npx tsc` is not tsc here.** Bun writes `node_modules/.bin/tsc.exe` and no `.cmd`, so npx
  falls back to npm's placeholder `tsc` package ("This is not the tsc command you are looking
  for"). Run `node node_modules/typescript/bin/tsc -p server/tsconfig.json`, or
  `npm run typecheck` for the root.
- **The vitest suite assumes UTC.** Date specs (for example
  `src/features/tasks/note/nl-dates.test.ts`) fail by a day on a non-UTC machine. Run
  `$env:TZ = 'UTC'; npm run test`.
- **Disk headroom is the gate.** `npm run build` needs roughly 1 GB free, and a full disk
  surfaces as `ENOSPC` in whatever ran last, not as a build error. Check free space before
  building or running e2e.
- **Node 26 breaks the unit suite — use the portable Node 22 for `npm run test`.**
  Measured 2026-12-16: the same two specs give 3 failures on Node 22.24.0 (the two
  Windows-only `architecture.test.ts` checks below) and dozens more on Node 26.15.0; the
  full suite went from 3 to 319 failures under 26, mostly jsdom/fake-indexeddb
  `Cannot read properties of undefined (reading 'clear')` in the editor characterization
  specs. CI therefore stays pinned to Node 22. A portable Node 22 sits at
  `C:\Users\yusuf\mcp\node22\node-v22.24.0-win-x64\node.exe`; run the suite with
  `$env:TZ = 'UTC'; & <that node> node_modules\vitest\vitest.mjs run`. Do not move CI or
  `engines` to 26 until vitest/jsdom support it.
- **Two `architecture.test.ts` checks fail only on Windows.** They compare paths as
  `src\\app.ts` (backslashes) against `/`-joined expectations, and one hashes the vendored
  CSS baseline, whose CRLF checkout changes the digest. They pass in CI; ignore them
  locally and do not "fix" them by editing the baseline.

Also on that box: Playwright browsers live in `%LOCALAPPDATA%\ms-playwright`
(chromium 1243 for `@playwright/test`, 1259 for the Playwright MCP bundle), the profile
declares `input: [text, image]` for every model so screenshots are viewable in-session, and
the first `browser_navigate` after the MCP server starts can exceed the 60 s call timeout —
the retry finds the browser warm.