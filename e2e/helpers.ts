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
  const pageErrors = new WeakMap<Page, string[]>();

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
