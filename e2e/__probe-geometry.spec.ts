/**
 * Engine probe v8 — the origin-chip reveal geometry on WebKit.
 * tasks.spec.ts:360 fails with the row bottom 68px past the editor fold
 * (788 vs 720) on webkit only, both before and after the manual-scroll
 * fix. Measure everything relevant so the fix answers the real shape.
 */
import { expect, test } from '@playwright/test';

// Rides the branch-only probe lane ONLY (engine-probe.yml, which sets
// PROBE_ENGINE/PROBE_SPECS on its run step). Main's lanes — which never
// set those vars — skip the file, the same guard engine-probe.spec.ts
// already carries: a geometry-distillation diagnostic stops riding the
// suites it does not serve.
test.skip(
  !process.env.PROBE_ENGINE && !process.env.PROBE_SPECS,
  'engine probe rides the branch-only probe lane (PROBE_ENGINE unset on main)',
);

test('engine probe v8 — reveal scroll geometry', async ({ page }) => {
  await page.goto('/');
  await page.locator('#addTabTypeMenu').click();
  await page
    .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Task list' })
    .click();
  await page.locator('.tkp-title').fill('Deep list');
  await page.locator('.tkp-title').press('Enter');
  const input = page.locator('.tkp [data-composer-input]');
  await input.fill('The bottom row today');
  await input.press('Enter');
  for (let i = 1; i <= 14; i++) {
    await input.fill(`Filler number ${i} today`);
    await input.press('Enter');
  }
  await page.locator('[data-rail-calendar]:visible').click();
  await page.locator('#tkhSideNav [data-view="today"]').click();
  await expect(page.locator('#tkhTitle')).toHaveText('Today');
  const bottom = page.locator('#tkhSections .tk-task-wrap', { hasText: 'The bottom row' }).first();
  await bottom.locator('.tk-origin').click();
  await page.waitForTimeout(300);

  const geo = await page.evaluate(() => {
    const row = Array.from(document.querySelectorAll('#note .tk-task-wrap')).find((el) =>
      (el.textContent ?? '').includes('The bottom row'),
    ) as HTMLElement | undefined;
    const note = document.querySelector('#note') as HTMLElement | null;
    const container = document.querySelector('#textareaContainer') as HTMLElement | null;
    const rect = (el: Element | null) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        height: Math.round(r.height),
        overflowY: cs.overflowY,
      };
    };
    return {
      engine: navigator.userAgent.includes('Firefox') ? 'firefox' : 'chromium-or-webkit',
      row: row ? rect(row) : null,
      note: note
        ? {
            ...rect(note),
            scrollTop: note.scrollTop,
            scrollHeight: note.scrollHeight,
            clientHeight: note.clientHeight,
          }
        : null,
      container: rect(container),
      innerHeight: window.innerHeight,
      scrollY: window.scrollY,
    };
  });
  console.log('PROBE-V8-RESULT', JSON.stringify(geo));
  expect(geo.row).not.toBeNull();
});
