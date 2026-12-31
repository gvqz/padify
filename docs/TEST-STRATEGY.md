# Test strategy

The working answers to "what do we test, where, and why" — written down
after the 2026-12-21 review found the discipline lived in habit and
history but not in one place. Each section states the RULE, the WHY,
and the debt it acknowledges.

## The two lanes (and the lane that does not exist yet)

- **The dev lane** (`npx playwright test`, CI's three shards) boots the
  Vite dev server + the real Bun API on a throwaway SQLite database.
  Its job: fast, parallel signal on app behavior. Some determinism
  levers exist only here (the `/src/` module imports specs use to
  force syncs and drains).
- **The prod lane** (`PADIFY_E2E_TARGET=prod`, CI's e2e-prod job) builds
  the real dist and serves it with `vite preview` — the exact deployed
  artifact. Its job: the behaviors that only exist in a build — the
  service worker (see e2e/offline-reload.spec.ts), the bundled-module
  shape, production-only code paths.
- **The engine lanes (2026-12-24): Firefox and WebKit run the same
  suite.** `ci.yml`'s `e2e-engines` job runs `npx playwright test
  --project=firefox|webkit` — the identical specs, the identical
  dev-lane stack, one runner per engine. There is deliberately no
  second, engine-specific suite to rot: an engine difference can only
  be a real engine difference. Chromium keeps the sharded fast lane
  and the prod artifact lane (the engines cover the dev lane only —
  tripling the 45-minute prod lane per engine buys little). WebKit
  rode `continue-on-error` during bring-up and flips to blocking when
  it holds green. The bring-up already surfaced two real engine bugs:
  Firefox cannot escape a blockquote with Enter (#195 — one spec is
  `test.fixme`-gated to Firefox until it ships). A non-fatal Firefox sink
  error used to be treated as a dead stream; that app bug is fixed (#196
  shipped, D13 — the advancing clock is the discriminator). The music specs
  still seed volume 0 on sink-less engines because headless Firefox/WebKit
  have no audio output and the bar contracts under test are about the queue,
  not the decibels — not because #196 is outstanding.
- **The engine-probe loop (2026-12-24):** the `webkit-probe` branch
  carries a branch-only workflow (`.github/workflows/engine-probe.yml`)
  that runs a diagnostic spec against any engine on demand — one CI
  run answers capability questions (MediaRecorder presence, Document
  PiP, native Enter vocabulary in a PRE, popup-close lifecycle) that
  static reading never could. It never runs on main, and its spec file
  stays off the main suite. Findings so far, all engine facts (not app
  bugs, and all verified against the real engine, not folklore):
  Playwright's Linux WebKit has **no MediaRecorder and no
  navigator.mediaDevices** (voice capture skips there; real Safari has
  both, `audio/mp4` — the recorder ladder's third rung); **no Document
  Picture-in-Picture** (the entry point hides on those engines); its
  native Enter in a contenteditable PRE **splits the block** where
  Chromium grows a line (the port owns the in-code Enter now, planting
  the same `<br>`); and adopting a node out of a dying popup document
  inside its own pagehide **can kill the page** (the floating window's
  close restores-then-closes, with a model-remount fallback). WebKit's
  `execCommand('insertText')` in a textarea fires a bizarre input pair
  (`insertParagraph` + `insertText`), and its download shim sanitizes
  spaces to underscores in suggested filenames.
- **Mobile is still hand-set viewports in specs** (e.g. offline.spec's
  390×844). A real `devices['iPhone …']` project lane remains the
  honest fix — parked in the P3 surface issue.
- **The residual Safari-only blind spot, named:** Playwright's Linux
  WebKit is the closest Safari proxy CI can afford, but it cannot
  reproduce iOS-only behavior — ITP's 7-day script-storage eviction
  (the app's answer is `navigator.storage.persist()` at boot plus the
  degraded-boot path), private-mode IndexedDB (which throws on open —
  the storage layer's unreadable-store handling covers the shape), and
  proprietary media codecs (music playback on Safari). Those stay a
  manual-iOS-check item, not a CI promise. Voice CAPTURE joined that
  list from the proxy side: the Linux WebKit build cannot record at
  all, so the voice flows' engine coverage is Chromium + Firefox.

## Coverage — measured, ratcheted, never eyeballed

`npm run test:coverage` runs the unit suite with
`@vitest/coverage-v8`, counting EVERY source file (`all: true` — the
untested set is the point of the report; ~15.5k LOC of it was invisible
until someone counted by hand). The thresholds in vitest.config.ts are
a RATCHET: they sit ~1 point under the measured baseline (66.19 lines /
82.48 branches / 81.97 functions, 2026-12-21) and CI's coverage job
enforces them. The rules, same as qa/perf/README.md's budget
discipline:

1. Never raise a threshold to hide a regression.
2. Raise it only when the number genuinely moved up, in the commit
   that moved it.
3. The known untested set (music-player/index.ts, tasks hub/calendar,
  cloud share-ui/ui, find-bar, app.ts and the boot chain, the drawing
  canvas, exports) is the backlog; the lcov artifact from any CI run
  answers "what exactly is still dark".

## The zero-uncaught-page-error bar — everywhere

Every spec asserts the pages it drove finished with no uncaught
exceptions. The wiring is ONE import (see e2e/helpers.ts):

```ts
import { useZeroPageErrorBar } from './helpers';
useZeroPageErrorBar();
```

New specs import it; the older specs that still carry their own inline
WeakMap copy migrate as they are touched — a mechanical swap in the
commit that touches the spec anyway, never a dedicated churn pass.

## Sleeps are debt — the ledger

88 fixed `waitForTimeout` calls shipped at the 2026-12-21 count; the
December audit measured 103; the determinism-debt pass brought the
suite to 83 (the worst offenders retired: sync-conflicts' 2,600 ms ×4,
drawing-canvas's 2,000 ms ×5, markdown-mermaid's 3,000 ms, the
seedSettings helper's 700 ms grace beat now polls the app's own settle
signals — `body.dataset.lastSavedAt` and `body.dataset.kvSettledAt` —
and the rename-race test waits for the strip's auto-named title
instead of 600 ms that raced the slow lanes). The rule for new code:
**no new fixed sleeps** —
wait for an observable (the same discipline the app's own UI follows;
`expect(...).toBeVisible` IS the wait). The existing sleeps are a
ledger, not a shrine: retire them inside the spec they live in when it
is next touched, worst-first. A sleep retired in a spec that still
passes is worth three sleeps written correctly in a spec that now
flakes differently.

## Characterization tests pin quirks on purpose

The characterization files (tabs, rich-toolbar, context-menu, timer,
surface, picker) mount real DOM and assert current behavior — including
the quirks — with the update policy written in each file's header:
update the test in the same commit and say why. They are regression
teeth, not endorsements; a quirk test with a comment is a documented
decision, and deleting one silently is how the quirk comes back.

## Flakes: retry once, then fix the test

`retries: 1` on both lanes (playwright.config.ts carries the story: a
zero-retry prod lane was tried, and it was an outage generator). A test
that flakes TWICE in a week gets fixed, not retried harder — the fix is
usually an observable that was being approximated with timing. Nothing
is quarantined: a skipped test needs a comment naming its issue, and
`test.skip` without a reason is a red flag in review.

## What each suite owns

- **The two-device sync simulator (2026-12-31)** — `src/testing/sync-sim/`,
  driven by `src/cloud/sync-sim.test.ts` (hand-written stories) and
  `src/cloud/sync-sim.random.test.ts` (the seeded random run). It runs the
  REAL client engine twice — two fresh module graphs of `src/tabs.ts`,
  `src/storage` and `src/cloud/sync.ts` (one `vi.resetModules()` per device
  boot), each in its own jsdom window (`realm.ts`'s switchboard forwards the
  bare globals to the active device), with its own clock and timer queue
  (`clock.ts`) and its own IndexedDB database — against the REAL server
  handlers over `node:sqlite` (`fake-server.ts`; only the network is
  scripted). **Run it alone:** `TZ=UTC npx vitest run
  src/cloud/sync-sim.random.test.ts` (40 seeds × 20 steps, ~25 s) or the
  stories file. **Read a failing seed:** the message names the seed
  (`0x…`) and prints the trace — every line is a DSL step
  (`A.edit(<id>, +w3)`, `B.sync()`, `race()`, `A.reload()`…); replay it with
  `runRandomScenario(seed, { steps })` from `src/testing/sync-sim/sim.ts`.
  **Add a scenario:** in a story test, `const sim = await SyncSim.create(seed)`,
  then drive `sim.A`/`sim.B` (`add`, `edit`, `typeIn`, `delete`, `rename`,
  `restore`, `purge`, `resolve`, `sync`, `tick`, `reload`, `offline`,
  `online`), register what each device typed with `sim.contribute(side, id,
  'content' | 'name', text)`, run `await sim.converge()`, and assert with
  `sim.checkAll({ converge: true, noConflicts: true })` (plus
  `checkLive`, `checkDeletedEverywhere`). The invariants it checks: NO LOST
  WORDS (every typed text is on the device that typed it — live, trash, a
  parked conflict record or the live editor — and after convergence on the
  other device too, or parked), CONVERGENCE (same live ids, order, content,
  names and trash), NO SPURIOUS CONFLICTS, NO ZOMBIES, MONOTONE. To add a
  random step, extend `randomStep` in `sim.ts`. The known suspects and the
  harness's limits are recorded in `qa/findings-2026-12-31-sync-sim.md`.

- **vitest (unit, 140+ files)**: everything pure or DOM-mounted — the
  editor model, the markdown renderer (differential against the
  CommonMark fixture), storage/sync/merge, the server contract tests,
  the generated-code drift pins, the shared UI primitives.
- **Playwright (45+ specs)**: the user-observable flows, the boot, the
  cross-module wiring. Chromium first; the SW contract on the prod lane.
- **scripts/perf-lab.mjs + qa/perf/**: the budgets, baselines, and the
  update discipline (see qa/perf/README.md).
- **The box watchdog**: not a test suite, but the one check that runs
  forever — liveness plus the music truth (bot-wall evidence) on
  /api/health.
