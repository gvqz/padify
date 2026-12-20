import { describe, expect, it } from 'vitest';
import { openUpdateCard } from './update-card';

// The update card is its own <dialog> (not the shared confirm face), so
// the shared dialog's one-question rule does not reach it — these tests
// pin the card's own contract: the same Promise<boolean> semantics, the
// takeover between two cards, the focus default and the copy defaults.

describe('the update card', () => {
  it('opens its own dialog with the update copy and resolves true on Reload now', async () => {
    const ask = openUpdateCard();

    const dialog = document.querySelector<HTMLDialogElement>('dialog.vz-update');
    expect(dialog).not.toBeNull();
    expect(dialog!.open).toBe(true);
    expect(document.querySelector('.vz-update-eyebrow')!.textContent).toBe('Update ready');
    expect(document.querySelector('.vz-update-title')!.textContent).toBe(
      'Padify is ready to update',
    );
    expect(document.querySelector('.vz-update-note')!.textContent).toContain('Later');

    document.querySelector<HTMLButtonElement>('dialog.vz-update .vz-dialog-confirm')!.click();
    await expect(ask).resolves.toBe(true);
    expect(dialog!.open).toBe(false);
  });

  it('Later resolves false — the waiting worker stays waiting', async () => {
    const ask = openUpdateCard();
    document.querySelector<HTMLButtonElement>('dialog.vz-update .vz-dialog-cancel')!.click();
    await expect(ask).resolves.toBe(false);
  });

  it('Escape answers cancelled, like every dialog in the app', async () => {
    const ask = openUpdateCard();
    document
      .querySelector<HTMLDialogElement>('dialog.vz-update')!
      .dispatchEvent(new Event('cancel'));
    await expect(ask).resolves.toBe(false);
  });

  it('a backdrop click answers cancelled — the one dismiss rule', async () => {
    const ask = openUpdateCard();
    const dialog = document.querySelector<HTMLDialogElement>('dialog.vz-update')!;
    // jsdom gives the dialog a 0×0 box, so (−40,−40) is honestly "outside"
    // — the same contract the shared dialog's test pins.
    dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: -40, clientY: -40 }));
    await expect(ask).resolves.toBe(false);
  });

  it('a second card settles the standing one cancelled — no double answers', async () => {
    const first = openUpdateCard();
    const second = openUpdateCard({ title: 'An even newer build is waiting' });

    await expect(first).resolves.toBe(false);
    expect(document.querySelector('.vz-update-title')!.textContent).toBe(
      'An even newer build is waiting',
    );

    document.querySelector<HTMLButtonElement>('dialog.vz-update .vz-dialog-confirm')!.click();
    await expect(second).resolves.toBe(true);
  });

  it('focus lands on Later — an accidental Enter must never reload', () => {
    const ask = openUpdateCard();
    expect(document.activeElement).toBe(
      document.querySelector<HTMLButtonElement>('dialog.vz-update .vz-dialog-cancel'),
    );
    document.querySelector<HTMLButtonElement>('dialog.vz-update .vz-dialog-cancel')!.click();
    return expect(ask).resolves.toBe(false);
  });
});
