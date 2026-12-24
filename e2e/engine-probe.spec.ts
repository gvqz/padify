/**
 * Engine capability probe v2 — branch-only diagnostics. Everything here
 * uses REAL trusted keyboard events (v1's synthetic dispatches couldn't
 * see beforeinput or native editing behavior).
 *
 *  A. Real Enter in a bare textarea: the exact keydown/beforeinput/input
 *     sequence and resulting value (the markdown continuation's engine).
 *  B. Real Enter in a contenteditable PRE at the end of its text: which
 *     beforeinput inputType fires, and what DOM the engine produces.
 *  C. Same, but with the caret on the trailing blank line (the exit path).
 *  D. The floating-window stub's lifecycle: window.open popup, then
 *     close() from the opener — do pagehide/unload fire inside the popup?
 *  E. A main-window click while the popup is open (focus model).
 *  F. Ctrl+click a link → popup event timing: does the URL resolve?
 */
import { test, type Page } from '@playwright/test';

async function recordTypedEnter(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(async () => {
    // A. bare textarea, real typing
    const ta = document.createElement('textarea');
    document.body.appendChild(ta);
    const seq: string[] = [];
    ta.addEventListener('keydown', (e) => seq.push('kd:' + e.key));
    ta.addEventListener('beforeinput', (e) =>
      seq.push('bi:' + (e as InputEvent).inputType + ':' + JSON.stringify((e as InputEvent).data)),
    );
    ta.addEventListener('input', () => seq.push('in'));
    ta.focus();
    await new Promise<void>((done) => {
      document.addEventListener('probe:typed', () => done(), { once: true });
      // signal: the test driver will type via CDP/keyboard after this
      // evaluate resolves — the typing happens outside.
      queueMicrotask(done);
    });
    (window as unknown as Record<string, unknown>).__ta = ta;
    (window as unknown as Record<string, unknown>).__seq = seq;
    return {};
  });
}

