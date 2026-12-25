/**
 * Engine probe v9 — the theme-ink flip on WebKit.
 * theme-ink.spec.ts:86 fails: a note inked in light, flipped to dark, saved
 * and reloaded still shows the LIGHT ink (raw rgb(26,26,26)). Trace every
 * step: the picked color's spelling, the flip-time transform, the saved
 * bytes, and the reload.
 */
import { expect, test } from '@playwright/test';

test('engine probe v9 — ink flip traced', async ({ page }) => {
  await page.goto('/');
  await page.locator('#addTabTypeMenu').click();
  await page
    .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Rich text note' })
    .click();
  const editor = page.locator('#note');
  await editor.pressSequentially('dark ink note');
  await editor.press('Shift+Home');
  await page.locator('#richToolbar [data-rich-menu="color"]').click();
  await page.locator('[data-rich-color="ink"]').click();

  const afterPick = await page.evaluate(() => {
    const note = document.querySelector('#note') as HTMLElement;
    const first = note.querySelector('[style]') as HTMLElement | null;
    return {
      bodyClass: document.body.className,
      inlineColor: first?.style.color ?? null,
      computedColor: first ? getComputedStyle(first).color : null,
    };
  });

  // Flip to dark through preferences.
  await page.keyboard.press('Control+,');
  const modal = page.locator('#preferencesModal');
  await expect(modal).toHaveClass(/in/);
  await modal.locator('label', { hasText: 'Dark' }).first().click();
  await page.waitForTimeout(500);

  const afterFlip = await page.evaluate(() => {
    const note = document.querySelector('#note') as HTMLElement;
    const first = note.querySelector('[style]') as HTMLElement | null;
    return {
      bodyClass: document.body.className,
      inlineColor: first?.style.color ?? null,
      computedColor: first ? getComputedStyle(first).color : null,
    };
  });

  await page.keyboard.press('Escape');
  await editor.pressSequentially(' more');
  await page.waitForTimeout(600);

  const afterEdit = await page.evaluate(() => {
    const note = document.querySelector('#note') as HTMLElement;
    const first = note.querySelector('[style]') as HTMLElement | null;
    return { inlineColor: first?.style.color ?? null };
  });

  await page.reload();
  await page.waitForTimeout(800);
  const afterReload = await page.evaluate(() => {
    const note = document.querySelector('#note') as HTMLElement;
    const first = note.querySelector('[style]') as HTMLElement | null;
    return {
      bodyClass: document.body.className,
      inlineColor: first?.style.color ?? null,
      computedColor: first ? getComputedStyle(first).color : null,
      innerHasColor: note.innerHTML.includes('color'),
      htmlSnippet: (first?.outerHTML ?? '').slice(0, 120),
    };
  });

  console.log(
    'PROBE-V9-RESULT',
    JSON.stringify({
      engine: 'webkit-or-other',
      afterPick,
      afterFlip,
      afterEdit,
      afterReload,
    }),
  );
  expect(true).toBe(true);
});
