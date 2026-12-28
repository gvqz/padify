# SANDBOX_QUIRKS.md

> Applicability varies by agent and sandbox. If you hit a new quirk, add it here **in the same commit** as your change.


## Quick Reference

| Area | Golden rule |
| --- | --- |
| **Git identity** | Set email to `119090177+gvqz@users.noreply.github.com` (display name free; `JellyBean` ideal). |
| **Secrets** | Clone/push URLs only; never commit, log, or script tokens. |
| **Runtime split** | `bun` owns lockfile & dev/API; **Node 26.15.0** runs tests/checks; Netlify stays on Node 22 for `npm run build`. |
| **CI** | Docs-only pushes skip CI; `concurrency` cancels superseded runs; deploy waits for green CI. |
| **File writes** | Prefer file-write/Read tools over bash/heredocs; watch for stale overlay reads and `[h` bash mangling. |
| **Windows dev box** | Run tests with `TZ=UTC`; expect CRLF/path/Excalidraw quirks; check ~1 GB free disk. |

---

## 1. Git Identity & Secrets

### Commit identity

Enforced by `.github/workflows/commit-author.yml` — **both** author and committer email must match, or CI fails even with valid code.

```sh
git config --local user.email "119090177+gvqz@users.noreply.github.com"
# Display name is free (see CONTRIBUTING.md); ideally JellyBean
git log -1 --format='author %an <%ae>%ncommitter %cn <%ce>'

```

### Secrets and tokens

* Owner-provided tokens are for **clone/push URLs only** (remote/push URL, never copied files).
* Never write tokens into tracked files, scripts, commit messages, issues, or CI configs, and never echo them into logs.
* You may reuse a provided token for follow-up tasks without re-asking, but remind the user to rotate it.

---

## 2. Toolchain & Environments

### Toolchain split (Bun + Node)

