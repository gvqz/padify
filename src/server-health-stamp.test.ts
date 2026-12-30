import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../server/db';

/**
 * The deploy's restart verification is only as honest as the health
 * handler's build identity: the deploy polls /api/health until `build`
 * names the commit it just uploaded, and walks away satisfied. On
 * 2026-12-01 the boot build id was read LAZILY (cached on first health
 * request), so a long-running old process that had never served one
 * read the deploy's fresh stamp, answered the NEW id, and the deploy
 * called the restart verified while the box still ran the previous
 * code — which crashed on its next platform restart and took the API
 * down (qa/evidence/incident-2026-12-01.md, link 3, "the false green").
 *
 * The fix reads the stamp EAGERLY at module load (server/boot-stamp.ts
 * exists to carry that timing as a named property). These tests pin the
 * eagerness — the one line whose regression silently reopens the false
 * green — plus the `stale` reporting and the self-retire exit the
 * deploy's restart path leans on.
 *
 * The stub replaces ../server/boot-stamp (a LOCAL module — vitest
 * propagates local-module mocks into the transitively imported routes
 * graph; builtin mocks like node:fs do NOT reach transitively imported
 * modules, which is why the read lives in its own injectable unit).
 * Each test re-imports routes.ts fresh: the boot id is captured at
 * module load, so the load-time stamp is per-test state.
 */
const state = vi.hoisted(() => ({ stamp: null as string | null }));

vi.mock('../server/boot-stamp', () => ({
  // The load-time read (readBootStamp) and the per-request read
  // (readCurrentStamp) both surface state.stamp — that is the point:
  // the test changes the stamp BETWEEN load and request, and only an
  // eager boot capture keeps those two answers apart.
  readBootStamp: () => state.stamp,
  readCurrentStamp: () => state.stamp,
}));

const importRoutes = async () => {
  vi.resetModules();
  return import('../server/routes');
};

const health = (route: typeof import('../server/routes').route) =>
  route(null as unknown as Db, new Request('http://api.test/api/health'), '/api/health');

const BOOT_BUILD = 'b00tb1adb0a67e1992f9ca8f9d70e1a2c30aaa111';
const DEPLOY_BUILD = 'depl0yed5678ef9a3c1b4d2e5f60718293a4b5c2';

describe('health build identity (the false-green pin)', () => {
  beforeEach(() => {
    state.stamp = null;
    delete process.env.PADIFY_EXIT_ON_NEW_BUILD;
  });
  afterEach(() => {
    delete process.env.PADIFY_EXIT_ON_NEW_BUILD;
    vi.restoreAllMocks();
  });

  it('reports the build this boot started with — read eagerly at module load, never per request', async () => {
    // The box booted with the OLD build stamped; the module loads once,
    // here, with that stamp in place.
    state.stamp = BOOT_BUILD;
    const { route } = await importRoutes();

    // Then the deploy uploads new code and stamps ITS commit — while
    // this long-running process still runs the old build and has never
    // served a health request. A lazy read would answer the NEW id
    // (stale: falsy) and call the restart verified. Eager, the answer
    // names the build actually running, and the difference surfaces as
    // `stale: true` — the deploy's verification can only pass when the
    // NEW process answers.
    state.stamp = DEPLOY_BUILD;

    const response = await health(route);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; build?: string; stale?: boolean };
    expect(body.ok).toBe(true);
    expect(body.build).toBe(BOOT_BUILD);
    expect(body.stale).toBe(true);
  });

  it('without a stamp there is no build field — and a stamp appearing later still cannot rewrite the boot id', async () => {
    const { route } = await importRoutes();

    const before = await health(route);
    expect(before.status).toBe(200);
    // Local/dev shape (no deploy stamp): no build field, and probes
    // written before the `music` field keep working (it is additive —
    // the same principle the build field shipped under).
    expect(await before.json()).toEqual({ ok: true, music: { offline: false, botWalled: null } });

    // A deploy stamps while a process that booted WITHOUT one is
    // serving: no build field to compare against, but the discrepancy
    // is still loud.
    state.stamp = DEPLOY_BUILD;
    const after = await health(route);
    const body = (await after.json()) as { ok: boolean; build?: string; stale?: boolean };
    expect(body.build).toBeUndefined();
    expect(body.stale).toBe(true);
  });

  it('with PADIFY_EXIT_ON_NEW_BUILD=1 a stale answer schedules exactly one self-retire exit', async () => {
    // The restart path on platforms that cannot be told "restart": the
    // health call answers stale once, then the process exits so the
    // supervisor boots the code the files already carry. The exit is
    // stubbed — the real one would kill this worker — and the
    // once-and-only-once schedule is the contract (every health poll
    // during the deploy's verification window must not stack exits).
    state.stamp = BOOT_BUILD;
    const { route } = await importRoutes();
    state.stamp = DEPLOY_BUILD;
    process.env.PADIFY_EXIT_ON_NEW_BUILD = '1';
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never as () => never);
    // Fake timers so the scheduled 250 ms beat fires HERE, under the
    // no-op stub — never for real, after the test, in this worker.
    vi.useFakeTimers();
    try {
      const first = await health(route);
      expect(((await first.json()) as { stale?: boolean }).stale).toBe(true);

      const second = await health(route);
      expect(((await second.json()) as { stale?: boolean }).stale).toBe(true);

      // Neither answer exits synchronously — the beat is scheduled, and
      // the schedule flag must keep the second stale answer from adding
      // a second timer.
      expect(exit).not.toHaveBeenCalled();

      vi.runAllTimers();
      // ONE exit across TWO stale answers: the scheduling regression
      // (exitScheduled never set) would fire twice here.
      expect(exit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stale answer retires through the installed drain, never a bare exit', async () => {
    // index.ts installs its graceful drain as the retire hook (the bare
    // exit used to cut whatever request was mid-flight — the drain's whole
    // reason to exist). The hook runs once per schedule; process.exit is
    // never reached.
    state.stamp = BOOT_BUILD;
    const { route, setSelfRetireHook } = await importRoutes();
    const drained = vi.fn();
    setSelfRetireHook(drained);
    state.stamp = DEPLOY_BUILD;
    process.env.PADIFY_EXIT_ON_NEW_BUILD = '1';
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never as () => never);
    vi.useFakeTimers();
    try {
      await health(route);
      await health(route);
      vi.runAllTimers();
      expect(drained).toHaveBeenCalledTimes(1);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
