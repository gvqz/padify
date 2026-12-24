/**
 * Engine probe v4 — the REAL markdown surface, value-traced. The isolated
 * module worked (probe v3), so the lane's second-Enter failure hides in
 * the surface's own listener stack: the app's announce/persist pipeline
 * reacting to WebKit's double input event (insertParagraph + insertText)
 * from one execCommand. This probe replays the spec's exact keys on the
 * REAL surface textarea and records the value at every boundary.
 */
import { test } from '@playwright/test';

test('engine probe v4 — the real markdown surface, traced', async ({ page }) => {
  await page.goto('/');
  await page.locator('#addTabTypeMenu').click();
  await page
    .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Markdown note' })
    .click();
  await page.waitForSelector('#markdownToolbar');

  // Instrument the live surface textarea WITHOUT touching its behavior.
  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const trace: string[] = [];
    w.__trace = trace;
    const instrument = (): void => {
      const ta = document.querySelector('#note .markdown-source') as HTMLTextAreaElement | null;
      if (!ta || w.__ta === ta) return;
      w.__ta = ta;
      for (const type of ['keydown', 'beforeinput', 'input'] as const) {
        ta.addEventListener(type, (ev) => {
          const t = performance.now() | 0;
          const e = ev as InputEvent;
          const desc =
            type === 'keydown'
              ? 'kd:' + (ev as KeyboardEvent).key
              : type + ':' + e.inputType + ':' + JSON.stringify(e.data ?? null);
          trace.push(desc + ' @' + t + ' => ' + JSON.stringify(ta.value));
        });
      }
    };
    instrument();
    // The surface may re-create the textarea on mode flips — re-instrument
    // on every animation frame cheaply.
    const iv = setInterval(instrument, 250);
    (w as { __stopIv?: unknown }).__stopIv = iv;
  });

  const source = page.locator('#note .markdown-source');
  await source.click();
  await page.keyboard.type('- first item');
  await page.keyboard.press('Enter');
  await page.keyboard.type('second');
  const beforeSecond = await page.evaluate(() =>
    JSON.stringify(
      ((window as unknown as Record<string, unknown>).__ta as HTMLTextAreaElement).value,
    ),
  );
  await page.keyboard.press('Enter');
  await page.waitForTimeout(800);
  const afterSecond = await page.evaluate(() =>
    JSON.stringify(
      ((window as unknown as Record<string, unknown>).__ta as HTMLTextAreaElement).value,
    ),
  );
  // The tab strip's derived title — the model's own view of the content.
  const title = await page.evaluate(() => {
    const first = document.querySelector('#tabStripTabs .tab-strip-tab');
    return first ? (first.textContent ?? '') : 'no-tab';
  });
  const trace = await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    clearInterval(w.__stopIv as ReturnType<typeof setInterval>);
    return w.__trace as string[];
  });

  // eslint-disable-next-line no-console
  console.log(
    'ENGINE_PROBE_V4 ' +
      JSON.stringify({ beforeSecond, afterSecond, title, trace: trace.slice(-24) }, null, 1),
  );
});
