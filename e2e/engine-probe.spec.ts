/**
 * Engine probe v5 — the spec's FULL failing sequence: type, Enter,
 * type, Tab (indent), Shift+Tab (outdent), Enter. v3/v4 proved the bare
 * continuation works on WebKit, so the prime suspect is what
 * indentLines/commitLineEdit leave behind — the value OR the caret —
 * when the third Enter lands.
 */
import { test } from '@playwright/test';

test('engine probe v5 — tab, then the enter that dies', async ({ page }) => {
  await page.goto('/');
  await page.locator('#addTabTypeMenu').click();
  await page
    .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Markdown note' })
    .click();
  await page.waitForSelector('#markdownToolbar');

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
          const e = ev as InputEvent;
          const desc =
            type === 'keydown'
              ? 'kd:' + (ev as KeyboardEvent).key
              : type + ':' + e.inputType + ':' + JSON.stringify(e.data ?? null);
          trace.push(
            desc +
              ' [sel ' +
              ta.selectionStart +
              ',' +
              ta.selectionEnd +
              '] => ' +
              JSON.stringify(ta.value),
          );
        });
      }
    };
    instrument();
    const iv = setInterval(instrument, 250);
    (w as { __stopIv?: unknown }).__stopIv = iv;
  });

  const source = page.locator('#note .markdown-source');
  await source.click();
  await page.keyboard.type('- first item');
  await page.keyboard.press('Enter');
  await page.keyboard.type('second');
  await page.keyboard.press('Tab');
  const afterTab = await page.evaluate(
    () =>
      JSON.stringify(
        ((window as unknown as Record<string, unknown>).__ta as HTMLTextAreaElement).value,
      ) +
      ' @sel ' +
      ((window as unknown as Record<string, unknown>).__ta as HTMLTextAreaElement).selectionStart,
  );
  await page.keyboard.press('Shift+Tab');
  const afterShiftTab = await page.evaluate(
    () =>
      JSON.stringify(
        ((window as unknown as Record<string, unknown>).__ta as HTMLTextAreaElement).value,
      ) +
      ' @sel ' +
      ((window as unknown as Record<string, unknown>).__ta as HTMLTextAreaElement).selectionStart,
  );
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  const afterEnter = await page.evaluate(
    () =>
      JSON.stringify(
        ((window as unknown as Record<string, unknown>).__ta as HTMLTextAreaElement).value,
      ) +
      ' @sel ' +
      ((window as unknown as Record<string, unknown>).__ta as HTMLTextAreaElement).selectionStart,
  );
  const trace = await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    clearInterval(w.__stopIv as ReturnType<typeof setInterval>);
    return w.__trace as string[];
  });

  // eslint-disable-next-line no-console
  console.log(
    'ENGINE_PROBE_V5 ' +
      JSON.stringify({ afterTab, afterShiftTab, afterEnter, trace: trace.slice(-16) }, null, 1),
  );
});
