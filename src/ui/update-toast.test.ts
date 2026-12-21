import { describe, expect, it } from 'vitest';
import { openUpdateToast } from './update-toast';

// The update toast replaces the update card (VISUAL_REVIEW §18): the same
// Promise<boolean> contract and the same one-question takeover, on a
// non-modal inline toast instead of a dialog. These tests pin the toast's
// own contract: the copy defaults, the two answers, the takeover, the busy
// state, and the polite live region.

describe('the update toast', () => {
  it('opens the inline toast with the update copy and a polite live region', () => {
    const ask = openUpdateToast();

    const region = document.querySelector('.padify-toast-region')!;
    expect(region.getAttribute('role')).toBe('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(document.querySelector('.padify-ti-title')!.textContent).toBe('Update available');
    expect(document.querySelector('.padify-ti-sub')!.textContent).toBe('Fixes & improvements');
    // Non-modal: no focus is stolen from the editor.
    expect(document.activeElement).not.toBe(
      document.querySelector<HTMLButtonElement>('.padify-ti-primary'),
    );
    const toast = document.querySelector('.padify-toast-inline')!;
    expect(toast.classList.contains('is-visible')).toBe(true);
    // `.show` belongs to the Bootstrap base layer's `display: block !important`
    // — reusing it out-cascaded the pill's display:flex (VISUAL_REVIEW §20).
    expect(toast.classList.contains('show')).toBe(false);

    document.querySelector<HTMLButtonElement>('.padify-ti-ghost')!.click();
    return expect(ask).resolves.toBe(false);
  });

  it('Reload resolves true and flips the toast into its busy spinner state', async () => {
    const ask = openUpdateToast();
    const reload = document.querySelector<HTMLButtonElement>('.padify-ti-primary')!;
    const later = document.querySelector<HTMLButtonElement>('.padify-ti-ghost')!;
    reload.click();

    await expect(ask).resolves.toBe(true);
    expect(reload.disabled).toBe(true);
    expect(later.disabled).toBe(true);
    expect(reload.textContent).toBe('Reloading…');
    // Confirm keeps the toast up — the reload lands under it.
    expect(document.querySelector('.padify-toast-inline')!.classList.contains('is-visible')).toBe(
      true,
    );
  });

  it('Later resolves false and dismisses the toast', async () => {
    const ask = openUpdateToast();
    document.querySelector<HTMLButtonElement>('.padify-ti-ghost')!.click();
    await expect(ask).resolves.toBe(false);
    expect(document.querySelector('.padify-toast-inline')!.classList.contains('is-visible')).toBe(
      false,
    );
  });

  it('a second ask answers the standing one cancelled — no double answers', async () => {
    const first = openUpdateToast();
    const second = openUpdateToast({ title: 'An even newer build is waiting' });

    await expect(first).resolves.toBe(false);
    expect(document.querySelector('.padify-ti-title')!.textContent).toBe(
      'An even newer build is waiting',
    );

    document.querySelector<HTMLButtonElement>('.padify-ti-primary')!.click();
    return expect(second).resolves.toBe(true);
  });

  it('a re-ask after a busy Reload starts clean — buttons enabled, label restored', async () => {
    const first = openUpdateToast();
    document.querySelector<HTMLButtonElement>('.padify-ti-primary')!.click();
    await expect(first).resolves.toBe(true);

    const second = openUpdateToast({ title: 'Another one' });
    const reload = document.querySelector<HTMLButtonElement>('.padify-ti-primary')!;
    expect(reload.disabled).toBe(false);
    expect(reload.textContent).toBe('Reload');
    reload.click();
    return expect(second).resolves.toBe(true);
  });
});
