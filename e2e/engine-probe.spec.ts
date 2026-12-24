/**
 * Engine capability probe v3 — the markdown continuation, traced through
 * the REAL app module (the dev lane serves /src/ URLs, so the page can
 * import continueListOnEnter/applyEdit exactly as the surface uses
 * them) against real trusted keyboard events. The webkit lane's
 * second-Enter mystery gets its answer here: which step — the keydown
 * gate, continueListOnEnter's verdict, applyEdit's execCommand, or the
 * fallback — loses the "\n- ".
 */
import { test } from '@playwright/test';

test('engine probe v3 — the markdown continuation, traced', async ({ page }) => {
  await page.goto('/');
  const out = await page.evaluate(async () => {
    const log: string[] = [];
    const mod = await import('/src/editor/markdown/source-edit.ts');
    log.push('module loaded: ' + typeof mod.continueListOnEnter);

    // A bare textarea wired EXACTLY like the markdown surface: the
    // keydown Enter gate calls the real continueListOnEnter; single
    // characters ride the real dedupe (the surface's other arm).
    const ta = document.createElement('textarea');
    ta.className = 'markdown-source';
    ta.style.cssText = 'width:400px;height:120px;';
    document.body.appendChild(ta);
    const seq: string[] = [];
    (window as unknown as Record<string, unknown>).__seq = seq;
    (window as unknown as Record<string, unknown>).__ta = ta;
    ta.addEventListener('keydown', (event) => {
      seq.push('kd:' + event.key);
      if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        mod.dedupeTypedMarkerOverContinuation(ta, event.key);
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        seq.push('enter-gate:in');
        const continued = mod.continueListOnEnter(ta);
        seq.push('enter-gate:' + continued);
        if (continued) {
          event.preventDefault();
        }
      }
    });
    ta.addEventListener('beforeinput', (e) =>
      seq.push(
        'bi:' + (e as InputEvent).inputType + ':' + JSON.stringify((e as InputEvent).data ?? null),
      ),
    );
    ta.addEventListener('input', (e) =>
      seq.push(
        'in:' + (e as InputEvent).inputType + ':' + JSON.stringify((e as InputEvent).data ?? null),
      ),
    );
    ta.focus();
    return log;
  });

  // Real keys, same as the spec: "- first item" Enter "second" Enter.
  await page.keyboard.type('- first item');
  await page.keyboard.press('Enter');
  await page.keyboard.type('second');
  const beforeSecondEnter = await page.evaluate(() =>
    JSON.stringify(
      ((window as unknown as Record<string, unknown>).__ta as HTMLTextAreaElement).value,
    ),
  );
  await page.keyboard.press('Enter');
  const after = await page.evaluate(() => {
    const ta = (window as unknown as Record<string, unknown>).__ta as HTMLTextAreaElement;
    const seq = (window as unknown as Record<string, unknown>).__seq as string[];
    const r = {
      seq,
      beforeSecondEnter: JSON.parse(
        (window as unknown as Record<string, unknown>).__before as string,
      ),
      value: JSON.stringify(ta.value),
      selectionStart: ta.selectionStart,
      selectionEnd: ta.selectionEnd,
    };
    return r;
  });
  await page.evaluate(() => {
    ((window as unknown as Record<string, unknown>).__before as string) &&
      (window as unknown as Record<string, unknown>).__before;
  });
  await page.evaluate((v) => {
    (window as unknown as Record<string, unknown>).__before = v;
  }, beforeSecondEnter);
  const seqLog = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__seq as string[],
  );
  const valueNow = await page.evaluate(() =>
    JSON.stringify(
      ((window as unknown as Record<string, unknown>).__ta as HTMLTextAreaElement).value,
    ),
  );

  // eslint-disable-next-line no-console
  console.log(
    'ENGINE_PROBE_V3 ' +
      JSON.stringify(
        {
          moduleLoad: out,
          beforeSecondEnter,
          valueAfterSecondEnter: valueNow,
          events: seqLog,
        },
        null,
        1,
      ),
  );
});
