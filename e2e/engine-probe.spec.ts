/**
 * Engine probe v12 — the theme-ink reload failure, traced to the WRITE.
 *
 * theme-ink.spec.ts:86 fails on WebKit: ink picked in light, flipped to
 * dark, edited, reloaded → the STORED bytes carry the light ink while the
 * live DOM was verifiably dark through the whole edit. v9/v10 proved the
 * live side; v12 instruments the WRITE side: every IDB put (the kv store
 * is where notes live), every note-DOM mutation, every keystroke, and the
 * pagehide flush order — with timestamps, in one timeline.
 */
import { expect, test } from '@playwright/test';

test('engine probe v12 — every write, traced', async ({ page }) => {
  const lines: string[] = [];
  const log = (tag: string, detail: string): void => {
    lines.push(`${tag} :: ${detail}`);
  };
  page.on('console', (m) => {
    const t = m.text();
    if (t.startsWith('P12')) log('console', t.slice(0, 400));
  });
  page.on('pageerror', (e) => log('pageerror', String(e).slice(0, 200)));

  await page.addInitScript(() => {
    const t0 = performance.now();
    const rel = (): string => `+${Math.round(performance.now() - t0)}ms`;
    const out = (msg: string): void => console.log(`P12 ${rel()} ${msg}`);

    // 1. Every IDB put — the kv store is where notes + settings live.
    const origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function patchedPut(value, key) {
      try {
        const v = value as { key?: string; value?: string } | string;
        const k = typeof key !== 'undefined' ? String(key) : (v as { key?: string })?.key ?? '?';
        let head = '';
        if (typeof v === 'object' && v && typeof v.value === 'string') {
          const s = v.value;
          const colorAt = s.match(/color:\s*[^;"']+/);
          head = `len=${s.length} color=${colorAt ? colorAt[0] : 'none'} head=${s.slice(0, 90)}`;
        } else {
          head = String(typeof v === 'string' ? v.slice(0, 60) : 'non-string');
        }
        out(`IDB-PUT ${this.name} key=${k} ${head}`);
      } catch {
        out(`IDB-PUT ${this.name} <inspect-failed>`);
      }
      return origPut.call(this, value, key);
    };

    // 2. The unload path's ordering: pagehide + visibilitychange.
    for (const ev of ['pagehide', 'visibilitychange', 'beforeunload'] as const) {
      window.addEventListener(ev, () => {
        out(
          `EVENT ${ev}${ev === 'visibilitychange' ? ` hidden=${document.hidden}` : ''} body=${document.body.className}`,
        );
      });
    }

    // 3. The note's own mutations — text AND inline colors.
    const armNoteWatcher = (): void => {
      const note = document.getElementById('note');
      if (!note || (note as HTMLElement & { __p12?: boolean }).__p12) return;
      (note as HTMLElement & { __p12?: boolean }).__p12 = true;
      const state = (): string => {
        const first = note.querySelector('[style]');
        return `text="${note.textContent?.slice(0, 40) ?? ''}" firstColor=${first ? (first as HTMLElement).getAttribute('style') : 'none'}`;
      };
      new MutationObserver(() => out(`NOTE-MUTATE ${state()}`)).observe(note, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style'],
      });
      out(`NOTE-WATCHER armed ${state()}`);
    };

    // 4. Keystrokes reaching the editor.
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key.length === 1 || e.key === 'Escape' || e.key === 'Tab') {
          out(`KEY ${e.key} target=${(e.target as HTMLElement).id || (e.target as HTMLElement).tagName} active=${(document.activeElement as HTMLElement | null)?.id || (document.activeElement as HTMLElement | null)?.tagName || 'none'}`);
        }
      },
      true,
    );

    // The padify:theme event — the re-ink moment.
    document.addEventListener('padify:theme', (e) => {
      out(`THEME-EVENT ${JSON.stringify((e as CustomEvent).detail)}`);
    });

    const arm = (): void => armNoteWatcher();
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', arm);
    else arm();
    out('INIT armed');
  });

  // ---- the failing test's exact steps ----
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
  log('step', 'ink picked');
  await page.waitForTimeout(600);

  await page.keyboard.press('Control+,');
  const modal = page.locator('#preferencesModal');
  await expect(modal).toHaveClass(/in/);
  await modal.locator('label', { hasText: 'Dark' }).first().click();
  log('step', 'dark clicked');
  await page.waitForTimeout(400);
  await page.keyboard.press('Escape');
  log('step', 'modal escaped');

  const afterEscape = await page.evaluate(() => ({
    activeId: (document.activeElement as HTMLElement | null)?.id ?? 'none',
    noteText: document.getElementById('note')?.textContent?.slice(0, 40) ?? '',
    noteHasCaret: document.getElementById('note')?.contains(document.activeElement) ?? false,
  }));
  log('afterEscape', JSON.stringify(afterEscape));

  await editor.pressSequentially(' more');
  await page.waitForTimeout(200);
  const afterEdit = await page.evaluate(() => ({
    noteText: document.getElementById('note')?.textContent?.slice(0, 40) ?? '',
    firstColor: document.querySelector('#note [style]')?.getAttribute('style') ?? 'none',
  }));
  log('afterEdit', JSON.stringify(afterEdit));
  await page.waitForTimeout(200);

  await page.reload();
  await page.waitForTimeout(1200);
  const afterReload = await page.evaluate(() => {
    const note = document.getElementById('note');
    const first = note?.querySelector('[style]');
    return {
      bodyClass: document.body.className,
      text: note?.textContent?.slice(0, 40) ?? '',
      firstStyle: first?.getAttribute('style') ?? 'none',
      firstComputed: first ? getComputedStyle(first).color : 'none',
    };
  });
  log('afterReload', JSON.stringify(afterReload));

  console.log('\n===== P12 TIMELINE =====');
  for (const l of lines) console.log(l);
  console.log('===== END =====');

  expect(lines.length).toBeGreaterThan(0);
});
