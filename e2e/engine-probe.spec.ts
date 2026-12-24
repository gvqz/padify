/**
 * Engine probe v6 — the floating window's open/close cycle on WebKit,
 * distilled from floating-window.spec.ts's first test (the one that
 * timed out), with page console + pageerror capture the real spec
 * doesn't print. Every step's DOM state lands in the log.
 */
import { expect, test, type Page } from '@playwright/test';

async function stubDocumentPip(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let enterListener: (() => void) | null = null;
    let openWindow: Window | null = null;
    Object.defineProperty(window, 'documentPictureInPicture', {
      configurable: true,
      value: {
        get window(): Window | null {
          return openWindow && !openWindow.closed ? openWindow : null;
        },
        addEventListener: (_type: string, fn: () => void) => {
          enterListener = fn;
        },
        requestWindow: async (opts: { width?: number; height?: number }) => {
          const win = window.open(
            '',
            'padify-pip-stub',
            `popup=yes,width=${opts?.width ?? 350},height=${opts?.height ?? 500}`,
          );
          if (!win) throw new Error('popup blocked');
          openWindow = win;
          if (enterListener) setTimeout(() => enterListener(), 0);
          return win;
        },
      },
    });
  });
}

test('engine probe v6 — floating window cycle, traced', async ({ page }) => {
  const consoleLines: string[] = [];
  const errorLines: string[] = [];
  page.on('console', (m) => consoleLines.push(m.type() + ': ' + m.text().slice(0, 200)));
  page.on('pageerror', (e) => errorLines.push('pageerror: ' + String(e).slice(0, 300)));
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) consoleLines.push('nav: ' + f.url().slice(0, 80));
  });

  await stubDocumentPip(page);
  await page.goto('/');
  await expect(page.locator('#tabStripTabs .tab-strip-tab').first()).toContainText('Untitled');
  await page.locator('#note').click();
  await page.keyboard.type('Floating window probe');
  await expect(page.locator('#tabStripTabs .tab-strip-tab').first()).toContainText(
    'Floating window probe',
  );
  await expect(page.locator('#pipContainer')).toBeVisible();

  const state = () =>
    page.evaluate(() => ({
      dock: document.querySelectorAll('.pip-dock').length,
      noteInMain: !!document.getElementById('note')?.isConnected,
      noteVisible: !!document.getElementById('note')?.offsetParent,
      pipWindowAlive: !!(
        window as unknown as { documentPictureInPicture?: { window: Window | null } }
      ).documentPictureInPicture?.window,
    }));

  const popupPromise = page.context().waitForEvent('page', { timeout: 10_000 });
  await page.locator('#pip').click();
  const popup = await popupPromise;
  await popup.waitForLoadState('domcontentloaded');
  await popup.setViewportSize({ width: 350, height: 500 });
  await popup.waitForTimeout(400);

  const popupState = await popup
    .evaluate(() => ({
      hasNote: !!document.getElementById('note'),
      pipHost: document.body.classList.contains('pip-host'),
      sheets: document.styleSheets.length,
    }))
    .catch((e: unknown) => ({ evalThrew: String(e).slice(0, 200) }));
  const afterOpen = await state();

  // The toggle-close — where the spec died.
  await page.locator('#pip').click({ timeout: 5_000 });
  await page.waitForTimeout(500);
  const afterToggle = await state();
  let popupStillOpen = !popup.isClosed();

  // eslint-disable-next-line no-console
  console.log(
    'ENGINE_PROBE_V6 ' +
      JSON.stringify(
        {
          popupState,
          afterOpen,
          afterToggle,
          popupStillOpen,
          console: consoleLines.slice(-12),
          errors: errorLines,
        },
        null,
        1,
      ),
  );
});
