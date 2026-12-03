/**
 * The tier upgrade's QA shots: the chooser panel (both engines, honest
 * sizes), the accurate tier selected, the transcript panel with its
 * engine tag, and the inserted multi-paragraph transcript — light and
 * dark. Drives the REAL app on :5199 with Chromium's fake media device;
 * the engine is the documented stub seam
 * (`window.__padifyVoiceTranscribeStub`) — the 250 MB accurate download
 * has no place in a screenshot run.
 *
 * Usage: node scripts/transcribe-tiers-shots.mjs /tmp/transcribe-tiers
 *   (start `npx vite --port 5199` first)
 */
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'),
)('@playwright/test');
import { mkdirSync } from 'node:fs';

const outDir = process.argv[2] ?? '/tmp/transcribe-tiers';
mkdirSync(outDir, { recursive: true });

const STUB_TEXT =
  'Good morning everyone. Quick sync on the storage rework: the IndexedDB migration ' +
  'is done, the compatibility mirror stays for one more release, and the GC grace ' +
  'window drops to five days on Thursday.\n\nAction items: Priya reviews the flush ' +
  'path, Marcus owns the docs, and I will file the quota numbers by Friday.';

const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
await page.addInitScript((text) => {
  window.__padifyVoiceTranscribeStub = {
    text,
    delayMs: 250,
  };
}, STUB_TEXT);
await page.goto('http://localhost:5199/');

// A rich note with context text and one real recording (fake mic tone).
await page.locator('#addTabTypeMenu').click();
await page
  .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Rich text note' })
  .click();
await page.locator('#note').click();
await page.keyboard.type('Interview notes — ');
await page.keyboard.press('Enter');
await page.keyboard.type('Recorded below: the candidate walks through the migration project.');
await page.keyboard.press('Enter');

await page.locator('#richToolbar [data-rich-action="voice"]').click();
await page.waitForTimeout(1500);
await page.locator('#voiceRecordStop').click();
await page.waitForSelector('#note figure.padify-voice', { timeout: 10_000 });
await page.waitForTimeout(600);

const chip = page.locator('#note .padify-voice-transcribe');

// ---- shot 1: the card with its Transcribe chip (light) ----
await page.screenshot({ path: `${outDir}/1-card-chip-light.png` });

// ---- shot 2: the tier chooser (both engines, honest sizes) ----
await chip.click();
await page.waitForSelector('#note .padify-voice-model-picker', { timeout: 5_000 });
await page.waitForTimeout(200);
await page.screenshot({ path: `${outDir}/2-chooser-light.png` });

// ---- shot 3: the accurate tier selected — the start button renames itself ----
await page.locator('#note .padify-voice-model-option').nth(1).click();
await page.waitForTimeout(150);
await page.screenshot({ path: `${outDir}/3-chooser-accurate-light.png` });

// ---- shot 4: the working chip ----
await page.locator('#note .padify-voice-action', { hasText: 'Transcribe · ~250 MB' }).click();
await page.waitForTimeout(150);
await page.screenshot({ path: `${outDir}/4-chip-working-light.png` });

// ---- shot 5: the transcript panel with the engine tag (light) ----
await page.waitForFunction(
  () => document.querySelector('#note .padify-voice-transcribe')?.textContent === 'Transcript',
  { timeout: 15_000 },
);
await page.locator('#note .padify-voice-transcribe').click();
await page.waitForSelector('#note .padify-voice-transcript-text', { timeout: 5_000 });
await page.waitForTimeout(200);
await page.screenshot({ path: `${outDir}/5-panel-light.png` });

// ---- shot 6: dark ----
await page.evaluate(() => document.body.classList.add('dark'));
await page.waitForTimeout(300);
await page.screenshot({ path: `${outDir}/6-panel-dark.png` });

// ---- shot 7: the inserted multi-paragraph transcript (the soft breaks land) ----
await page.locator('#note .padify-voice-action', { hasText: 'Insert into note' }).click();
await page.waitForTimeout(500);
await page.screenshot({ path: `${outDir}/7-inserted-dark.png` });

await page.evaluate(() => document.body.classList.remove('dark'));
await page.waitForTimeout(300);
await page.screenshot({ path: `${outDir}/8-inserted-light.png` });

await browser.close();
console.log(`shots in ${outDir}`);
