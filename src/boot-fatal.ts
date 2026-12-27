/**
 * The fatal-boot surface (C1) — the net the composition root never had.
 *
 * Everything else in this app treats boot failure with exactly this
 * seriousness: the snapshots module wraps its own boot contribution in a
 * guard and documents that an uncaught throw there kills the whole boot
 * into a dead shell, and the storage layer reports an unreadable store
 * through a dedicated degraded-mode surface. The TOP-LEVEL boot was the
 * one path with no such net — main.ts voided bootPadify(), and a single
 * throw anywhere in the composition root yielded a blank page with only
 * a console error. This surface is what a caught boot failure routes to:
 * a self-contained overlay built with createElement and inline styles
 * (the stylesheet pipeline itself cannot be trusted at this point), an
 * honest sentence, the error's own message for the report, and a reload
 * button. The notes are stored locally and untouched — the copy says so,
 * because that is the user's actual first question.
 *
 * The overlay never uses getElementById/querySelector('#…') lookups: the
 * markup contract cross-checks every id referenced from TypeScript
 * against real markup files, and this surface exists precisely when no
 * markup can be trusted. Idempotence rides a module flag.
 */

let shown = false;

/** Test hook — clears the shown flag (module state survives between
 *  cases; the overlay itself is document state the test wipes). */
export function resetFatalBootForTests(): void {
  shown = false;
}

export function showFatalBootError(err: unknown): void {
  console.error('[padify] boot failed:', err);
  if (shown) {
    return;
  }
  shown = true;

  const overlay = document.createElement('div');
  overlay.id = 'padify-boot-fatal';
  overlay.style.cssText =
    'position:fixed;inset:0;z-index:2147483647;background:#1c1c1e;color:#ececec;' +
    'font:15px/1.6 system-ui,-apple-system,sans-serif;display:flex;' +
    'align-items:center;justify-content:center;padding:24px;text-align:center';

  const card = document.createElement('div');
  card.style.cssText = 'max-width:480px';

  const title = document.createElement('p');
  title.style.cssText = 'font-weight:600;font-size:18px;margin:0 0 8px';
  title.textContent = 'Padify could not start';

  const body = document.createElement('p');
  body.style.cssText = 'margin:0 0 16px;opacity:.85';
  body.textContent =
    'Something failed while booting. Reload to try again — your notes are stored locally on this device and are safe.';

  const detail = document.createElement('p');
  detail.style.cssText =
    'margin:0 0 20px;font-size:12px;opacity:.5;font-family:ui-monospace,monospace;word-break:break-word';
  detail.textContent = err instanceof Error ? err.message : String(err);

  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Reload';
  button.style.cssText =
    'padding:8px 24px;border:1px solid #666;border-radius:6px;background:#2d2d30;color:#ececec;cursor:pointer;font-size:14px';
  button.addEventListener('click', () => {
    window.location.reload();
  });

  card.append(title, body, detail, button);
  overlay.append(card);
  document.body.appendChild(overlay);
}
