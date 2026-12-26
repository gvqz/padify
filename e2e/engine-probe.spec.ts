/**
 * Engine probe v6 — the floating window's open/close cycle on WebKit,
 * distilled from floating-window.spec.ts's first test (the one that
 * timed out), with page console + pageerror capture the real spec
 * doesn't print. Every step's DOM state lands in the log.
 */
import { expect, test, type Page } from '@playwright/test';

// Rides the branch-only probe lane ONLY (engine-probe.yml, which sets
// PROBE_ENGINE/PROBE_SPECS on its run step). Main's lanes — which never
// set those vars — skip the file, so the diagnostic spec stops riding
// the suites it does not serve (the audit's hygiene finding: docs
// claimed it stays off main while the discovery glob kept picking it
// up). On the probe branch the vars exist and the file runs unchanged.
test.skip(
  !process.env.PROBE_ENGINE && !process.env.PROBE_SPECS,
  'engine probe rides the branch-only probe lane (PROBE_ENGINE unset on main)',
);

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
  const popupStillOpen = !popup.isClosed();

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

// ---------------------------------------------------------------------------
// Probe v7 — does stop-color="var(--x)" resolve as a presentation
// attribute on WebKit? (Chromium + Firefox both resolve it locally; the
// music glint and PR #198's topbar glints rely on the pattern, and the
// long-standing WebKit bug 157605 says presentation attributes do not
// support var(). This answers it against the real engine.)
// ---------------------------------------------------------------------------
test('engine probe v7 — var() in SVG presentation attributes', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(() => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.innerHTML = `
      <defs>
        <linearGradient id="probeGrad7">
          <stop offset="0%" stop-color="var(--glint-peak)" />
          <stop offset="100%" style="stop-color: var(--glint-peak)" />
        </linearGradient>
      </defs>
      <rect width="10" height="10" fill="url(#probeGrad7)" />
    `;
    svg.setAttribute('style', 'position:fixed;left:-999px;top:-999px');
    document.body.appendChild(svg);
    const stops = document.querySelectorAll('#probeGrad7 stop');
    const cs1 = getComputedStyle(stops[0] as SVGStopElement);
    const cs2 = getComputedStyle(stops[1] as SVGStopElement);
    const peak = getComputedStyle(document.documentElement).getPropertyValue('--glint-peak').trim();
    return {
      attrComputed: cs1.stopColor,
      styleComputed: cs2.stopColor,
      peakVariable: peak,
      attrResolves: cs1.stopColor !== 'rgb(0, 0, 0)' && cs1.stopColor !== 'none',
      styleResolves: cs2.stopColor !== 'rgb(0, 0, 0)' && cs2.stopColor !== 'none',
    };
  });
  console.log('PROBE-V7-RESULT', JSON.stringify(result));
  // Deliberately soft: the probe reports; workflow_dispatch reads the log.
  expect(result.peakVariable).not.toBe('');
});
