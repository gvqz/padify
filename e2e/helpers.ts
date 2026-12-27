import { expect, test, type BrowserContext, type Page } from '@playwright/test';
/**
 * The shared e2e helpers — the wiring every spec kept re-implementing by
 * hand. Grown from the 2026-12-21 test-strategy pass: the zero-console
 * bar existed in 31 of 45 specs, each as its own copy of the same
 * WeakMap + hooks block, and 14 specs had no bar at all.
 *
 * New specs should import from here instead of copying the block; the
 * specs that still carry their own inline copy can migrate as they are
 * touched (a mechanical swap — do it in the commit that touches the
 * spec anyway, not in a dedicated churn pass).
 */

const pageErrors = new WeakMap<Page, string[]>();

/**
 * The zero-uncaught-page-error bar: every page the test drives must
 * finish with NO uncaught exceptions. Register once at a spec file's
 * top level (outside any describe):
 *
 *   import { useZeroPageErrorBar } from './helpers';
 *   useZeroPageErrorBar();
 *
 * The failure message carries the collected errors, so a red bar says
 * what fired, not just that something did.
 */
export function useZeroPageErrorBar(): void {
  test.beforeEach(({ page }) => {
    const errors: string[] = [];
    pageErrors.set(page, errors);
    page.on('pageerror', (error) => errors.push(String(error)));
  });

  test.afterEach(async ({ page }) => {
    expect(pageErrors.get(page) ?? [], 'uncaught page errors').toEqual([]);
  });
}

/**
 * Drain a page's error ledger in place — for the one crash a test
 * itself FIRES (the deliberate seams: the island boundary test throws
 * inside the render, React's development build re-throws what the
 * boundary caught so tooling sees it). The rethrow is the crash being
 * contained, not an uncaught failure, so the test clears the ledger
 * after the card proves the containment — the afterEach audit then
 * reads the page the rest of the test lived in. Draining in place (not
 * swapping the array) keeps the beforeEach-captured reference live.
 */
export function clearPageErrorLedger(page: Page): void {
  pageErrors.get(page)?.splice(0, pageErrors.get(page)!.length);
}

const trackedWindows = new WeakMap<Page, string[]>();

/**
 * Registers a window whose uncaught page errors ride the SAME afterEach
 * assertion — the second device in a two-window sync test collects into
 * the hook's map, so its failures fail the test like the first one's.
 * Returns the array (tests that assert mid-test read it directly).
 */
export function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  trackedWindows.set(page, errors);
  page.on('pageerror', (error) => errors.push(String(error)));
  return errors;
}

/**
 * Pin the runner's real platform identity on engines that forget it.
 *
 * Playwright's WebKit reports MacIntel + a Macintosh user agent on
 * EVERY OS — that is the Safari engine's self-image — so a Linux CI
 * runner "becomes" an Apple platform on the webkit lane, and every
 * platform-key hint the app renders (Ctrl vs ⌘) flips with it. The
 * specs that test "the runner's native Linux platform" call this in a
 * beforeEach BEFORE page.goto: it overrides navigator.platform and
 * navigator.userAgent (the two inputs of src/lib/platform.ts's
 * detection) with the runner's actual identity. Chromium and Firefox
 * on Linux already report it — the override is applied unconditionally
 * so the specs assert one story on every engine.
 */
export function forceNonAppleIdentity(page: Page): void {
  void page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'platform', {
      get: () => 'Linux x86_64',
      configurable: true,
    });
    Object.defineProperty(Navigator.prototype, 'userAgent', {
      get: () =>
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) PadifyE2E/1.0',
      configurable: true,
    });
  });
}

/**
 * Give a context a working async clipboard — or the closest honest
 * emulation the engine allows (the engine lanes, 2026-12-24).
 *
 * Chromium and WebKit grant 'clipboard-read'/'clipboard-write' as real
 * permissions. Firefox has no such permission — grantPermissions throws
 * "Unknown permission: clipboard-read" — so its clipboard arrives via a
 * same-page shim: writeText records into a window slot, readText answers
 * the last write. The app's copy code runs identically on both paths;
 * only the browser's clipboard plumbing is emulated, never the app.
 *
 * Call BEFORE the page navigates when you can (a beforeEach, or the top
 * of a test before page.goto — the shim rides an init script). When the
 * page is already loaded, pass it as the second argument: the live
 * document gets the shim patched in directly.
 */
export async function grantClipboard(context: BrowserContext, page?: Page): Promise<void> {
  try {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    return;
  } catch {
    // Firefox: no clipboard permissions exist — install the shim below.
  }
  await context.addInitScript(shimClipboard);
  if (page) {
    await page.evaluate(shimClipboard);
  }
}

/**
 * The in-page clipboard shim. Serialized twice (init script + evaluate),
 * so it must be fully self-contained. Installs idempotently.
 */
function shimClipboard(): void {
  const w = window as typeof window & { __e2eClipboard?: string };
  if (
    w.__e2eClipboard !== undefined &&
    (navigator.clipboard as { __e2eShim?: boolean }).__e2eShim
  ) {
    return; // already shimmed by an earlier init script on this document
  }
  let last = '';
  const shim = {
    __e2eShim: true,
    writeText: (text: string): Promise<void> => {
      last = text;
      w.__e2eClipboard = text;
      return Promise.resolve();
    },
    readText: (): Promise<string> => Promise.resolve(last),
  };
  try {
    Object.defineProperty(window.navigator, 'clipboard', {
      value: shim,
      configurable: true,
    });
  } catch {
    /* the engine locked the property; the shim cannot install */
  }
}