* **Lockfile:** Bun owns `bun.lock` (`bun install --frozen-lockfile`; no `package-lock.json`).
* **Tooling & unit tests:** Node **26.15.0** (matches CI and `engines`). Do **not** run Vitest under Bun (breaks on `jsdom`/`undici`; see `ci.yml`). Use `npm run test`.
* **Netlify builds:** `netlify.toml` intentionally stays on Node 22 (`npm run build` only; no Vitest/jsdom, and Netlify's build image has not confirmed 26 yet). Revisit when the image catches up.
* **Dev & E2E:**
* Dev: `bun run dev` (`http://localhost:3000`, proxies `/api` to `:3041`); API: `bun server/index.ts`.
* E2E: `npm run test:e2e` (boots Vite `:5199` + API `:3041`; requires Chromium).



### Pre-push CI-parity gates

```sh
npm run typecheck && npx tsc -p server/tsconfig.json && npm run lint \
  && npm run format:check && npm run test && npm run build

```

### Windows dev box (owner's machine, Node 26.15.0)

Differences from the Linux sandbox that look like repo breakage but are not:

* **Formatting (`core.autocrlf=true`):** Working tree is CRLF while `.prettierrc` pins `endOfLine: lf` (~394 files flagged by `format:check`). CI checks out LF. Local check: `prettier --check --end-of-line auto .`.
* **`npx tsc` placeholder:** Bun creates `tsc.exe` without `.cmd`, so `npx tsc` can hit npm's stub. Use `npm run typecheck` for root, and `node node_modules/typescript/bin/tsc -p server/tsconfig.json` for the server.
* **Timezone:** Vitest assumes UTC (e.g., `src/features/tasks/note/nl-dates.test.ts` can shift by a day). Run with `TZ=UTC` (`$env:TZ = 'UTC'; npm run test` in PowerShell).
* **Disk headroom:** `npm run build` needs ~1 GB free; low disk can surface as `ENOSPC` in a later step.
* **Node 26 Web Storage / Vitest:** Node 25+ enables experimental Web Storage by default, which previously leaked over `jsdom`/fake-indexeddb (`clear` errors; 319 failures on 2026-12-16). `vitest.config.ts` passes `--no-experimental-webstorage` via `poolOptions` (a no-op on 22.4+/24; top-level `test.execArgv` is not honored). Retired the portable Node 22 test binary (`C:\Users\yusuf\mcp\node22\node-v22.24.0-win-x64\node.exe`). Bonus: Node 26 loads `node:sqlite` unflagged, enabling `note-meter` poison checks in CI and locally.
* **`architecture.test.ts`:** Two checks can fail locally on Windows due to `\` vs `/` paths and CRLF hashing of the vendored CSS baseline. Treat CI as authoritative; do not edit the baseline to "fix" it.
* **`scene-pin.test.ts`:** `beforeAll` `await import('@excalidraw/excalidraw')` can exceed the 10s hook budget on Windows even in isolation on a clean checkout (observed at `origin/main` `413a655`, 2026-12-20). Treat CI as authoritative.
* **Playwright & MCP:** Browsers live in `%LOCALAPPDATA%\ms-playwright` (Chromium 1243 for `@playwright/test`, 1259 for Playwright MCP). Models declare `input: [text, image]` for screenshots. First `browser_navigate` after MCP startup can exceed 60s; retry once warm.

---

## 3. CI & Deployment

Rebuilt **2026-11-25** — check before "fixing" workflows:

* **Path skips:** Docs-only pushes (`*.md`, `docs/**`, `qa/**`) skip CI. No run on a docs commit is expected.
* **Cancellation:** `concurrency` cancels superseded runs on the same ref (missing run ≠ failure).
* **Jobs:** `checks` (root + server typecheck, lint, format, deploy-guard self-test), `unit`, `build`, `boot-smoke`, `e2e` (3 shards), `e2e-prod`. Deploy runs **only** after CI succeeds.
* **Artifacts:** No `dist` artifact upload (intentional; previously blew storage quota).
* **API watchdog:** Check the Box watchdog workflow runs before SSHing blind if the alwaysdata API is down.

---

## 4. Filesystem, Bash & Sandbox Quirks

### Stale / incoherent reads & heredoc writes

* **Root overlay bug (2026-12-08):** The `volatile` kata rootfs can serve inconsistent bytes across readers or keep serving old pages after a rewrite.
* **Heredoc unreliability (2026-12-12):** Bash heredoc edits (e.g., `python3 - <<'EOF'`) to previously read files can silently fail or be lost even when reporting success.
* **Mitigations:**
* Prefer file **Write/Edit** tools for tracked edits and **Read** for verification.
* Use heredocs mainly for reads or one-shot probes; always verify scripted writes with `git diff` / `git cat-file`.
* If verification stays incoherent, re-read until two reads agree or write to a fresh path to confirm.



### Bash `[h` sequence mangling (2026-12-24)

* The bash channel can eat the two-character sequence `[h` in commands and displayed output (e.g., `[hidden]` → `idden]`, historical `branches: ain]` in `2ee712a`).
* Do **not** diagnose file corruption from bash output alone (compare with `od -c`, base64, or Read/`git cat-file`), and avoid routing `[h`-containing edits through bash.

---

## 5. Repo History & Guardrails

* **Heavy history:** Still carries a deleted 61 MB MP3 blob (`D5` in `DECISIONS.md`; `git filter-repo` planned). Do not commit new binaries, audio, or artifacts unless instructed.
* **E2E screenshots:** Full E2E runs regenerate tracked `qa/evidence/*.png` files. Restore with `git checkout -- qa/evidence/` unless intentionally re-baselining.
* **Retired & vendored trees:**
* `legacyfeatures/` (last real copy `f2d83e3^`): reference only; do not "fix" or delete casually.
* `vendor/` (e.g., Excalidraw): do not bump or casually clean up.



---

## 6. Process & Architecture Rules

* **Visual/design changes:** Written analysis first; get owner approval before coding. Extend `VISUAL_REVIEW.md` rather than re-analyzing from scratch.
* **Commits & branches:** Working on `main` is authorized. Use Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `refactor:`, `ci:`), one logical change per commit, and pass §2 gates before pushing.
* **DOM listeners:** Padify is a long-lived singleton page. Bind once at init or delegate (no teardown for boot-mounted DOM); use `AbortController` only for removable surfaces (see `CONTRIBUTING.md`).