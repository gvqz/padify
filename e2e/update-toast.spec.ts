import { expect, test, type Page } from '@playwright/test';

/**
 * The update toast's own face, measured in a real browser with the app's
 * full stylesheet stack loaded. The card-only contract (copy, answers,
 * takeover, busy state) is unit-tested in src/ui/update-toast.test.ts; what
 * only the browser can catch is the cascade collision that shipped with the
 * toast: its state class was `.show`, and the folded Bootstrap base layer
 * owns `.show { display: block !important }` — so the pill's display:flex
 * lost, title/sub stacked above the buttons and a 143×84 block rendered
 * instead of the owner's ~267×53 inline row (VISUAL_REVIEW §20).
 *
 * Dev-lane only: it imports the source module through Vite's dev server so
 * it can open the toast on demand. The production update flow itself is
 * pinned by src/sw-update-watcher.test.ts (missed updatefound, already-
 * waiting worker, periodic visible checks) and verified against a real
 * two-version production build in the hand-off.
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

test.describe('the update toast face', () => {
  test.skip(PROD_LANE, 'imports the dev module directly; the production flow is unit-pinned');

  test('opens as the compact horizontal pill docked bottom-right', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await page.evaluate(async () => {
      const modulePath = '/src/ui/update-toast.ts';
      const { openUpdateToast } = (await import(/* @vite-ignore */ modulePath)) as {
        openUpdateToast: () => Promise<boolean>;
      };
      void openUpdateToast();
    });

    const toast = page.locator('.padify-toast-inline.is-visible');
    await expect(toast).toBeVisible();
    // The collision guard: the pill must keep display:flex against the app's
    // bootstrap base layer, and never borrow its `.show` display:block rule.
    await expect(toast).toHaveCSS('display', 'flex');
    // Let the entrance transition settle before measuring the settled pill.
    await expect(toast).toHaveCSS('opacity', '1');
    expect(
      await page.locator('.padify-toast-inline').evaluate((el) => el.classList.contains('show')),
    ).toBe(false);

    const layout = await page.evaluate(() => {
      const box = (selector: string) => {
        const rect = document.querySelector(selector)!.getBoundingClientRect();
        return {
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
          width: rect.width,
          height: rect.height,
          centerY: rect.top + rect.height / 2,
        };
      };
      return {
        viewport: { width: innerWidth, height: innerHeight },
        toast: box('.padify-toast-inline'),
        text: box('.padify-ti-text'),
        title: box('.padify-ti-title'),
        sub: box('.padify-ti-sub'),
        actions: box('.padify-ti-actions'),
        later: box('.padify-ti-ghost'),
        reload: box('.padify-ti-primary'),
      };
    });

    // One compact row, not the stacked block a `.show` display override
    // produced (measured 143×84 then; the prototype is ~267×53).
    expect(layout.toast.height).toBeLessThan(64);
    expect(layout.toast.width).toBeGreaterThan(layout.toast.height * 3);
    expect(layout.actions.left).toBeGreaterThanOrEqual(layout.text.right + 10);
    expect(Math.abs(layout.actions.centerY - layout.toast.centerY)).toBeLessThan(1.5);
    expect(Math.abs(layout.text.centerY - layout.toast.centerY)).toBeLessThan(1.5);

    // The two-line copy block: title above sub, same left edge.
    expect(layout.sub.top).toBeGreaterThanOrEqual(layout.title.bottom);
    expect(Math.abs(layout.sub.left - layout.title.left)).toBeLessThan(0.6);

    // The actions row: Later then Reload, contained in the pill.
    expect(layout.reload.left).toBeGreaterThan(layout.later.right);
    expect(layout.reload.right).toBeLessThanOrEqual(layout.toast.right);
    expect(layout.later.left).toBeGreaterThanOrEqual(layout.toast.left);

    // Docked to the viewport's bottom-right corner with the prototype's 24px
    // inset — not stranded mid-screen or off the edge.
    expect(Math.abs(layout.viewport.width - layout.toast.right - 24)).toBeLessThan(1.5);
    expect(Math.abs(layout.viewport.height - layout.toast.bottom - 24)).toBeLessThan(1.5);

    // Later still dismisses the pill.
    await page.locator('.padify-ti-ghost').click();
    await expect(page.locator('.padify-toast-inline')).not.toHaveClass(/is-visible/);
  });
});
