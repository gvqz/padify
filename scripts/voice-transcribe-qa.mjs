/**
 * Voice transcription's real-model QA: drives the REAL app (the built
 * dist on :5199) through a full transcription — real worker, real ORT
 * wasm, real ~77 MB whisper-base download (cached by the browser after
 * the first run) — and screenshots the states for qa/evidence/.
 *
 * The mic here is Chromium's fake media device (a generated tone, the
 * voice-notes e2e's instrument), so the TRANSCRIPT TEXT is meaningless —
 * what this run proves is the pipeline: the worker boots under the
 * built app, the model downloads with visible progress, the wasm engine
 * transcribes the take, the panel serves the words, insert lands them
 * in the note, and the reload answers from the sidecar cache.
 *
 * Usage: node scripts/voice-transcribe-qa.mjs /tmp/transcribe-qa
 *   (start `npx vite preview --port 5199` on a fresh dist first)
 */
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'),
)('@playwright/test');
import { mkdirSync } from 'node:fs';

const outDir = process.argv[2] ?? '/tmp/transcribe-qa';
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });

const consoleErrors = [];
page.on('console', (message) => {
  if (message.type() === 'error') {
    consoleErrors.push(message.text());
  }
});
page.on('pageerror', (error) => {
  consoleErrors.push(`pageerror: ${error.message}`);
});

await page.goto('http://localhost:5199/');

// A rich note with a line of context, then a real recording.
await page.locator('#addTabTypeMenu').click();
await page
  .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Rich text note' })
  .click();
await page.locator('#note').click();
await page.keyboard.type('Meeting capture — ');
await page.keyboard.press('Enter');

await page.locator('#richToolbar [data-rich-action="voice"]').click();
await page.waitForTimeout(2_500); // the fake device "speaks" a tone
await page.locator('#voiceRecordStop').click();

const wrapper = page.locator('#note figure.padify-voice');
await wrapper.waitFor({ state: 'visible', timeout: 10_000 });
await page.waitForTimeout(600);

// ---- the chip, idle ----
await page.screenshot({ path: `${outDir}/1-card-chip-idle.png` });

// ---- the click: the model downloads (real bytes, real progress) ----
await page.locator('#note .padify-voice-transcribe').click();
const chip = page.locator('#note .padify-voice-transcribe');
try {
  await page.waitForFunction(
    () => {
      const el = document.querySelector('#note .padify-voice-transcribe');
      return el && el.dataset.phase === 'busy';
    },
    { timeout: 10_000 },
  );
  const busyText = await chip.textContent();
  console.log('busy chip:', busyText);
  await page.screenshot({ path: `${outDir}/2-chip-loading.png` });
} catch {
  console.log('NOTE: the busy phase never showed (model cached from a previous run?)');
}

// ---- the transcription itself — the long pole: up to 8 minutes ----
await page.waitForFunction(
  () => {
    const el = document.querySelector('#note .padify-voice-transcribe');
    return el && el.textContent === 'Transcript';
  },
  { timeout: 480_000 },
);
console.log('transcription finished');
await page.screenshot({ path: `${outDir}/3-chip-done.png` });

// ---- the panel ----
await chip.click();
await page.locator('#note .padify-voice-transcript').waitFor({ state: 'visible' });
const text = await page.locator('#note .padify-voice-transcript-text').textContent();
console.log('transcript text:', JSON.stringify(text));
await page.screenshot({ path: `${outDir}/4-panel-light.png` });

// dark theme, same panel
await page.emulateMedia({ colorScheme: 'dark' });
await page.waitForTimeout(400);
await page.screenshot({ path: `${outDir}/5-panel-dark.png` });
await page.emulateMedia({ colorScheme: 'light' });

// ---- insert into note ----
await page
  .locator('#note .padify-voice-transcript .padify-voice-action', { hasText: 'Insert into note' })
  .click();
await page.waitForTimeout(500);
const noteText = await page.locator('#note').textContent();
console.log('note contains transcript:', noteText?.includes(text ?? ''));
await page.screenshot({ path: `${outDir}/6-inserted.png` });

// ---- the reload: the sidecar answers without a second run ----
await page.reload();
await page.locator('#note figure.padify-voice').waitFor({ state: 'visible', timeout: 10_000 });
await page.waitForFunction(
  () => document.querySelector('#note .padify-voice-transcribe')?.textContent === 'Transcript',
  { timeout: 10_000 },
);
console.log('reload: chip answers Transcript from the cache');
await page.screenshot({ path: `${outDir}/7-reload-cache.png` });

// ---- the worker's CSP verdict in the BUILT app: the page policy must
// not have loosened. The meta CSP is the document's; print it. ----
const metaCsp = await page.evaluate(() =>
  document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
);
console.log(
  'document CSP admits wasm:',
  metaCsp?.includes('wasm-unsafe-eval') ?? 'no meta csp',
  '| script-src keeps unsafe-inline out:',
  !metaCsp?.includes("script-src 'self' 'unsafe-inline'"),
);

console.log('console errors:', consoleErrors.length === 0 ? 'none' : consoleErrors);
await browser.close();