test('engine probe v2 — real keys, real popups', async ({ page }) => {
  const out: Record<string, unknown> = {};

  // ---- A. textarea: type two lines with real Enters, record events ----
  await page.goto('data:text/html,<body></body>');
  await page.evaluate(() => {
    const ta = document.createElement('textarea');
    ta.style.cssText = 'width:300px;height:100px;';
    document.body.appendChild(ta);
    const seq: string[] = [];
    (window as unknown as Record<string, unknown>).__seq = seq;
    ta.addEventListener('keydown', (e) => seq.push('kd:' + e.key));
    ta.addEventListener('beforeinput', (e) =>
      seq.push(
        'bi:' + (e as InputEvent).inputType + ':' + JSON.stringify((e as InputEvent).data ?? null),
      ),
    );
    ta.addEventListener('input', (e) =>
      seq.push('in:' + (e as InputEvent).inputType + ':' + JSON.stringify((e as InputEvent).data ?? null)),
    );
    ta.focus();
  });
  await page.keyboard.type('one');
  await page.keyboard.press('Enter');
  await page.keyboard.type('two');
  await page.keyboard.press('Enter');
  out.textareaEvents = await page.evaluate(
    () => (window as unknown as Record<string, unknown>).__seq,
  );
  out.textareaValue = await page.evaluate(() => {
    const ta = document.querySelector('textarea')!;
    const v = ta.value;
    ta.remove();
    return JSON.stringify(v);
  });

  // ---- B/C. contenteditable PRE, two caret positions ----
  async function preEnterProbe(caretAt: 'end-of-text' | 'trailing-blank') {
    return page.evaluate(async (pos) => {
      const host = document.createElement('div');
      host.contentEditable = 'true';
      host.innerHTML = '<pre>const x = 1;</pre>';
      document.body.appendChild(host);
      const pre = host.querySelector('pre')!;
      const seq: string[] = [];
      host.addEventListener('beforeinput', (e) =>
        seq.push('bi:' + (e as InputEvent).inputType + ':' + JSON.stringify((e as InputEvent).data ?? null)),
      );
      const sel = window.getSelection();
      const rng = document.createRange();
      if (pos === 'end-of-text') {
        rng.setStart(pre.firstChild!, 'const x = 1;'.length);
        rng.collapse(true);
      } else {
        // make the trailing blank line first (a native-feeling <br>):
        pre.append(document.createElement('br'));
        rng.setStartAfter(pre.lastChild!);
        rng.collapse(true);
      }
      sel?.removeAllRanges();
      sel?.addRange(rng);
      (window as unknown as Record<string, unknown>).__preSeq = seq;
      (window as unknown as Record<string, unknown>).__preHost = host;
      return pos;
    }, caretAt).then(async () => {
      await page.keyboard.press('Enter');
      return page.evaluate(() => {
        const host = (window as unknown as Record<string, unknown>).__preHost as HTMLElement;
        const seq = (window as unknown as Record<string, unknown>).__preSeq as string[];
        const r = {
          events: seq,
          preCount: host.querySelectorAll('pre').length,
          html: host.innerHTML.slice(0, 200),
        };
        host.remove();
        return r;
      });
    });
  }
  out.preEnterEndOfText = await preEnterProbe('end-of-text');
  out.preEnterTrailingBlank = await preEnterProbe('trailing-blank');

  // ---- D. popup lifecycle: window.open + close from opener ----
  out.popupLifecycle = await page.evaluate(
    () =>
      new Promise<Record<string, unknown>>((resolve) => {
        const win = window.open('', 'probe-popup', 'popup=yes,width=300,height=200');
        if (!win) {
          resolve({ opened: false });
          return;
        }
        const events: string[] = [];
        win.addEventListener('pagehide', () => events.push('pagehide'));
        win.addEventListener('unload', () => events.push('unload'));
        win.addEventListener('beforeunload', () => events.push('beforeunload'));
        setTimeout(() => {
          try {
            win.close();
          } catch (e) {
            events.push('close-threw:' + String(e));
          }
          setTimeout(() => {
            resolve({ opened: true, closedAfter: win.closed, events });
          }, 300);
        }, 200);
      }),
  );

  // ---- E. main window click while popup open ----
  await page.evaluate(() => {
    const btn = document.createElement('button');
    btn.id = 'probeMainButton';
    btn.textContent = 'click me';
    btn.addEventListener('click', () => {
      (window as unknown as Record<string, unknown>).__mainClicked = true;
    });
    document.body.appendChild(btn);
    (window as unknown as Record<string, unknown>).__popup =
      window.open('', 'probe-popup2', 'popup=yes,width=300,height=200');
  });
  await page.locator('#probeMainButton').click();
  out.mainClickWithPopupOpen = await page.evaluate(() => ({
    clicked: !!(window as unknown as Record<string, unknown>).__mainClicked,
  }));

  // ---- F. Ctrl+click a link: popup URL timing ----
  const popupPromise = page.waitForEvent('popup', { timeout: 5_000 }).catch(() => null);
  await page.evaluate(() => {
    const a = document.createElement('a');
    a.href = 'https://example.com/target';
    a.textContent = 'target';
    a.target = '_blank';
    document.body.appendChild(a);
  });
  await page.locator('a', { hasText: 'target' }).click({ modifiers: ['Control'] });
  const popup = await popupPromise;
  if (popup) {
    const immediate = popup.url();
    const settled =
      (await popup
        .waitForLoadState('domcontentloaded', { timeout: 5_000 })
        .then(() => true)
        .catch(() => false)) ?? false;
    out.ctrlClickPopup = { immediateUrl: immediate, settledUrl: popup.url(), settled };
  } else {
    out.ctrlClickPopup = 'no popup event';
  }

  // eslint-disable-next-line no-console
  console.log('ENGINE_PROBE_V2 ' + JSON.stringify(out, null, 1));
});
