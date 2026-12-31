# Findings — the two-device sync simulator (2026-12-31)

> The harness: `src/testing/sync-sim/`. The real client engine
> (`TabManager` + `cloud/sync.ts`) running TWICE against the real server
> handlers (`handleNotesPut` / `handleNotesGet` over `node:sqlite`), with a
> seeded step generator and convergence invariants checked after every
> step. It is the deterministic, repeatable model of "two people at once"
> the suite lacked.
>
> **State at the end of 2026-12-31: every invariant holds on every seed.**
> The two engine bugs the harness found on its first runs are fixed; their
> minimal repros live on as positive stories.

## Running it

```sh
TZ=UTC npx vitest run src/cloud/sync-sim.test.ts            # the stories
TZ=UTC npx vitest run src/cloud/sync-sim.random.test.ts     # 40 seeds × 20 steps (~40 s)
TZ=UTC npx vitest run src/cloud/sync-sim.determinism.test.ts
```

A failure names its seed and prints the step trace — every line is a DSL
step. Replay a seed with `runRandomScenario(seed, { steps })`
(`src/testing/sync-sim/sim.ts`). Every run of a seed is the same run; the
determinism test pins three seeds × three runs.

## Shape

| File | What it is |
| --- | --- |
| `prng.ts` | mulberry32 seeded PRNG (`formatSeed` prints a seed the way a failure does) |
| `clock.ts` | per-device virtual clock and timer queue; device B runs 123 457 ms ahead of A, every gesture advances 5 ms |
| `realm.ts` | one jsdom window per device plus a "switchboard" that forwards the bare globals (`document`, `localStorage`, `sessionStorage`, timers, `Date`, `indexedDB`, `fetch`) to the active device; it uninstalls per simulator |
| `fake-server.ts` | the REAL server handlers over `node:sqlite` with the real schema and migrations (the account's `users` row is inserted because the schema enforces foreign keys; `schema.sql` is applied directly because `applySchema` reads it through `import.meta.url`, which is not a file URL under vitest) |
| `device.ts` | `SimDevice`: a fresh module graph per boot (`vi.resetModules()`), a real `TabManager`, and the actions (`add`, `edit`, `typeIn`, `delete`, `rename`, `restore`, `purge`, `resolve`, `sync`, `tick`, `reload`, `offline`, `online`) |
| `sim.ts` | `SyncSim`: the contribution ledger, `converge()`, the invariant checks, the random step generator |
| `jsdom.d.ts` | local ambient types for the members of `jsdom` the harness uses |

The DSL: `contribute(side, id, 'content' | 'name', text)` registers text a
device typed; `checkAll({ converge, noConflicts })` runs every invariant;
`checkLive` / `checkDeletedEverywhere` cover the zombie rules.

### Invariants

- **NO LOST WORDS** — every text a device typed is on that device: live, in
  the trash, or in a parked conflict record. The device's OWN later edit
  supersedes an earlier contribution only when the note no longer carries
  the earlier text; a rename supersedes every earlier name either device
  gave the note (titles converge to the latest rename by design).
- **CONVERGENCE** — after `converge()` (cycles until both ledgers are clean
  and a whole round shipped nothing) both devices hold the same live ids
  with identical content, names and order.
- **NO SPURIOUS CONFLICTS** — edits to different notes, or to different
  regions of one note, never park anything.
- **NO ZOMBIES** — a delete the server confirmed stays dead; a restore is
  live everywhere after convergence.
- **MONOTONE** — a device never lands an older, different row for an id
  than its own last landed row.

## Engine bugs found, and fixed

| Id | Repro | Invariant | What happened | Root cause | Fix | Kept as |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | A note converges with `w1`; `B.reload()`; B appends `w2` and syncs; `A.sync()`; converge | NO LOST WORDS | A's merge produced the note WITHOUT `w1`, pushed it, and convergence then erased `w1` from B. Nothing was parked. | The merge ran over a stale/missing base after the reload. | `fc25a60` — a clean stamped row earns its merge base at hydration and on an identical re-delivery (`src/sync/ledger.ts`). | the story "a converged word survives the other device's reload, edit and sync" |
| S2 | A renames to `Shopping`, B to `Groceries` before either pulls | NO LOST WORDS (as first written) | Both devices converged on one name; the other was nowhere — not live, trashed or parked. | A rename-only divergence never reached the merge (the gate keyed on content). | `c385559` — the merge runs on any difference; `b5c08ee` — a rename collision answers clean with this device's title and the push order settles it. The ledger now reads a later rename as superseding the earlier one: a title converging to the latest rename is the designed behaviour, not a loss. | "the rename race converges to one of the two names, with no park" and "a rename of an empty note converges to one of the two names, with no park" |

Related fixes that the harness's first runs pointed at, landed in the same
series (`fix/sync-engine-audit`):

- `48c215c` — the position-drift push in `runSyncOnce` step 3 never carries
  bytes the pull did not confirm (the early MONOTONE reports; see the
  withdrawn findings for what was harness and what was engine).
- `1adce30` — the server's sequence reservation rides the write batch, so
  no cursor can skip a row that was written earlier.
- `47a392c` — a newer trash row refreshes a grave's words by sequence, not
  by the client clock.

## Withdrawn findings (harness defects, recorded so nobody re-hunts them)

- **"Never converges after reload" (seeds 3, 6, 8, 11, 13).** Both devices
  shared one `sessionStorage`, so B sent A's pull cursor. Fixed: one window
  per device.
- **MONOTONE on seeds `0xa 0xf 0x10 …` (first report).** The harness started
  both device clocks at the same instant, which produced equal `updatedAt`
  stamps. With skewed clocks no seed offends on that reading. The step-3
  stale re-push that a second report pointed at was real and is fixed
  (`48c215c`).
- **Different failing seeds on consecutive runs.** Three timing leaks, all
  in the harness: the engine's `Math.random` id minting and the module
  tooling shared one unseeded stream (now swapped in only while a device
  scope is active); the switchboard's global forwarders outlived a
  simulator (now uninstalled on dispose); vitest's `populateGlobal` wrote
  `window`/`self`/`top`/`parent`/`global` onto the device globals and
  reached the runner's (now pre-defined as own properties).
- **Drawing merge "element vanished" (fuzz seed 11).** The oracle did not
  allow an element deleted on BOTH sides. The merge was right.

## Limits (what the harness does not model)

- Fixed clock skew per device, no drift within a run.
- `reload()` models a same-tab reload (the pagehide capture is emulated); a
  new-window reload is not modelled.
- `race()` is the serialized form (B's whole cycle, then A's); there is no
  network gate for finer interleavings yet.
- DOM-only keystrokes count as present on the device through the live
  editor.
