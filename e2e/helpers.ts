import { expect, test, type Page } from '@playwright/test';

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
