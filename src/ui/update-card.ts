/**
 * The update card — the app-update prompt's own face.
 *
 * WHY A DEDICATED CARD. The update ask rode the shared confirm dialog
 * (dialog.ts): a 400px title/body/[Later][Reload now] box identical to
 * every destructive ask in the app. An update is the OPPOSITE mood —
 * good news, nothing at risk — and it deserves a face that says so: a
 * tile with the app's refresh mark and a slow ready-ring, an eyebrow
 * that names the state, a body that answers the reload fear (the notes
 * stay), and a footnote that sets the "Later" expectation honestly.
 *
 * MECHANICS, UNCHANGED. Same contract as confirmDialog — Promise<boolean>,
 * confirm = reload, cancel/Escape/backdrop = later — on its own native
 * <dialog> so the shared face's one-question discipline is untouched (a
 * confirm standing underneath the card keeps standing; each dialog
 * answers itself, and "Reload now" reloads the page out of both).
 * jsdom gets the same open-attribute stand-in the shared face uses.
 */
import './dialog.css';
import './update-card.css';
import { attachBackdropDismiss } from './backdrop-dismiss';

export interface UpdateCardOptions {
  title?: string;
  text?: string;
  eyebrow?: string;
  confirm?: string;
  cancel?: string;
  note?: string;
}

interface UpdateFace {
  dialog: HTMLDialogElement;
  title: HTMLElement;
  text: HTMLElement;
  eyebrow: HTMLElement;
  note: HTMLElement;
  confirm: HTMLButtonElement;
  cancel: HTMLButtonElement;
  form: HTMLFormElement;
}

let face: UpdateFace | null = null;

/** The settle of the card currently on stage — the shared dialog's
 *  one-question rule, scoped to this face (a second open answers the
 *  first cancelled, so its listeners can never answer twice). */
let activeSettle: ((answer: 'confirm' | 'cancel') => void) | null = null;

function updateFace(): UpdateFace {
  if (face) {
    return face;
  }

  const dialog = document.createElement('dialog');
  dialog.className = 'vz-dialog vz-update';

  const form = document.createElement('form');
  form.method = 'dialog';
  dialog.append(form);

  const row = document.createElement('div');
  row.className = 'vz-update-row';
  form.append(row);

  // The tile — the app's refresh mark under a slow ready-ring. The ring
  // is the only moving part (CSS, .vz-update-ring); reduced motion
  // stills it without losing the state it paints.
  const tile = document.createElement('span');
  tile.className = 'vz-update-tile';
  tile.setAttribute('aria-hidden', 'true');

  const NS = 'http://www.w3.org/2000/svg';
  const ring = document.createElementNS(NS, 'svg');
  ring.setAttribute('class', 'vz-update-ring');
  ring.setAttribute('viewBox', '0 0 48 48');
  const ringCircle = document.createElementNS(NS, 'circle');
  ringCircle.setAttribute('cx', '24');
  ringCircle.setAttribute('cy', '24');
  ringCircle.setAttribute('r', '21');
  ringCircle.setAttribute('pathLength', '100');
  ringCircle.setAttribute('fill', 'none');
  ringCircle.setAttribute('stroke', 'currentColor');
  ringCircle.setAttribute('stroke-width', '3');
  ringCircle.setAttribute('stroke-linecap', 'round');
  ringCircle.setAttribute('stroke-dasharray', '72 28');
  ring.append(ringCircle);

  const glyph = document.createElementNS(NS, 'svg');
  glyph.setAttribute('class', 'vz-update-glyph');
  glyph.setAttribute('viewBox', '0 0 24 24');
  glyph.setAttribute('fill', 'none');
  glyph.setAttribute('stroke', 'currentColor');
  glyph.setAttribute('stroke-width', '1.8');
  glyph.setAttribute('stroke-linecap', 'round');
  glyph.setAttribute('stroke-linejoin', 'round');
  const glyphArc = document.createElementNS(NS, 'path');
  glyphArc.setAttribute('d', 'M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8');
  const glyphTick = document.createElementNS(NS, 'path');
  glyphTick.setAttribute('d', 'M21 3v5h-5');
  glyph.append(glyphArc, glyphTick);

  tile.append(ring, glyph);
  row.append(tile);

  const copy = document.createElement('div');
  copy.className = 'vz-update-copy';
  row.append(copy);

  const eyebrow = document.createElement('span');
  eyebrow.className = 'vz-update-eyebrow';
  copy.append(eyebrow);

  const title = document.createElement('h2');
  title.className = 'vz-update-title';
  title.id = 'vzUpdateTitle';
  copy.append(title);

  const text = document.createElement('p');
  text.className = 'vz-update-text';
  copy.append(text);

  const actions = document.createElement('div');
  actions.className = 'vz-dialog-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'vz-dialog-cancel';
  const confirm = document.createElement('button');
  confirm.type = 'submit';
  confirm.className = 'vz-dialog-confirm vz-update-confirm';

  const confirmGlyph = document.createElementNS(NS, 'svg');
  confirmGlyph.setAttribute('viewBox', '0 0 24 24');
  confirmGlyph.setAttribute('fill', 'none');
  confirmGlyph.setAttribute('stroke', 'currentColor');
  confirmGlyph.setAttribute('stroke-width', '2');
  confirmGlyph.setAttribute('stroke-linecap', 'round');
  confirmGlyph.setAttribute('stroke-linejoin', 'round');
  confirmGlyph.setAttribute('aria-hidden', 'true');
  const confirmArc = document.createElementNS(NS, 'path');
  confirmArc.setAttribute('d', 'M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8');
  const confirmTick = document.createElementNS(NS, 'path');
  confirmTick.setAttribute('d', 'M21 3v5h-5');
  confirmGlyph.append(confirmArc, confirmTick);
  const confirmLabel = document.createElement('span');
  confirm.append(confirmGlyph, confirmLabel);

  actions.append(cancel, confirm);
  form.append(actions);

  const note = document.createElement('p');
  note.className = 'vz-update-note';
  form.append(note);

  document.body.append(dialog);
  // The backdrop click answers cancelled — Escape's twin, the app's one
  // dismiss rule (dialog.test.ts pins the shape on the shared face).
  attachBackdropDismiss(dialog, () => activeSettle?.('cancel'));

  face = { dialog, title, text, eyebrow, note, confirm, cancel, form };
  return face;
}

