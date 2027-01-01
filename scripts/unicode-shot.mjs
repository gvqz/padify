/* Ad-hoc visual verification for the §33 picker redesign — NOT part of
 * the e2e suite. Boots nothing itself: point it at a running dev/preview
 * server (default http://localhost:5199, same as playwright.config.ts).
 *
 *   node qa/unicode-shot.mjs [baseUrl] [outDir]
 *
 * Captures: light 1440×900, dark 1440×900, mobile 390×844 — grid,
 * search state, detail rail, mobile strip — plus console errors and
 * mobile horizontal-overflow assertions.
 */
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const baseUrl = process.argv[2] ?? 'http://localhost:5199';
const outDir = resolve(process.argv[3] ?? '/tmp/render');
mkdirSync(outDir, { recursive: true });

const errors = [];

async function newPage(browser, viewport, dark) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error')
      errors.push(`[${viewport.width}x${viewport.height}${dark ? ' dark' : ''}] ${msg.text()}`);
  });
  page.on('pageerror', (err) =>
    errors.push(`[${viewport.width}x${viewport.height}] PAGEERROR ${err.message}`),
  );
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  if (dark) await page.evaluate(() => document.body.classList.add('dark'));
  return { context, page };
}

async function openPicker(page) {
  await page.keyboard.press('Control+Shift+o');
  await page.waitForSelector('#unicodePickerModal.in', { timeout: 15000 });
  // the lazy dataset chunk + first render
  await page.waitForSelector('.ucp-card[data-cp]', { timeout: 20000 });
  await page.waitForTimeout(400);
}

const browser = await chromium.launch();

// ---- desktop light -----------------------------------------------------------
{
  const { context, page } = await newPage(browser, { width: 1440, height: 900 }, false);
  await openPicker(page);
  await page.screenshot({ path: `${outDir}/01-light-grid.png` });

  // the detail rail: keyboard-navigate once so the active card + rail agree
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${outDir}/02-light-detail.png` });

  // search with highlight
  const search = page.locator('#unicodeSearch');
  await search.fill('heart');
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${outDir}/03-light-search.png` });

  // a category with the group headers visible — scroll the rail
  await search.fill('');
  await page.waitForTimeout(300);
  await page.locator('.ucp-cat[data-cat="Emoji — Smileys & People"]').click();
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${outDir}/04-light-category.png` });

  // favorites empty state
  await page.locator('.ucp-cat[data-cat="favorites"]').click();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${outDir}/05-light-favorites-empty.png` });
  await context.close();
}

// ---- desktop dark --------------------------------------------------------------
{
  const { context, page } = await newPage(browser, { width: 1440, height: 900 }, true);
  await openPicker(page);
  await page.screenshot({ path: `${outDir}/06-dark-grid.png` });
  await page.locator('#unicodeSearch').fill('arrow');
  await page.waitForTimeout(350);
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${outDir}/07-dark-search.png` });
  await context.close();
}

// ---- mobile 390×844 -------------------------------------------------------------
{
  const { context, page } = await newPage(browser, { width: 390, height: 844 }, false);
  await openPicker(page);
  // the mobile strip needs an active symbol distinct from card 0's default paint
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${outDir}/08-mobile-grid.png` });

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  console.log(`mobile horizontal overflow: ${overflow}px`);
  const stripVisible = await page
    .locator('#unicodeMobileDetail .ucp-detail-glyph')
    .isVisible()
    .catch(() => false);
  console.log(`mobile detail strip visible: ${stripVisible}`);
  await context.close();
}

// ---- dark mobile ------------------------------------------------------------------
{
  const { context, page } = await newPage(browser, { width: 390, height: 844 }, true);
  await openPicker(page);
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${outDir}/09-mobile-dark.png` });
  await context.close();
}

await browser.close();
console.log(`console errors: ${errors.length}`);
for (const e of errors.slice(0, 10)) console.log(`  ${e}`);
