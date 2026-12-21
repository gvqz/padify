import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as UpdateToastModule from './update-toast';

// The update notice is a two-beat flow (VISUAL_REVIEW §21): a standard-style
// 'Fetching update…' notification first, then a morph into the modern
// update card. The browser layout/morph itself is pinned by
// e2e/update-toast.spec.ts; these unit tests own the contract: the fetch
// beat cannot be answered early, the ready beat keeps the same
// Promise<boolean> answers, Later dismisses, takeover settles the previous
// ask once, and the busy Reload state still locks both buttons.

let mod: typeof UpdateToastModule;

function toast(): HTMLElement {
  return document.querySelector<HTMLElement>('.padify-toast-inline')!;
}

function button(selector: string): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>(selector)!;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

/** Advance through the fetching dwell (plus a margin) to the ready beat. */
async function advanceToReady(): Promise<void> {
  await vi.advanceTimersByTimeAsync(mod.UPDATE_FETCHING_MIN_MS + 50);
  await flush();
}

describe('the update notice', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    document.body.innerHTML = '';
    mod = await import('./update-toast');
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('opens on the standard-style Preparing update… beat before morphing to the actions', async () => {
    const ask = mod.openUpdateToast();
    let settled: boolean | 'pending' = 'pending';
    void ask.then((answer) => {
      settled = answer;
    });

    const region = document.querySelector('.padify-toast-region')!;
    expect(region.getAttribute('role')).toBe('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(toast().dataset.phase).toBe('fetching');
    expect(toast().classList.contains('is-visible')).toBe(true);
    // `.show` belongs to the Bootstrap base layer's `display: block !important`
    // — reusing it out-cascaded the pill's display:flex (VISUAL_REVIEW §20).
    expect(toast().classList.contains('show')).toBe(false);
    expect(document.querySelector('.padify-ti-fetching')!.textContent).toBe('Preparing update…');
    expect(document.querySelector('.padify-ti-fetching')!.getAttribute('aria-hidden')).toBeNull();
    expect(document.querySelector('.padify-ti-ready')!.getAttribute('aria-hidden')).toBe('true');
    // The ready copy is mounted early so the morph has it to reveal.
    expect(document.querySelector('.padify-ti-title')!.textContent).toBe('Update available');
    expect(document.querySelector('.padify-ti-sub')!.textContent).toBe('Fixes & improvements');
    // Non-modal: no focus is stolen from the editor.
    expect(document.activeElement).not.toBe(button('.padify-ti-primary'));

    // The hidden actions cannot answer the ask during the fetching beat.
    button('.padify-ti-ghost').click();
    button('.padify-ti-primary').click();
    await flush();
    expect(settled).toBe('pending');
    expect(toast().dataset.phase).toBe('fetching');
    expect(toast().classList.contains('is-visible')).toBe(true);

    // Still fetching just before the minimum dwell ends.
    await vi.advanceTimersByTimeAsync(mod.UPDATE_FETCHING_MIN_MS - 60);
    await flush();
    expect(toast().dataset.phase).toBe('fetching');

    // The beat flips to the actionable card once the dwell has elapsed.
    await vi.advanceTimersByTimeAsync(120);
    await flush();
    expect(toast().dataset.phase).toBe('ready');
    expect(document.querySelector('.padify-ti-fetching')!.getAttribute('aria-hidden')).toBe('true');
    expect(document.querySelector('.padify-ti-ready')!.getAttribute('aria-hidden')).toBeNull();
    expect(settled).toBe('pending');

    button('.padify-ti-ghost').click();
    await expect(ask).resolves.toBe(false);
    expect(toast().classList.contains('is-visible')).toBe(false);
  });

  it('Reload resolves true and flips the ready card into its busy spinner state', async () => {
    const ask = mod.openUpdateToast();
    await advanceToReady();
    const reload = button('.padify-ti-primary');
    const later = button('.padify-ti-ghost');
    reload.click();

    await expect(ask).resolves.toBe(true);
    expect(reload.disabled).toBe(true);
    expect(later.disabled).toBe(true);
    expect(reload.textContent).toBe('Reloading…');
    // Confirm keeps the notice up — the reload lands under it.
    expect(toast().classList.contains('is-visible')).toBe(true);
    expect(toast().classList.contains('is-busy')).toBe(true);
  });

  it('Later resolves false and dismisses the ready card', async () => {
    const ask = mod.openUpdateToast();
    await advanceToReady();
    button('.padify-ti-ghost').click();
    await expect(ask).resolves.toBe(false);
    expect(toast().classList.contains('is-visible')).toBe(false);
    expect(toast().classList.contains('is-busy')).toBe(false);
  });

  it('beginUpdateFetching shows the standard pill while installing; cancel withdraws it', async () => {
    mod.beginUpdateFetching();
    expect(toast().dataset.phase).toBe('fetching');
    expect(toast().classList.contains('is-visible')).toBe(true);
    expect(document.querySelector('.padify-ti-fetching')!.textContent).toBe('Downloading update…');

    // No ready ask exists yet — the pill simply waits through a slow install.
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(toast().dataset.phase).toBe('fetching');

    // A failed install withdraws the notice; no stale pill is left behind.
    mod.cancelUpdateFetching();
    expect(toast().classList.contains('is-visible')).toBe(false);

    // A later retry can show the fetching pill again.
    mod.beginUpdateFetching();
    expect(toast().dataset.phase).toBe('fetching');
    expect(toast().classList.contains('is-visible')).toBe(true);
  });

  it('openUpdateToast reuses the fetching pill already shown for an install', async () => {
    mod.beginUpdateFetching();
    await vi.advanceTimersByTimeAsync(2000);
    const ask = mod.openUpdateToast();
    expect(toast().dataset.phase).toBe('fetching');
    // The real install owns the copy; the ready ask must not overwrite it.
    expect(document.querySelector('.padify-ti-fetching')!.textContent).toBe('Downloading update…');

    // The minimum dwell already elapsed while the worker installed, so the
    // ready beat follows on the next tick rather than restarting the wait.
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(toast().dataset.phase).toBe('ready');

    button('.padify-ti-ghost').click();
    await expect(ask).resolves.toBe(false);
  });

  it('a second ask during fetching answers the first cancelled and keeps one morph', async () => {
    const first = mod.openUpdateToast();
    const second = mod.openUpdateToast({ title: 'An even newer build is waiting' });

    await expect(first).resolves.toBe(false);
    expect(toast().dataset.phase).toBe('fetching');
    expect(document.querySelector('.padify-ti-title')!.textContent).toBe(
      'An even newer build is waiting',
    );

    await advanceToReady();
    expect(toast().dataset.phase).toBe('ready');
    button('.padify-ti-primary').click();
    return expect(second).resolves.toBe(true);
  });

  it('a takeover while the ready card is up updates it in place without a new fetch beat', async () => {
    const first = mod.openUpdateToast();
    await advanceToReady();
    const second = mod.openUpdateToast({ title: 'Another one' });

    await expect(first).resolves.toBe(false);
    expect(toast().dataset.phase).toBe('ready');
    expect(document.querySelector('.padify-ti-title')!.textContent).toBe('Another one');
    expect(button('.padify-ti-primary').disabled).toBe(false);

    button('.padify-ti-primary').click();
    return expect(second).resolves.toBe(true);
  });

  it('a re-ask after a busy Reload starts clean — buttons enabled, label restored', async () => {
    const first = mod.openUpdateToast();
    await advanceToReady();
    button('.padify-ti-primary').click();
    await expect(first).resolves.toBe(true);

    const second = mod.openUpdateToast({ title: 'Another one' });
    const reload = button('.padify-ti-primary');
    expect(reload.disabled).toBe(false);
    expect(reload.textContent).toBe('Reload');
    expect(button('.padify-ti-ghost').disabled).toBe(false);
    reload.click();
    return expect(second).resolves.toBe(true);
  });
});
