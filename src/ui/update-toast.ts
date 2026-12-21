/**
 * The update toast — the app-update prompt's own face.
 *
 * WHY A TOAST, NOT A CARD. The update ask first rode the shared confirm
 * dialog, then its own modal card (update-card.ts): good news wearing a
 * takeover's chrome — a backdrop, focus management, one-question modality —
 * for a message that interrupts nobody. The owner replaced it with this
 * compact inline toast (2026-12-20, VISUAL_REVIEW §18): a dark pill docked
 * to the viewport's bottom edge that states the fact ("Update available /
 * Fixes & improvements") and offers Later / Reload. Non-modal by design —
 * it steals no focus, has no backdrop, and Escape is not wired: Later is
 * the dismiss, and without focus management nothing accidental can reach
 * Reload.
 *
 * MECHANICS. The card's Promise<boolean> contract stands — confirm =
 * reload, cancel = later — with the dialogs' single-question takeover:
 * a second ask answers the standing one cancelled (the buttons' bindings
 * are created once and answer whatever ask is standing, so one click can
 * never resolve two promises). "Reload" flips the button into its spinner
 * state and resolves true — install-pwa.ts then hands SKIP_WAITING to the
 * waiting worker, and the controllerchange reload lands under the still
 * visible toast; confirm never hides the toast because the page is about
 * to go away.
 */
import './update-toast.css';

export interface UpdateToastOptions {
  title?: string;
  sub?: string;
  confirm?: string;
  cancel?: string;
}

type Answer = 'confirm' | 'cancel';

interface ToastFace {
  toast: HTMLDivElement;
  title: HTMLElement;
  sub: HTMLElement;
  reload: HTMLButtonElement;
  reloadLabel: HTMLElement;
  later: HTMLButtonElement;
}

let face: ToastFace | null = null;

/** The standing ask's settle — the toast's own one-question rule. */
let standing: ((answer: Answer) => void) | null = null;

function toastFace(): ToastFace {
  if (face) {
    return face;
  }

  // The owner's face, verbatim: a fixed full-viewport region that pins
  // its pill to the bottom edge (pointer events pass through everywhere
  // but the pill), announced politely.
  const region = document.createElement('div');
  region.className = 'padify-toast-region';
  region.setAttribute('role', 'status');
  region.setAttribute('aria-live', 'polite');

  const toast = document.createElement('div');
  toast.className = 'padify-toast-inline';
  region.append(toast);

  const text = document.createElement('div');
  text.className = 'padify-ti-text';
  toast.append(text);

  const title = document.createElement('div');
  title.className = 'padify-ti-title';
  text.append(title);

  const sub = document.createElement('div');
  sub.className = 'padify-ti-sub';
  text.append(sub);

  const actions = document.createElement('div');
  actions.className = 'padify-ti-actions';
  toast.append(actions);

  const later = document.createElement('button');
  later.type = 'button';
  later.className = 'padify-ti-btn padify-ti-ghost';

  const reload = document.createElement('button');
  reload.type = 'button';
  reload.className = 'padify-ti-btn padify-ti-primary';
  // The spinner rides hidden inside the button; the busy state uncovers
  // it (the demo's innerHTML swap, as elements).
  const NS = 'http://www.w3.org/2000/svg';
  const spinner = document.createElementNS(NS, 'svg');
  spinner.setAttribute('class', 'padify-ti-spin');
  spinner.setAttribute('viewBox', '0 0 24 24');
  spinner.setAttribute('fill', 'none');
  spinner.setAttribute('stroke', 'currentColor');
  spinner.setAttribute('stroke-width', '2.4');
  spinner.setAttribute('stroke-linecap', 'round');
  spinner.setAttribute('aria-hidden', 'true');
  const spinnerArc = document.createElementNS(NS, 'path');
  spinnerArc.setAttribute('d', 'M21 12a9 9 0 1 1-6.219-8.56');
  spinner.append(spinnerArc);
  const reloadLabel = document.createElement('span');
  reload.append(spinner, reloadLabel);

  actions.append(later, reload);

  // Listener lifecycle (CONTRIBUTING): boot-mounted DOM binds once. The
  // two buttons answer whatever ask is standing — the settle moves, the
  // bindings never do.
  later.addEventListener('click', () => answer('cancel'));
  reload.addEventListener('click', () => {
    if (reload.disabled) {
      return;
    }
    setBusy();
    // Confirm keeps the toast up — the takeover reload lands under it.
    answer('confirm');
  });

  document.body.append(region);
  face = { toast, title, sub, reload, reloadLabel, later };
  return face;
}

/** Settles the standing ask — cancel also dismisses the toast; confirm
 * leaves it up in its busy state (see setBusy). No ask standing: no-op. */
function answer(answered: Answer): void {
  if (!standing) {
    return;
  }
  const settle = standing;
  standing = null;
  if (answered === 'cancel') {
    face!.toast.classList.remove('is-visible');
  }
  settle(answered);
}

/** The busy spinner state — the reload click's honest "it is happening";
 * both buttons lock so the ask can only ever answer once. */
function setBusy(): void {
  const f = face!;
  f.reload.disabled = true;
  f.later.disabled = true;
  f.toast.classList.add('is-busy');
  f.toast.setAttribute('aria-busy', 'true');
  f.reloadLabel.textContent = 'Reloading…';
}

/** A re-ask after a busy Reload (the takeover's guard reset) starts clean. */
function resetBusy(): void {
  const f = face!;
  f.reload.disabled = false;
  f.later.disabled = false;
  f.toast.classList.remove('is-busy');
  f.toast.removeAttribute('aria-busy');
}

/**
 * Opens the update toast; resolves on the answer — true only from the
 * confirm button, false from Later and any takeover by a newer ask.
 */
export function openUpdateToast(options: UpdateToastOptions = {}): Promise<boolean> {
  const f = toastFace();

  // The takeover: a standing toast answers cancelled before this one
  // takes the stage — the dialogs' one-question rule, face-scoped.
  answer('cancel');
  resetBusy();

  f.title.textContent = options.title ?? 'Update available';
  f.sub.textContent = options.sub ?? 'Fixes & improvements';
  f.later.textContent = options.cancel ?? 'Later';
  f.reloadLabel.textContent = options.confirm ?? 'Reload';

  return new Promise<boolean>((resolve) => {
    standing = (answered) => resolve(answered === 'confirm');
    // Remove-then-add replays the entrance even on a same-tick re-ask.
    f.toast.classList.remove('is-visible');
    void f.toast.offsetWidth;
    f.toast.classList.add('is-visible');
  });
}
