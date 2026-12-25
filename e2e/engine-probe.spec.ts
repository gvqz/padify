/**
 * Engine probe v13 — the theme-ink reload failure, pinned to the WRITE.
 *
 * v12 found: the final stored bytes can be "dark ink note" + DARK ink with
 * the typed " more" missing, while the live DOM held " moredark ink note"
 * through pagehide. That means the LAST word belonged to a capture that
 * ran AROUND the theme flip — and every later capture (input debounce,
 * pagehide pre-flush) never landed in storage. v13 pins it three ways:
 *
 *  1. full notes-row logging on every IDB put (content + colorTheme),
 *  2. the live DOM sampled at beforeunload/pagehide (what a capture WOULD
 *     see), plus timer-freeze probes,
 *  3. two timings in one run: the real test's exact race, and a variant
 *     that waits past every debounce before reload — if the long-wait
 *     variant passes, the pagehide capture is the culprit; if both fail
 *     the same way, the flip-capture race owns it.
 */
import { expect, test } from '@playwright/test';

test.describe('engine probe v13', () => {
  test('the exact failing race, fully traced', async ({ page }) => {
    await page.addInitScript(() => {
      const t0 = performance.now();
      const rel = (): string => `+${Math.round(performance.now() - t0)}ms`;
      const out = (msg: string): void => console.log(`P13 ${rel()} ${msg}`);

      const origPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function patchedPut(value, key) {
        try {
          if (this.name === 'notes' && value && typeof value === 'object') {
            const row = value as {
              id?: string;
              content?: string;
              colorTheme?: string;
              updatedAt?: string | number;
            };
            const content = row.content ?? '';
            const colorAt = content.match(/color:\s*[^;"']+/);
            out(
              `NOTES-PUT id=${row.id ?? '?'} colorTheme=${row.colorTheme ?? 'none'} color=${colorAt ? colorAt[0] : 'none'} text=${content.replace(/<[^>]+>/g, '').slice(0, 50)} len=${content.length}`,
            );
          } else if (this.name === 'kv' && value && typeof value === 'object') {
            const v = value as { key?: string; value?: string };
            if (v.key === 'mode' || v.key === 'isUserPreferredTheme') out(`KV-PUT ${v.key}=${v.value}`);
          }
        } catch {
          /* inspect only */
        }
        return origPut.call(this, value, key);
      };

      const domState = (): string => {
        const note = document.getElementById('note');
        const first = note?.querySelector('[style]');
        return `domText="${note?.textContent?.slice(0, 45) ?? ''}" firstStyle=${first?.getAttribute('style') ?? 'none'}`;
      };
      for (const ev of ['beforeunload', 'pagehide', 'visibilitychange'] as const) {
        window.addEventListener(ev, () => {
          out(`EVENT ${ev}${ev === 'visibilitychange' ? ` hidden=${document.hidden}` : ''} ${domState()}`);
        });
      }
      document.addEventListener('padify:theme', () => {
        out(`THEME-EVENT ${JSON.stringify((event as CustomEvent).detail)} ${domState()}`);
        // What does the DOM look like a tick AFTER the theme event —
        // i.e. what a capture racing the transform would read?
        setTimeout(() => out(`THEME+1tick ${domState()}`), 0);
      });
      // Timer-freeze probes: do timers still fire as navigation begins?
      window.__probeArmTimers = (): void => {
        for (const ms of [300, 600, 900, 1200, 1600]) {
          setTimeout(() => out(`TIMER+${ms} ${domState()}`), ms);
        }
      };
      window.__probeDom = domState;
      out('INIT armed');
    });

    const lines: string[] = [];
    page.on('console', (m) => {
      const t = m.text();
      if (t.startsWith('P13')) lines.push(t.slice(4));
    });
    page.on('pageerror', (e) => lines.push('pageerror: ' + String(e).slice(0, 200)));

    // ---- the REAL test's exact steps and waits ----
    await page.goto('/');
    await page.locator('#addTabTypeMenu').click();
    await page
      .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Rich text note' })
      .click();
    const editor = page.locator('#note');
    await editor.pressSequentially('dark ink note');
    await editor.press('Shift+Home');
    await page.locator('#richToolbar [data-rich-menu="color"]').click();
    await page.locator('[data-rich-color="ink"]').click();
    await page.waitForTimeout(600);

    await page.keyboard.press('Control+,');
    const modal = page.locator('#preferencesModal');
    await expect(modal).toHaveClass(/in/);
    await modal.locator('label', { hasText: 'Dark' }).first().click();
    await page.waitForTimeout(400);
    await page.keyboard.press('Escape');
    await editor.pressSequentially(' more');
    await page.evaluate(() => (window as unknown as { __probeArmTimers: () => void }).__probeArmTimers());
    await page.waitForTimeout(400);
    await page.reload();
    await page.waitForTimeout(1200);
    const afterReload = await page.evaluate(() => {
      const note = document.getElementById('note');
      const first = note?.querySelector('[style]');
      return {
        bodyClass: document.body.className,
        text: note?.textContent?.slice(0, 45) ?? '',
        firstStyle: first?.getAttribute('style') ?? 'none',
        computed: first ? getComputedStyle(first).color : 'none',
      };
    });

    console.log('\n===== P13 RUN A (exact race) =====');
    console.log(`RELOAD ${JSON.stringify(afterReload)}`);
    for (const l of lines) console.log(l);
    console.log('===== END A =====');
    expect(lines.length).toBeGreaterThan(0);
  });

  test('the same steps, but every debounce drained before reload', async ({ page }) => {
    await page.addInitScript(() => {
      const t0 = performance.now();
      const rel = (): string => `+${Math.round(performance.now() - t0)}ms`;
      const out = (msg: string): void => console.log(`P13B ${rel()} ${msg}`);
      const origPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function patchedPut(value, key) {
        try {
          if (this.name === 'notes' && value && typeof value === 'object') {
            const row = value as { content?: string; colorTheme?: string };
            const content = row.content ?? '';
            const colorAt = content.match(/color:\s*[^;"']+/);
            out(`NOTES-PUT colorTheme=${row.colorTheme ?? 'none'} color=${colorAt ? colorAt[0] : 'none'} text=${content.replace(/<[^>]+>/g, '').slice(0, 50)}`);
          }
        } catch {
          /* inspect only */
        }
        return origPut.call(this, value, key);
      };
    });
    const lines: string[] = [];
    page.on('console', (m) => {
      const t = m.text();
      if (t.startsWith('P13B')) lines.push(t.slice(5));
    });

    await page.goto('/');
    await page.locator('#addTabTypeMenu').click();
    await page
      .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Rich text note' })
      .click();
    const editor = page.locator('#note');
    await editor.pressSequentially('dark ink note');
    await editor.press('Shift+Home');
    await page.locator('#richToolbar [data-rich-menu="color"]').click();
    await page.locator('[data-rich-color="ink"]').click();
    await page.waitForTimeout(600);

    await page.keyboard.press('Control+,');
    const modal = page.locator('#preferencesModal');
    await expect(modal).toHaveClass(/in/);
    await modal.locator('label', { hasText: 'Dark' }).first().click();
    await page.waitForTimeout(400);
    await page.keyboard.press('Escape');
    await editor.pressSequentially(' more');
    // DRAIN: past the 500ms input debounce, the 400ms persist debounce,
    // and the storage layer's write-behind — then reload.
    await page.waitForTimeout(2000);
    await page.reload();
    await page.waitForTimeout(1200);
    const afterReload = await page.evaluate(() => {
      const note = document.getElementById('note');
      const first = note?.querySelector('[style]');
      return {
        bodyClass: document.body.className,
        text: note?.textContent?.slice(0, 45) ?? '',
        firstStyle: first?.getAttribute('style') ?? 'none',
        computed: first ? getComputedStyle(first).color : 'none',
      };
    });

    console.log('\n===== P13 RUN B (drained before reload) =====');
    console.log(`RELOAD ${JSON.stringify(afterReload)}`);
    for (const l of lines) console.log(l);
    console.log('===== END B =====');
    expect(lines.length).toBeGreaterThan(0);
  });
});
