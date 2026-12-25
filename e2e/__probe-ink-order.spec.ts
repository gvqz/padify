/**
 * Engine probe v10 — theme-ink spec's failing test, TRACED, running in the
 * file's exact test order (test 1 seeds emulateMedia dark, test 2 flips ink
 * both ways, test 3 is the failing one). The standalone probe v9 of the
 * same steps PASSED — the difference must be what the earlier tests leave
 * behind, so this file replicates the order and logs every step's state.
 */
import { expect, test } from '@playwright/test';

test.describe('probe order', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('t1 — replica: device theme follows a dark OS (emulateMedia dark)', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('body')).toHaveClass(/dark/);
  });

  test('t3 — the failing test, traced', async ({ page }) => {
    const boot = await page.evaluate(() => ({
      bodyClass: document.body.className,
      prefersDark: window.matchMedia('(prefers-color-scheme: dark)').matches,
    }));
    console.log('PROBE-V10-BOOT', JSON.stringify(boot));

    await page.locator('#addTabTypeMenu').click();
    await page
      .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Rich text note' })
      .click();
    await expect(page.locator('#richToolbar')).toBeVisible();
    const editor = page.locator('#note');
    await page.locator('#note').focus();
    await editor.pressSequentially('dark ink note');
    await editor.press('Shift+Home');
    await page.locator('#richToolbar [data-rich-menu="color"]').click();
    await page.locator('[data-rich-color="ink"]').click();

    const picked = await page.evaluate(() => {
      const span = document.querySelector('#note span[style*="color"]') as HTMLElement | null;
      return {
        inline: span?.style.color ?? null,
        computed: span ? getComputedStyle(span).color : null,
        bodyClass: document.body.className,
      };
    });
    console.log('PROBE-V10-PICKED', JSON.stringify(picked));

    await page.keyboard.press('Control+,');
    const modal = page.locator('#preferencesModal');
    await expect(modal).toHaveClass(/in/);
    await modal.locator('label', { hasText: 'Dark' }).first().click();
    await page.waitForTimeout(400);
    await page.keyboard.press('Escape');
    await editor.pressSequentially(' more');
    await page.waitForTimeout(400);

    const flipped = await page.evaluate(() => {
      const span = document.querySelector('#note span[style*="color"]') as HTMLElement | null;
      return {
        inline: span?.style.color ?? null,
        computed: span ? getComputedStyle(span).color : null,
        bodyClass: document.body.className,
      };
    });
    console.log('PROBE-V10-FLIPPED', JSON.stringify(flipped));

    await page.reload();
    await expect(page.locator('body')).toHaveClass(/dark/);
    const reloaded = await page.evaluate(() => {
      const span = document.querySelector('#note span[style*="color"]') as HTMLElement | null;
      return {
        inline: span?.style.color ?? null,
        computed: span ? getComputedStyle(span).color : null,
      };
    });
    console.log('PROBE-V10-RELOADED', JSON.stringify(reloaded));
    // What the real test expects:
    expect(reloaded.computed).toBe('rgb(241, 243, 244)');
  });
});
