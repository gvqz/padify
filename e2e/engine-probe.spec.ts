/**
 * Engine capability probe v3 — the markdown continuation, traced through
 * the REAL app module (the dev lane serves /src/ URLs, so the page can
 * import continueListOnEnter/dedupe exactly as the surface uses them)
 * against real trusted keyboard events. The webkit lane's second-Enter
 * mystery gets its answer here: which step — the keydown gate,
 * continueListOnEnter's verdict, applyEdit's execCommand, or the
 * fallback — loses the "\n- ".
 */
import { test } from '@playwright/test';

test('engine probe v3 — the markdown continuation, traced', async ({ page }) => {
  await page.goto('/');

  // Wire a bare textarea EXACTLY like the markdown surface wires it.
  await page.evaluate(async () => {
    const mod = await import('/src/editor/markdown/source-edit.ts');
    const w = window as unknown as Record<string, unknown>;
    w.__mod = mod;
    const ta = document.createElement('textarea');
    ta.className = 'markdown-source';
    ta.style.cssText = 'width:400px;height:120px;';
    document.body.appendChild(ta);
    const seq: string[] = [];
    w.__seq = seq;
    w.__ta = ta;
    ta.addEventListener('keydown', (event) => {
      seq.push('kd:' + event.key);
      if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        (
          mod as {
            dedupeTypedMarkerOverContinuation: (ta: HTMLTextAreaElement, k: string) => boolean;
          }
        ).dedupeTypedMarkerOverContinuation(ta, event.key);
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        seq.push('enter-gate:in');
        const continued = (
          mod as { continueListOnEnter: (ta: HTMLTextAreaElement) => boolean }
        ).continueListOnEnter(ta);
        seq.push('enter-gate:' + continued);
        if (continued) {
          event.preventDefault();
        }
      }
    });
    ta.addEventListener('beforeinput', (e) => {
      const ie = e as InputEvent;
      seq.push('bi:' + ie.inputType + ':' + JSON.stringify(ie.data ?? null));
    });
    ta.addEventListener('input', (e) => {
      const ie = e as InputEvent;
      seq.push('in:' + ie.inputType + ':' + JSON.stringify(ie.data ?? null));
    });
    ta.focus();
  });

  const read = () =>
    page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      const ta = w.__ta as HTMLTextAreaElement;
      return {
        value: JSON.stringify(ta.value),
        selectionStart: ta.selectionStart,
        selectionEnd: ta.selectionEnd,
      };
    });

  // Real keys, the spec's exact sequence.
  await page.keyboard.type('- first item');
  await page.keyboard.press('Enter');
  await page.keyboard.type('second');
  const beforeSecondEnter = await read();
  await page.keyboard.press('Enter');
  const afterSecondEnter = await read();
  // And once more — does Enter #3 behave like #1 or like #2?
  await page.keyboard.type('third');
  await page.keyboard.press('Enter');
  const afterThirdEnter = await read();

  const events = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__seq as string[],
  );

  // eslint-disable-next-line no-console
  console.log(
    'ENGINE_PROBE_V3 ' +
      JSON.stringify({ beforeSecondEnter, afterSecondEnter, afterThirdEnter, events }, null, 1),
  );
});
