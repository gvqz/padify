import { expect, test, type Page } from '@playwright/test';

/**
 * The offline story — the network's state is visible, and offline never
 * reads as broken.
 *
 * The chip: the status bar flags a missing network the way it flags a
 * save. The cloud panel: offline, the sign-in form stands down and an
 * honest notice takes its place — the panel stops promising something
 * the network cannot deliver. The hamburger's fold rides along here
 * because the evidence shots share the run (bt21-* land in qa/evidence/).
 */

const pageErrors = new WeakMap<Page, string[]>();

test.beforeEach(({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on('pageerror', (error) => errors.push(String(error)));
});

test.afterEach(async ({ page }) => {
  expect(pageErrors.get(page) ?? [], 'uncaught page errors').toEqual([]);
});

test.describe('offline', () => {
  test('the chip follows the network and the cloud panel stands the form down', async ({
    page,
  }) => {
    await page.goto('/');
    const editor = page.locator('#note');
    await expect(editor).toBeVisible();
    // Let the idle boot settle so the evidence shot shows the resting app.
    await page.waitForTimeout(600);

    // Online: no chip — and the boot note is a blank page (the welcome
    // prose left).
    const chip = page.locator('#offlineChip');
    await expect(chip).toBeHidden();
    await page.screenshot({ path: 'qa/evidence/bt21-boot-blank.png' });

    // The network leaves: the chip arrives.
    await page.context().setOffline(true);
    await expect(chip).toBeVisible();
    await page.screenshot({ path: 'qa/evidence/bt21-offline-chip.png' });

    // The cloud panel says what is true instead of pushing sign-in.
    await page.locator('#cloudNavButton').click();
    await expect(page.locator('#cloudModal')).toBeVisible();
    await expect(page.locator('#cloudOfflineNotice')).toBeVisible();
    await expect(page.locator('#cloudAuthEmail')).toBeDisabled();
    await expect(page.locator('#cloudAuthPassword')).toBeDisabled();
    await expect(page.locator('#cloudAuthSubmit')).toBeDisabled();
    await page.screenshot({ path: 'qa/evidence/bt21-cloud-offline.png' });

    // The network returns: everything hands control back.
    await page.context().setOffline(false);
    await expect(chip).toBeHidden();
    await expect(page.locator('#cloudOfflineNotice')).toBeHidden();
    await expect(page.locator('#cloudAuthEmail')).toBeEnabled();
    await expect(page.locator('#cloudAuthSubmit')).toBeEnabled();
  });

  test('the mobile topbar keeps History one tap away without a hamburger', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page.screenshot({ path: 'qa/evidence/bt22-mobile-rest.png' });

    // The hamburger is retired (the drawer it guarded held one reachable
    // row): no toggle, no collapse target, nothing to fold.
    await expect(page.locator('.navbar-toggle')).toHaveCount(0);
    await expect(page.locator('#navbar')).toHaveCount(0);

    // The tools a phone writer actually uses sit in the row itself —
    // History among them, one tap, no drawer.
    await expect(page.locator('#snapshotsButton')).toBeVisible();
    await expect(page.locator('#tabRailToggle')).toBeVisible();
    await expect(page.locator('#downloadNotes')).toBeVisible();

    // The three low-frequency chips stand down into the brand menu.
    await expect(page.locator('#unicodePickerTrigger')).toBeHidden();
    await expect(page.locator('#fullScreenButton')).toBeHidden();
    await expect(page.locator('#pip')).toBeHidden();

    // The brand menu carries them: two mobile-only rows below Search.
    await page.locator('#brandMenuButton').click();
    const menu = page.locator('#brandMenu');
    await expect(menu).toHaveClass(/show/);
    await expect(menu.locator('#brandMenuUnicode')).toBeVisible();
    await expect(menu.locator('#brandMenuFullScreen')).toBeVisible();
    await page.screenshot({ path: 'qa/evidence/bt22-mobile-menu-open.png' });
    await page.keyboard.press('Escape');

    // The brand zone ends in the same hairline seam the desktop bar
    // draws against the rail — the gap reads as a cell, not a hole.
    const seam = await page
      .locator('.brand-menu-wrap')
      .evaluate((el) => getComputedStyle(el).borderRightWidth);
    expect(seam).toBe('1px');
  });
});