/**
 * Waits for a persist that commits AFTER `sinceMs` — the observable the
 * capture/persist debounce sleeps used to guess: the app stamps
 * body.dataset.lastSavedAt on every TabManager.persist commit, so "my
 * edit landed" is a poll, not a fixed 2000ms that wasted the fast runner
 * and raced the slow one.
 */
export async function waitForSavedAfter(page: Page, sinceMs: number): Promise<void> {
  await expect
    .poll(async () => page.evaluate(() => Number(document.body.dataset.lastSavedAt ?? 0)), {
      timeout: 15_000,
      message: 'the persist to commit past the marker',
    })
    .toBeGreaterThan(sinceMs);
}

/**
 * Waits until bootPadify() / initApp() has finished wiring shortcuts,
 * tabs, and shell listeners (the body carries padifyReady="1"). Use
 * before firing document-level shortcuts immediately after page.goto().
 */
export async function waitForAppReady(page: Page): Promise<void> {
  await expect
    .poll(async () => page.evaluate(() => document.body.dataset.padifyReady === '1'), {
      timeout: 15_000,
      message: 'the app shell and shortcuts to finish booting (padifyReady)',
    })
    .toBe(true);
}

/**
 * Writes settings straight into the padify kv store (IndexedDB) — the
 * lane-portable replacement for the old `localStorage.setItem` seeding.
 * That pattern rode the boot migration (STORAGE-AMPUTATION.md tranche 1's
 * legacy import), which tranche 2 amputated: a bare localStorage key is
 * now invisible to a booted app. This helper boots the app once (the
 * database exists by then), writes the rows, and reloads — the app's own
 * hydrate reads them back exactly as a real install would have them.
 *
 * Call it BEFORE the assertions: it performs its own goto + reload.
 */
export async function seedSettings(
  page: Page,
  entries: Record<string, string>,
  remove: string[] = [],
): Promise<void> {
  await page.goto('/');
  // DRAIN THE BOOT'S OWN WRITES FIRST — by signal, not by stopwatch. The
  // boot's write burst (defaults, migration pins) drains through the kv
  // coalescer's flush, and the app stamps the drain on the body
  // (kvSettledAt, wired in app.ts beside lastSavedAt). The old 700ms
  // grace sleep wasted the fast lane's time and raced the slow lanes'
  // burst — the settle poll answers "has the burst committed", the
  // read-back guard below remains the straggler net.
  await expect
    .poll(async () => page.evaluate(() => Number(document.body.dataset.kvSettledAt ?? 0)), {
      timeout: 15_000,
      message: 'the boot write burst to drain (kvSettledAt stamped)',
    })
    .toBeGreaterThan(0);
  await page.evaluate(
    async ({ data, drop }) => {
      await new Promise<void>((resolve, reject) => {
        // No version pin — opens whatever version the app created.
        const open = indexedDB.open('padify');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          try {
            const tx = db.transaction('kv', 'readwrite');
            for (const [key, value] of Object.entries(data)) {
              tx.objectStore('kv').put({ key, value, v: 1 });
              // The write-through copy: the pre-paint theme script and the
              // SW-cached old builds read localStorage synchronously — a
              // real stateSet lands there too.
              localStorage.setItem(key, value);
            }
            for (const key of drop) {
              tx.objectStore('kv').delete(key);
              localStorage.removeItem(key);
            }
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onerror = () => {
              db.close();
              reject(tx.error);
            };
          } catch (error) {
            db.close();
            reject(error as Error);
          }
        };
      });
    },
    { data: entries, drop: remove },
  );

  // THE READ-BACK GUARD: if a straggler write (a late flush, a pagehide
  // drain) clobbered a seeded row or resurrected a removed one, rewrite
  // it and let it settle — the seed must be what the reload boots from,
  // not whatever the first boot's tail left behind.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const clobbered = await page.evaluate(
      async ({ data, drop }) => {
        const mismatched: Record<string, string> = {};
        const resurrected: string[] = [];
        await new Promise<void>((resolve) => {
          const open = indexedDB.open('padify');
          open.onerror = () => resolve();
          open.onsuccess = () => {
            const db = open.result;
            try {
              const tx = db.transaction('kv', 'readwrite');
              const store = tx.objectStore('kv');
              for (const [key, value] of Object.entries(data)) {
                const row = store.get(key);
                const row2 = row as unknown as {
                  result?: { value?: string } | undefined;
                };
                row.onsuccess = () => {
                  if (row2.result?.value !== value) {
                    mismatched[key] = value;
                    store.put({ key, value, v: 1 });
                    localStorage.setItem(key, value);
                  }
                };
              }
              for (const key of drop) {
                const del = store.get(key);
                const del2 = del as unknown as {
                  result?: { key?: string } | undefined;
                };
                del.onsuccess = () => {
                  if (del2.result) {
                    resurrected.push(key);
                    store.delete(key);
                    localStorage.removeItem(key);
                  }
                };
              }
              tx.oncomplete = () => {
                db.close();
                resolve();
              };
              tx.onerror = () => {
                db.close();
                resolve();
              };
            } catch {
              db.close();
              resolve();
            }
          };
        });
        return { mismatched, resurrected };
      },
      { data: entries, drop: remove },
    );
    if (Object.keys(clobbered.mismatched).length === 0 && clobbered.resurrected.length === 0) {
      break;
    }
    await page.waitForTimeout(300);
  }
  await page.reload();
  await expect
    .poll(
      async () =>
        page.evaluate(
          () =>
            document.body.dataset.padifyReady === '1' &&
            (document.body.dataset.notesSettled ?? '0') ===
              (document.body.dataset.notesPending ?? '0'),
        ),
      { timeout: 15_000, message: 'the post-seed boot and note writes to settle' },
    )
    .toBe(true);
}
