import { expect, test, type Page } from '@playwright/test';

/**
 * The service worker's whole job, pinned: offline, the reload still boots
 * the app — the shell from the worker's precache, the notes from IndexedDB.
 *
 * This is the C2 regression test. The 2026-11 QA pass called the service
 * worker dead (a dotfile exclusion starved the precache walk); the fix
 * shipped, but every offline spec since then tested the CHIP and the
 * cloud panel standing down — no spec anywhere went offline, reloaded,
 * and demanded the app come back. The one behavior a notepad's offline
 * story exists for was untested.
 *
 * Runs ONLY on the prod lane: the service worker registers under
 * `import.meta.env.PROD`, and the dev server serves no sw.js. The dev
 * lane skips the whole file.
 *
 * The two-reload shape is load-bearing: on a FIRST visit the worker
 * installs and activates but does not control the already-loaded page
 * (no promptless takeover on first install), so the test reloads once
 * ONLINE to come under its control — then goes offline and demands the
 * boot that follows.
 */

const PROD_LANE = process.env.PADIFY_E2E_TARGET === 'prod';

const pageErrors = new WeakMap<Page, string[]>();

test.beforeEach(({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on('pageerror', (error) => errors.push(String(error)));
});

test.afterEach(async ({ page }) => {
  expect(pageErrors.get(page) ?? [], 'uncaught page errors').toEqual([]);
});

test.skip(
  !PROD_LANE,
  'the service worker exists only in production builds — the prod lane runs this spec',
);

test.describe('the offline boot', () => {
  test('offline, reload: the shell comes back from the worker, the note from IndexedDB', async ({
    page,
    context,
  }) => {
    await page.goto('/');
    const editor = page.locator('#note');
    await expect(editor).toBeVisible();

    // A canary in the note — the offline boot must return THIS text, not
    // an empty pad: the shell (SW cache) and the data (IndexedDB) are two
    // halves of the same promise.
    await editor.click();
    await page.keyboard.type('offline canary — the cache owes me this');
    // The prod lane has no dev-module levers; the save settles the same
    // pipeline the way a user leaves it (the placeholder spec's
    // settleSaves discipline: the 400ms debounce and the save chain run
    // their own course).
    await page.waitForTimeout(1_500);

    // The worker must be active before anything else can be claimed.
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      if (!registration.active) {
        throw new Error('service worker never activated on the first visit');
      }
    });

    // The one online reload: a fresh install controls pages only from
    // their NEXT navigation — this reload is what puts the page under the
    // worker's control, which is the state every real offline visit is in.
    await page.reload();
    await expect(editor).toBeVisible();
    await page.evaluate(() => {
      if (!navigator.serviceWorker.controller) {
        throw new Error('no controller after the online reload — the worker does not own the page');
      }
    });
    await expect(editor).toContainText('offline canary');

    // THE contract: the network is gone, the reload still boots the app
    // with the note intact.
    await context.setOffline(true);
    await page.reload();

    await expect(editor).toBeVisible();
    await expect(editor).toContainText('offline canary');

    // And the app knows where it stands: the offline chip answers.
    await expect(page.locator('#offlineChip')).toBeVisible();

    await context.setOffline(false);
  });

  test('a second offline reload is as good as the first — the cache is not a one-shot', async ({
    page,
    context,
  }) => {
    await page.goto('/');
    await expect(page.locator('#note')).toBeVisible();

    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await page.reload();
    await expect(page.locator('#note')).toBeVisible();

    await context.setOffline(true);
    for (let i = 0; i < 2; i++) {
      await page.reload();
      await expect(page.locator('#note')).toBeVisible();
    }
    await context.setOffline(false);
  });
});
