import { expect, test, type Page } from '@playwright/test';
import { seedSettings } from './helpers';

/**
 * The update notice's two-beat flow, measured in a real browser under the
 * app's full stylesheet stack (VISUAL_REVIEW §21):
 *   1. 'Downloading update…' — the standard Padify notification at the
 *      bottom centre, compared live and property-for-property against the
 *      real #toast. Both are INVERTED against the page, by owner decision:
 *      light app → dark popup; dark app → light popup. A white popup on
 *      the white UI does not read, so the contrast is deliberate.
 *   2. READY — the same pill animates (width/height/radius/surface/ink)
 *      into the modern update card, still bottom-centre and in the same
 *      inverted polarity: the original #121212 dark card with light
 *      primary in a light app; the crisp white card with ink primary in
 *      a dark app.
 *
 * Only the browser sees the cascade (the `.show` display:block collision
 * in §20) and the WAAPI geometry animation. The dev lane imports the
 * source modules on demand; the production update-delivery branch is
 * pinned by src/sw-update-watcher.test.ts and exercised against a real
 * three-build production lab in the hand-off.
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

async function boot(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.emulateMedia({ colorScheme: theme });
  if (theme === 'dark') {
    await seedSettings(page, { mode: 'dark' });
  } else {
    await page.goto('/');
  }
  await page.waitForSelector('#note[data-empty]', { timeout: 15_000 });
}

test.describe('the update notice face', () => {
  test.skip(PROD_LANE, 'imports the dev modules directly; the production flow is unit-pinned');

  for (const theme of ['light', 'dark'] as const) {
    test(`${theme}: the fetching pill matches the inverted normal notification, then morphs into the card`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await boot(page, theme);

      // ── Reference: the app's genuine normal toast (what italics/bold feedback uses).
      await page.evaluate(async () => {
        const modulePath = '/src/ui/toast.ts';
        const { showToast } = (await import(/* @vite-ignore */ modulePath)) as {
          showToast: (message: string) => void;
        };
        showToast('Downloading update…');
      });
      const normalToast = page.locator('#toast');
      await expect(normalToast).toHaveClass(/show/);
      await expect(normalToast).toHaveCSS('opacity', '1');
      const normal = await normalToast.evaluate((el) => {
        const cs = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return {
          width: rect.width,
          height: rect.height,
          centerX: rect.left + rect.width / 2,
          bottomGap: innerHeight - rect.bottom,
          backgroundColor: cs.backgroundColor,
          color: cs.color,
          borderRadius: cs.borderRadius,
          borderColor: cs.borderTopColor,
          padding: cs.padding,
          boxShadow: cs.boxShadow,
          fontFamily: cs.fontFamily,
          fontSize: cs.fontSize,
          fontWeight: cs.fontWeight,
          lineHeight: cs.lineHeight,
        };
      });
      await page.evaluate(() => {
        document.getElementById('toast')!.className = '';
      });
      await expect(normalToast).not.toHaveClass(/show/);

      // ── Beat 1: the watcher's installing signal shows the fetching pill.
      await page.evaluate(async () => {
        const modulePath = '/src/ui/update-toast.ts';
        const { beginUpdateFetching } = (await import(/* @vite-ignore */ modulePath)) as {
          beginUpdateFetching: () => void;
        };
        beginUpdateFetching();
      });
      const toast = page.locator('.padify-toast-inline');
      await expect(toast).toHaveAttribute('data-phase', 'fetching');
      await expect(toast).toHaveCSS('display', 'flex');
      await expect(toast).toHaveCSS('opacity', '1');
      await expect(toast).toHaveCSS('visibility', 'visible');
      // `.show` belongs to the Bootstrap base layer's display:block rule.
      expect(await toast.evaluate((el) => el.classList.contains('show'))).toBe(false);
      await expect(page.locator('.padify-ti-fetching')).toHaveText('Downloading update…');
      // Nor is it a bottom-right card any more — it is centred like #toast,
      // and anchored to the same 34px bottom inset through its region.
      const region = page.locator('.padify-toast-region');
      await expect(region).toHaveCSS('place-items', 'end center');
      await expect(region).toHaveCSS('padding-bottom', '34px');

      const fetching = await toast.evaluate((el) => {
        const cs = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return {
          width: rect.width,
          height: rect.height,
          centerX: rect.left + rect.width / 2,
          bottomGap: innerHeight - rect.bottom,
          backgroundColor: cs.backgroundColor,
          color: cs.color,
          borderRadius: cs.borderRadius,
          borderColor: cs.borderTopColor,
          padding: cs.padding,
          boxShadow: cs.boxShadow,
          fontFamily: cs.fontFamily,
          fontSize: cs.fontSize,
          fontWeight: cs.fontWeight,
          lineHeight: cs.lineHeight,
        };
      });
      // Beat 1 is indistinguishable from the normal notification — geometry,
      // type, shadow AND inverted colour. A light app gets dark popups and
      // a dark app gets light popups (owner rule, VISUAL_REVIEW §23).
      expect(fetching).toEqual(normal);
      if (theme === 'light') {
        expect(normal.backgroundColor).toBe('rgb(23, 23, 23)');
        expect(normal.color).toBe('rgb(250, 250, 250)');
        await expect(toast).toHaveCSS('background-color', 'rgb(23, 23, 23)');
        await expect(toast).toHaveCSS('color', 'rgb(250, 250, 250)');
        expect(fetching.borderColor).toBe('rgba(255, 255, 255, 0.08)');
      } else {
        expect(normal.backgroundColor).toBe('rgb(237, 237, 237)');
        expect(normal.color).toBe('rgb(23, 23, 23)');
        await expect(toast).toHaveCSS('background-color', 'rgb(237, 237, 237)');
        await expect(toast).toHaveCSS('color', 'rgb(23, 23, 23)');
        expect(fetching.borderColor).toBe('rgba(0, 0, 0, 0.2)');
      }

      // ── Beat 2: openUpdateToast() lets the dwell finish, then morphs ONE
      // element into the modern card. Sample rAF frames to prove the
      // geometry actually animates rather than snapping.
      const morph = await page.evaluate(async () => {
        const modulePath = '/src/ui/update-toast.ts';
        const { openUpdateToast } = (await import(/* @vite-ignore */ modulePath)) as {
          openUpdateToast: () => Promise<boolean>;
        };
        void openUpdateToast();
        const el = document.querySelector<HTMLElement>('.padify-toast-inline')!;
        const started = performance.now();
        const widths: number[] = [];
        let sawRunningAnimation = false;
        return await new Promise<{
          widths: number[];
          sawRunningAnimation: boolean;
          timedOut: boolean;
        }>((resolve) => {
          const tick = (): void => {
            if (el.dataset.phase === 'ready') {
              widths.push(el.getBoundingClientRect().width);
              if (el.getAnimations().some((animation) => animation.playState === 'running')) {
                sawRunningAnimation = true;
              }
              if (el.getAnimations().length === 0) {
                resolve({ widths, sawRunningAnimation, timedOut: false });
                return;
              }
            }
            if (performance.now() - started > 6000) {
              resolve({ widths, sawRunningAnimation, timedOut: true });
              return;
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
      });
      expect(morph.timedOut, 'morph settled').toBe(false);
      expect(morph.sawRunningAnimation, 'a real animation drove the morph').toBe(true);
      expect(morph.widths.length).toBeGreaterThanOrEqual(4);
      // The pill starts as the 250px notification and grows into the wider
      // card. The first OBSERVED frame may already be a few animation
      // steps in — WebKit's first rAF sample can land a full step further
      // than Chromium's (the webkit lane measured 261.3 against a 250
      // reference), and sub-pixel font metrics add their own hair. The
      // floor comparison tolerates the head start — "starts at the pill"
      // is the claim, not "the very first sample is exactly 250".
      expect(morph.widths[0]).toBeLessThan(normal.width + 20);
      expect(morph.widths[morph.widths.length - 1]).toBeGreaterThan(normal.width + 10);
      expect(Math.max(...morph.widths) - Math.min(...morph.widths)).toBeGreaterThan(8);

      // Settled ready card: compact inline row, bottom-centre, same anchor as #toast.
      await expect(toast).toHaveAttribute('data-phase', 'ready');
      await expect(toast).toHaveCSS('display', 'flex');
      await expect(toast).toHaveCSS('opacity', '1');
      const ready = await page.evaluate(() => {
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
        const css = (selector: string) => {
          const cs = getComputedStyle(document.querySelector(selector)!);
          return {
            color: cs.color,
            backgroundColor: cs.backgroundColor,
            borderRadius: cs.borderRadius,
          };
        };
        return {
          viewport: { width: innerWidth, height: innerHeight },
          toast: box('.padify-toast-inline'),
          toastCss: css('.padify-toast-inline'),
          text: box('.padify-ti-text'),
          title: box('.padify-ti-title'),
          sub: box('.padify-ti-sub'),
          actions: box('.padify-ti-actions'),
          later: box('.padify-ti-ghost'),
          reload: box('.padify-ti-primary'),
          titleCss: css('.padify-ti-title'),
          subCss: css('.padify-ti-sub'),
          ghostCss: css('.padify-ti-ghost'),
          primaryCss: css('.padify-ti-primary'),
        };
      });
      // One compact horizontal row (was a 143×84 stacked block in §20).
      expect(ready.toast.height).toBeLessThan(64);
      expect(ready.toast.width).toBeGreaterThan(ready.toast.height * 3);
      expect(ready.actions.left).toBeGreaterThanOrEqual(ready.text.right + 10);
      expect(Math.abs(ready.actions.centerY - ready.toast.centerY)).toBeLessThan(1.5);
      expect(Math.abs(ready.text.centerY - ready.toast.centerY)).toBeLessThan(1.5);
      expect(ready.sub.top).toBeGreaterThanOrEqual(ready.title.bottom);
      expect(Math.abs(ready.sub.left - ready.title.left)).toBeLessThan(0.6);
      expect(ready.reload.left).toBeGreaterThan(ready.later.right);
      expect(ready.reload.right).toBeLessThanOrEqual(ready.toast.right);
      expect(ready.later.left).toBeGreaterThanOrEqual(ready.toast.left);
      // Horizontally centred on the viewport, bottom-anchored where #toast sits.
      expect(
        Math.abs(ready.toast.left + ready.toast.width / 2 - ready.viewport.width / 2),
      ).toBeLessThan(0.8);
      expect(Math.abs(ready.viewport.height - ready.toast.bottom - 34)).toBeLessThan(1.5);
      expect(ready.toastCss.borderRadius).toBe('20px');

      // Inverted surfaces, matching the owner's rule: a LIGHT app gets the
      // #121212 dark card with light primary; a DARK app gets the white
      // card with ink primary.
      if (theme === 'light') {
        expect(ready.toastCss.backgroundColor).toBe('rgb(18, 18, 18)');
        expect(ready.titleCss.color).toBe('rgb(250, 250, 250)');
        expect(ready.subCss.color).toBe('rgb(139, 139, 147)');
        expect(ready.ghostCss.color).toBe('rgb(161, 161, 170)');
        expect(ready.primaryCss.backgroundColor).toBe('rgb(250, 250, 250)');
        expect(ready.primaryCss.color).toBe('rgb(10, 10, 10)');
      } else {
        expect(ready.toastCss.backgroundColor).toBe('rgb(255, 255, 255)');
        expect(ready.titleCss.color).toBe('rgb(23, 23, 23)');
        expect(ready.subCss.color).toBe('rgb(107, 107, 115)');
        expect(ready.ghostCss.color).toBe('rgb(82, 82, 91)');
        expect(ready.primaryCss.backgroundColor).toBe('rgb(23, 23, 23)');
        expect(ready.primaryCss.color).toBe('rgb(250, 250, 250)');
      }

      // Later still dismisses the pill.
      await page.locator('.padify-ti-ghost').click();
      await expect(toast).not.toHaveClass(/is-visible/);
      await expect(toast).toHaveCSS('visibility', 'hidden');
    });
  }

  test('reduced motion flips straight to the ready card without a geometry animation', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
    await page.goto('/');
    await page.waitForSelector('#note[data-empty]', { timeout: 15_000 });
    const result = await page.evaluate(async () => {
      const modulePath = '/src/ui/update-toast.ts';
      const { openUpdateToast } = (await import(/* @vite-ignore */ modulePath)) as {
        openUpdateToast: () => Promise<boolean>;
      };
      void openUpdateToast();
      const el = document.querySelector<HTMLElement>('.padify-toast-inline')!;
      await new Promise<void>((resolve) => {
        const started = performance.now();
        const wait = (): void => {
          if (el.dataset.phase === 'ready') {
            resolve();
            return;
          }
          if (performance.now() - started > 5000) {
            resolve();
            return;
          }
          requestAnimationFrame(wait);
        };
        wait();
      });
      return {
        phase: el.dataset.phase,
        animations: el.getAnimations().length,
        readyOpacity: getComputedStyle(document.querySelector('.padify-ti-ready')!).opacity,
      };
    });
    expect(result.phase).toBe('ready');
    expect(result.animations).toBe(0);
    expect(result.readyOpacity).toBe('1');
    await page.locator('.padify-ti-ghost').click();
    await expect(page.locator('.padify-toast-inline')).not.toHaveClass(/is-visible/);
  });
});
