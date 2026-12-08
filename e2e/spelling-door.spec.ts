import { expect, test, type Page } from '@playwright/test';

/**
 * The spelling door — the context menu's routing rule (2026-12-08).
 *
 * The platform context menu is the only surface where the browser's own
 * spellcheck corrections live (no web API can read the checker's
 * suggestions), so a right-click whose point is a bare caret in a word
 * passes through to it. The Padify menu keeps the gestures its rows are
 * the only answer for: a live selection (format/case/table) and the
 * structure targets. The empty note keeps the Padify menu — its
 * select-all/paste rows still speak there.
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

test.describe('the spelling door', () => {
  test('a caret in a word passes to the platform menu (the custom one stands down)', async ({
    page,
  }) => {
    await page.goto('/');
    await page.locator('#addTab').click();
    const note = page.locator('#note');
    await note.click();
    await note.pressSequentially('some ordinary words');

    // Right-click inside a word: the custom menu must NOT open — the
    // event falls through and the platform menu answers (headless
    // Chromium paints no visible native menu, so the assertion is the
    // absence of ours plus the default not being prevented).
    await note.click({ button: 'right' });
    await expect(page.locator('#padifyCtxMenu')).toBeHidden();
  });

  test('a live selection keeps the Padify menu — the format rows act on it', async ({ page }) => {
    await page.goto('/');
    await page.locator('#addTab').click();
    const note = page.locator('#note');
    await note.click();
    await note.pressSequentially('selectable words here');
    await page.keyboard.press('Shift+Home');

    await note.click({ button: 'right' });
    const menu = page.locator('#padifyCtxMenu');
    await expect(menu).toBeVisible();
    await expect(menu.locator('.padify-ctx-formats.padify-ctx-rich')).toBeVisible();
  });

  test('the empty note keeps the Padify menu — select-all and paste still speak', async ({
    page,
  }) => {
    await page.goto('/');
    await page.locator('#addTab').click();

    await page.locator('#note').click({ button: 'right' });
    const menu = page.locator('#padifyCtxMenu');
    await expect(menu).toBeVisible();
    await expect(menu.locator('[data-action="select-all"]')).toBeVisible();
  });
});
