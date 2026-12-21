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
- **WebKit / Firefox / mobile do not exist yet.** Chromium-only is a
  measured decision, not an oversight: the PWA risk class (install,
  storage persistence, service worker lifecycle, beforeinput quirks)
  behaves differently on WebKit, and a lane nobody maintains is a lane
  that goes permanently red. The decision is tracked in the P3 surface
  issue (see the issue tracker): add WebKit AFTER the helper
  consolidation below, or accept it as the known blind spot. Hand-set
  viewports in specs (e.g. offline.spec's 390×844) are the current
  mobile story; a real mobile project lane is the honest fix.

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

88 fixed `waitForTimeout` calls shipped at the 2026-12-21 count. The
rule for new code: **no new fixed sleeps** — wait for an observable
(the same discipline the app's own UI follows; `expect(...).toBeVisible`
IS the wait). The existing sleeps are a ledger, not a shrine: retire
them inside the spec they live in when it is next touched, worst-first
(the current worst offenders: sync-conflicts 2,600 ms ×4,
drawing-canvas 2,000 ms ×5, markdown-mermaid 3,000 ms). A sleep retired
in a spec that still passes is worth three sleeps written correctly in
a spec that now flakes differently.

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
