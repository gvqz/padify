#!/usr/bin/env node
/**
 * dp2-shots.mjs — the de-purple pass evidence (qa/evidence/dp2-*.png).
 * Serves dist/ and captures the drawingpad states the recolor touches:
 * the bare empty stage, the drawn stage, the selected shape (neutral
 * selection box + handles), dark continuity, the main menu island and
 * the export dialog. Run: node scripts/dp2-shots.mjs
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
const PORT = 4189;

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

async function shot(name) {
  await page.screenshot({ path: join(outDir, name) });
  console.log('captured', name);
}

// 1. The bare empty stage (light) — no billboard, no hint line, the
//    selection tool's active container in the app's neutral.
await openDrawingCanvas();
await shot('dp2-after-empty.png');

// 2. Drawn + selected (light) — the neutral selection box and handles
//    (the renderer reads --color-selection), the active tool container.
await drawRectangle();
await shot('dp2-after-selected.png');

// 3. Drawn, deselected (light).
await page.mouse.click(150, 640);
await page.waitForTimeout(400);
await shot('dp2-after-drawn.png');

// 4-5. Dark continuity: the app's dark skin reaches the island (islands
//      on the raised surface, stage on the page color, selection
//      near-white on the black stage). Same selected + deselected pair.
await page.evaluate(() => {
  document.body.classList.add('dark');
  document.dispatchEvent(new CustomEvent('padify:theme', { detail: { mode: 'dark' } }));
});
await page.waitForTimeout(600);
await page.mouse.click(150, 640); // reselect nothing; ensure idle
await page.locator('#note .excalidraw canvas.interactive').click({
  position: { x: 200, y: 200 },
});
await page.keyboard.press('a'); // box-select nothing; keep the shape
await page.waitForTimeout(300);
// reselect the shape: drag over it
{
  const canvas = page.locator('#note .excalidraw canvas.interactive');
  const box = await canvas.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.press('Escape'); // back to selection tool
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.45);
  await page.waitForTimeout(400);
}
await shot('dp2-after-dark-selected.png');
await page.mouse.click(150, 640);
await page.waitForTimeout(400);
await shot('dp2-after-dark-drawn.png');

// 6. The main menu island, dark — island surface on the app token.
await page.locator('[data-testid="main-menu-trigger"]').click();
await page.waitForTimeout(500);
await shot('dp2-after-dark-main-menu.png');
await page.keyboard.press('Escape');
await page.waitForTimeout(300);

// 7. Back to light, the export dialog (app-owned face, continuity).
await page.evaluate(() => {
  document.body.classList.remove('dark');
  document.dispatchEvent(new CustomEvent('padify:theme', { detail: { mode: 'light' } }));
});
await page.waitForTimeout(600);
await page.keyboard.press('Control+Shift+e');
await page.waitForTimeout(900);
await shot('dp2-after-export-dialog.png');

await browser.close();
server.kill();
console.log('done');