/**
 * Opens the update card; resolves on the answer — true only from the
 * confirm button, false from Later, Escape and the backdrop.
 */
export function openUpdateCard(options: UpdateCardOptions = {}): Promise<boolean> {
  const face = updateFace();
  face.eyebrow.textContent = options.eyebrow ?? 'Update ready';
  face.title.textContent = options.title ?? 'Padify is ready to update';
  face.text.textContent =
    options.text ??
    'A new build just landed. Reload now to pick it up — your notes stay exactly where you left them.';
  face.confirm.lastElementChild!.textContent = options.confirm ?? 'Reload now';
  face.cancel.textContent = options.cancel ?? 'Later';
  face.note.textContent =
    options.note ?? '"Later" applies the update the next time you open Padify.';
  return ask(face).then((answer) => answer === 'confirm');
}

/** The card's one open/close dance — the shared dialog's ask, scoped. */
function ask(face: UpdateFace): Promise<'confirm' | 'cancel'> {
  return new Promise((resolve) => {
    const settle = (answer: 'confirm' | 'cancel'): void => {
      if (activeSettle === settle) {
        activeSettle = null;
      }
      face.confirm.removeEventListener('click', onConfirm);
      face.cancel.removeEventListener('click', onCancel);
      face.dialog.removeEventListener('cancel', onCancel);
      closeDialog(face.dialog);
      resolve(answer);
    };
    const onConfirm = (): void => settle('confirm');
    const onCancel = (): void => settle('cancel');

    // A card already stood — answer it cancelled before this one takes
    // the stage (the shared face's takeover rule, same reason).
    activeSettle?.('cancel');

    face.confirm.addEventListener('click', onConfirm);
    face.cancel.addEventListener('click', onCancel);
    face.dialog.addEventListener('cancel', onCancel);
    activeSettle = settle;

    if (face.dialog.open) {
      closeDialog(face.dialog);
    }
    if (typeof face.dialog.showModal === 'function') {
      face.dialog.showModal();
    } else {
      // jsdom has no <dialog> semantics — the open attribute stands in.
      face.dialog.setAttribute('open', '');
    }
    face.cancel.focus();
  });
}

/** Closes the card wherever it opened (native or jsdom stand-in). */
function closeDialog(dialog: HTMLDialogElement): void {
  if (typeof dialog.close === 'function') {
    dialog.close();
  } else {
    dialog.removeAttribute('open');
  }
}
