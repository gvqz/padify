#!/usr/bin/env node
/**
 * dp3-shots.mjs — the corrected de-purple pass evidence (qa/evidence/dp3-*.png).
 * Round 1 (dp2-*) flattened the vendor's palette onto app tokens and lost
 * the depth + state distinctions; the correction keeps ONLY the brand hue
 * off — the vendor's own ladder survives hue-stripped. These shots prove
 * the ladder: the dark stage #121212 vs islands #232323, the active-tool
 * chip distinct from hovers, the mid-ink selection box. Same harness as
 * dp2-shots.mjs. Run: node scripts/dp3-shots.mjs
 */
import { createRequire } from 'node:module';
const { chromium } = createRequire(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'),
)('@playwright/test');
import { mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(repo, 'qa', 'evidence');
mkdirSync(outDir, { recursive: true });
const PORT = 4193;

// Zombie guard: a stale server would shoot the OLD build.
try {
  await fetch(`http://localhost:${PORT}/`);
  console.error(`REFUSED: port ${PORT} already answers — kill the stale server first.`);
  process.exit(2);
} catch {
  /* port free */
}
const server = spawn(
  'python3',
  ['-m', 'http.server', String(PORT), '--directory', join(repo, 'dist')],
  { stdio: 'ignore' },
);
await new Promise((r) => setTimeout(r, 800));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.addInitScript(() => {
  for (const key of ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker']) {
    try {
      delete window[key];
    } catch {
      /* not own */
    }
  }
});

async function openDrawingCanvas() {
  await page.goto(`http://localhost:${PORT}/`);
  await page.locator('#addTabTypeMenu').click();
  await page.locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Drawing' }).click();
  await page.locator('#note .excalidraw').waitFor({ state: 'visible', timeout: 20_000 });
  await page.waitForTimeout(900);
}

async function drawRectangle() {
  const canvas = page.locator('#note .excalidraw canvas.interactive');
  const box = await canvas.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.press('r');
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.6, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(400);
}

async function selectShape() {
  const canvas = page.locator('#note .excalidraw canvas.interactive');
  const box = await canvas.boundingBox();
  // A transparent-fill shape ignores interior clicks — marquee around it.
  await page.keyboard.press('Escape'); // back to the selection tool
  await page.mouse.move(box.x + box.width * 0.22, box.y + box.height * 0.22);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.78, box.y + box.height * 0.68, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(400);
}

async function setTheme(mode) {
  await page.evaluate((m) => {
    document.body.classList.toggle('dark', m === 'dark');
    document.dispatchEvent(new CustomEvent('padify:theme', { detail: { mode: m } }));
  }, mode);
  await page.waitForTimeout(600);
}

async function shot(name) {
  await page.screenshot({ path: join(outDir, name) });
  console.log('captured', name);
}

// 1. Light, empty — the active tool chip (#e6e6e6) distinct from the
//    near-white hover weight (#f8f8f8), the vendor's subtle hover back.
await openDrawingCanvas();
await shot('dp3-light-empty.png');

// 2. Light, drawn + selected — the mid-ink selection box (#666, the
//    renderer reads --color-selection), handles, the chip.
await drawRectangle();
await selectShape();
await shot('dp3-light-selected.png');

// 3. Dark, drawn — THE DEPTH SHOT: stage #121212, toolbar + zoom islands
//    #232323 above it, the app's #000 rail around the takeover. Round 1
//    sank all of it into one black.
await setTheme('dark');
await page.mouse.click(150, 640);
await page.keyboard.press('Escape');
await shot('dp3-dark-drawn.png');

// 4. Dark, selected — the selection box #a1a1a1 on the #121212 stage:
//    visible, not the near-white that screamed in round 1.
await selectShape();
await shot('dp3-dark-selected.png');
await page.mouse.click(150, 640);

// 5. Dark, main menu — the menu island #232323 on the stage, selected
//    rows on the restored #5e5e5e weight.
await page.locator('[data-testid="main-menu-trigger"]').click();
await page.waitForTimeout(500);
await shot('dp3-dark-main-menu.png');
await page.keyboard.press('Escape');
await page.waitForTimeout(300);

// 6. Dark, export dialog — dialog surfaces and wells on the corrected
//    ladder, continuity with the app's face.
await page.keyboard.press('Control+Shift+e');
await page.waitForTimeout(900);
await shot('dp3-dark-export-dialog.png');

await browser.close();
server.kill();
console.log('done');
