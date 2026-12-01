#!/usr/bin/env node
/**
 * pair-shots.mjs — the device-pairing flows, on camera.
 *
 * Boots nothing itself: expects the dev server (scripts/devserver.sh, :5173)
 * and the API (scripts/devapi.sh, :3041) to already be up — same rule as the
 * other shot scripts (a script that starts its own server shoots its own
 * boot race, not the app).
 *
 * Captures, in BOTH themes:
 *   1. the signed-in account pane (the "Link another device" entry row),
 *   2. the pairing offer pane (QR tile + grouped code + countdown),
 *   3. the signed-out claim pane (sign-in form's pairing entry),
 *   4. the prefilled claim pane a scanned QR lands on.
 * and drops everything into qa/evidence/ for the before/after record.
 */
import { createRequire } from 'node:module';
const { chromium } = createRequire('/home/z/my-project/padify/package.json')('@playwright/test');
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const repo = '/home/z/my-project/padify';
const outDir = process.argv[2] ?? join(repo, 'qa', 'evidence');
mkdirSync(outDir, { recursive: true });

const BASE = 'http://127.0.0.1:5173/';
const account = (theme) => ({
  email: `pair-shot-${theme}-${Date.now().toString(36)}@example.test`,
  password: 'a long enough password',
});

const browser = await chromium.launch();

async function shoot(page, name) {
  await page.screenshot({ path: join(outDir, `${name}.png`), fullPage: false });
  console.log('shot:', name);
}

/** Signs up through the cloud panel (fresh profile each theme run). */
async function signUp(page, theme) {
  page.on('pageerror', (error) => console.error('PAGEERROR:', String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') {
      console.error('CONSOLE:', message.text().slice(0, 300));
    }
  });
  const creds = account(theme);
  await page.goto(BASE);
  await page.locator('#cloudNavContainer').click();
  await page.locator('#cloudAuthSwitch').click();
  await page.locator('#cloudAuthEmail').fill(creds.email);
  await page.locator('#cloudAuthPassword').fill(creds.password);
  await page.locator('#cloudAuthSubmit').click();
  try {
    await page.locator('#cloudSignedInPane').waitFor({ state: 'visible', timeout: 15000 });
  } catch {
    const errorText = await page.locator('#cloudAuthError').textContent();
    console.error('AUTH ERROR ELEMENT:', errorText);
    throw new Error('signup did not land');
  }
}

for (const theme of ['light', 'dark']) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    colorScheme: theme,
  });
  const page = await context.newPage();
  const tag = `pair1-${theme}`;

  // 1 + 2: signed-in account pane, then the offer pane.
  await signUp(page, theme);
  await shoot(page, `${tag}-account-pane`);
  await page.locator('#cloudLinkDevice').click();
  await page.locator('#cloudPairQr svg').waitFor({ state: 'visible', timeout: 15000 });
  // Let the countdown tick once so the meta line shows its real shape.
  await page.waitForTimeout(1200);
  await shoot(page, `${tag}-offer-pane`);

  // 3: the QR payload's claim view, prefilled — a scan landing on the
  // second device (a fresh context, no session).
  const code = ((await page.locator('#cloudPairCode').textContent()) ?? '')
    .trim()
    .replace(/\s+/g, '');
  const contextB = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    colorScheme: theme,
  });
  const pageB = await contextB.newPage();
  await pageB.goto(`${BASE}#pair=${code}`);
  await pageB.locator('#cloudPairClaimForm').waitFor({ state: 'visible', timeout: 15000 });
  await pageB.waitForTimeout(400);
  await shoot(pageB, `${tag}-claim-prefilled`);

  // 4: the typed path — the sign-in pane's pairing entry.
  await pageB.keyboard.press('Escape');
  await pageB.locator('#cloudNavContainer').click();
  await pageB.locator('#cloudPairEntry').waitFor({ state: 'visible' });
  await pageB.locator('#cloudPairEntry').click();
  await pageB.waitForTimeout(400);
  await shoot(pageB, `${tag}-claim-entry`);

  await contextB.close();
  await context.close();
}

await browser.close();
console.log('done →', outDir);
