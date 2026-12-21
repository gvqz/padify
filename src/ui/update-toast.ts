/**
 * The update notice — the app-update prompt's two-stage face.
 *
 * THE CHOREOGRAPHY (owner direction, 2026-12-21 — VISUAL_REVIEW §21). An
 * update arrives in two beats, not a modal:
 *   1. FETCHING — a standard Padify notification in the same bottom-centre
 *      pill shape #toast wears when italics/bold is toggled, and INVERTED
 *      against the page exactly like #toast (owner's explicit rule,
 *      reaffirmed 2026-12-21): light app → dark #171717 pill with #fafafa
 *      ink; dark app → light #ededed pill with #171717 ink. Copy:
 *      'Downloading update…' while a worker actually installs; 'Preparing
 *      update…' for the short intro when the update was already waiting at
 *      boot.
 *   2. READY — that same pill morphs — width, height, radius, surface and
 *      ink all animate — into the compact modern update card with Later /
 *      Reload, staying in the same polarity: the dark #121212 card in a
 *      light app, the crisp white card with ink-on-paper actions in a dark
 *      app.
 * The morph is a WAAPI geometry/colour animation on ONE element; the two
 * content layers crossfade inside it. Reduced motion skips the animation
 * and flips straight to the ready card.
 *
 * WHY THE STATE CLASS IS .is-visible, NOT .show. The first build toggled
 * `.padify-toast-inline.show`; the folded Bootstrap base layer owns
 * `.show { display: block !important }`, which out-cascaded the pill's
 * display:flex and stacked it into a narrow block. That collision is
 * pinned by update-toast.test.ts and e2e/update-toast.spec.ts.
 *
 * CONTRACT. `openUpdateToast()` still resolves true only from Reload and
 * false from Later and any takeover by a newer ask; Reload resolves after
 * flipping into the busy spinner state, and install-pwa.ts then hands
 * SKIP_WAITING to the waiting worker and reloads on controllerchange.
 * `beginUpdateFetching()` shows beat 1 while a worker installs;
 * `cancelUpdateFetching()` withdraws it if that install fails. If a worker
 * is already waiting when the page boots, `openUpdateToast()` supplies
 * beat 1 itself for its minimum dwell so the hand-off always reads.
 */
import './update-toast.css';

export interface UpdateToastOptions {
  title?: string;
  sub?: string;
  confirm?: string;
  cancel?: string;
  /** The standard-notification line shown in the fetching beat. */
  fetching?: string;
}

type Answer = 'confirm' | 'cancel';
type Phase = 'hidden' | 'fetching' | 'ready';

/** Minimum time the fetching pill stays legible before the morph. */
export const UPDATE_FETCHING_MIN_MS = 900;
/** The pill-to-card morph duration. */
export const UPDATE_MORPH_MS = 500;
/** Shown while the new worker is actually downloading its assets. */
const DOWNLOADING_COPY = 'Downloading update…';
/** Shown for the brief intro when the worker was already waiting at boot. */
const PREPARING_COPY = 'Preparing update…';

interface ToastFace {
  toast: HTMLDivElement;
  fetching: HTMLElement;
  ready: HTMLElement;
  title: HTMLElement;
  sub: HTMLElement;
  reload: HTMLButtonElement;
  reloadLabel: HTMLElement;
  later: HTMLButtonElement;
}

let face: ToastFace | null = null;
/** The standing ask's settle — the notice's own one-question rule. */
let standing: ((answer: Answer) => void) | null = null;
let phase: Phase = 'hidden';
let fetchingShownAt = 0;
let morphTimer: number | null = null;
let morphAnimations: Animation[] = [];

function toastFace(): ToastFace {
  if (face) {
    return face;
  }

  // The owner's region, re-centred: a fixed full-viewport grid that pins
  // the pill to the bottom edge, horizontally centred like #toast. The
  // horizontal pointer events pass through; only the pill takes them.
  const region = document.createElement('div');
  region.className = 'padify-toast-region';
  region.setAttribute('role', 'status');
  region.setAttribute('aria-live', 'polite');

  const toast = document.createElement('div');
  toast.className = 'padify-toast-inline';
  toast.dataset.phase = 'fetching';
  region.append(toast);

  // Beat 1's copy — the whole pill at the fetching phase, styled as #toast.
  const fetching = document.createElement('div');
  fetching.className = 'padify-ti-fetching';
  fetching.textContent = PREPARING_COPY;
  toast.append(fetching);

  // Beat 2's face — hidden and absolutely centred inside the fetching pill
  // until the morph promotes it into the flow.
  const ready = document.createElement('div');
  ready.className = 'padify-ti-ready';
  ready.setAttribute('aria-hidden', 'true');
  toast.append(ready);

  const text = document.createElement('div');
  text.className = 'padify-ti-text';
  ready.append(text);

  const title = document.createElement('div');
  title.className = 'padify-ti-title';
  text.append(title);

  const sub = document.createElement('div');
  sub.className = 'padify-ti-sub';
  text.append(sub);

  const actions = document.createElement('div');
  actions.className = 'padify-ti-actions';
  ready.append(actions);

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

  // Listener lifecycle (CONTRIBUTING): boot-mounted DOM binds once. Both
  // controls stand down until the ready beat — a programmatic click on the
  // hidden face can never answer the ask early.
  later.addEventListener('click', () => {
    if (phase === 'ready') {
      answer('cancel');
    }
  });
  reload.addEventListener('click', () => {
    if (phase !== 'ready' || reload.disabled) {
      return;
    }
    setBusy();
    // Confirm keeps the notice up — the takeover reload lands under it.
    answer('confirm');
  });

  document.body.append(region);
  face = { toast, fetching, ready, title, sub, reload, reloadLabel, later };
  return face;
}

function clearMorphTimer(): void {
  if (morphTimer !== null) {
    window.clearTimeout(morphTimer);
    morphTimer = null;
  }
}

function stopMorphAnimation(): void {
  const animations = morphAnimations;
  morphAnimations = [];
  for (const animation of animations) {
    animation.cancel();
  }
}

/** Withdraw the pill and its timers without settling anything. */
function hideStage(): void {
  clearMorphTimer();
  stopMorphAnimation();
  phase = 'hidden';
  if (!face) {
    return;
  }
  face.toast.style.width = '';
  face.toast.style.height = '';
  face.toast.classList.remove('is-visible');
}

/** Settles the standing ask — cancel also dismisses the notice; confirm
 * leaves it up in its busy state (see setBusy). No ask standing: no-op. */
function answer(answered: Answer): void {
  if (!standing) {
    return;
  }
  const settle = standing;
  standing = null;
  if (answered === 'cancel') {
    hideStage();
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

/** Shows beat 1 (the normal-notification pill) from the hidden state. */
function beginFetchingStage(now: number): void {
  const f = toastFace();
  clearMorphTimer();
  stopMorphAnimation();
  resetBusy();
  f.toast.style.width = '';
  f.toast.style.height = '';
  phase = 'fetching';
  fetchingShownAt = now;
  f.toast.dataset.phase = 'fetching';
  f.fetching.removeAttribute('aria-hidden');
  f.ready.setAttribute('aria-hidden', 'true');
  // Remove-then-add replays the standard toast's rise even on a re-ask.
  f.toast.classList.remove('is-visible');
  void f.toast.offsetWidth;
  f.toast.classList.add('is-visible');
}

/**
 * Beat 1, for the watcher: a new worker started installing. Safe to call
 * repeatedly — an already-fetching or already-ready notice is left alone.
 */
export function beginUpdateFetching(message: string = DOWNLOADING_COPY): void {
  const f = toastFace();
  if (phase === 'fetching' || phase === 'ready') {
    return;
  }
  f.fetching.textContent = message;
  beginFetchingStage(Date.now());
}

/**
 * Withdraw the fetching pill when the install that prompted it failed (the
 * worker went redundant). Never pulls a ready/actionable ask off screen.
 */
export function cancelUpdateFetching(): void {
  if (phase !== 'fetching') {
    return;
  }
  const pending = standing;
  standing = null;
  hideStage();
  pending?.('cancel');
}

function scheduleMorph(delayMs: number): void {
  clearMorphTimer();
  morphTimer = window.setTimeout(
    () => {
      morphTimer = null;
      if (phase === 'fetching' && standing) {
        morphToReady();
      }
    },
    Math.max(0, delayMs),
  );
}

/**
 * Beat 2: animate the one pill from the fetching face into the modern
 * theme-native card. Geometry, radius, surface, ink, border and shadow
 * interpolate together; the two content layers crossfade via CSS.
 */
function morphToReady(): void {
  const f = toastFace();
  if (phase !== 'fetching') {
    return;
  }
  const reducedMotion =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  phase = 'ready';
  f.fetching.setAttribute('aria-hidden', 'true');
  f.ready.removeAttribute('aria-hidden');

  if (reducedMotion || typeof f.toast.animate !== 'function') {
    f.toast.dataset.phase = 'ready';
    return;
  }

  // First: where the fetching pill is, copied as primitives (the computed
  // style object is live and would report the ready values after the flip).
  const fromRect = f.toast.getBoundingClientRect();
  const fromStyle = getComputedStyle(f.toast);
  const from = {
    width: `${fromRect.width}px`,
    height: `${fromRect.height}px`,
    borderRadius: fromStyle.borderRadius,
    backgroundColor: fromStyle.backgroundColor,
    borderColor: fromStyle.borderColor,
    color: fromStyle.color,
    boxShadow: fromStyle.boxShadow,
    padding: `${fromStyle.paddingTop} ${fromStyle.paddingRight} ${fromStyle.paddingBottom} ${fromStyle.paddingLeft}`,
  };

  // Last: flip to the ready face, read its natural size/styles, then park
  // the element at the first frame and animate to the settled values.
  f.toast.dataset.phase = 'ready';
  f.toast.style.width = 'auto';
  f.toast.style.height = 'auto';
  const toRect = f.toast.getBoundingClientRect();
  const toStyle = getComputedStyle(f.toast);
  const to = {
    width: `${toRect.width}px`,
    height: `${toRect.height}px`,
    borderRadius: toStyle.borderRadius,
    backgroundColor: toStyle.backgroundColor,
    borderColor: toStyle.borderColor,
    color: toStyle.color,
    boxShadow: toStyle.boxShadow,
    padding: `${toStyle.paddingTop} ${toStyle.paddingRight} ${toStyle.paddingBottom} ${toStyle.paddingLeft}`,
  };
  f.toast.style.width = from.width;
  f.toast.style.height = from.height;

  let animations: Animation[];
  try {
    // Two coordinated tracks on the one pill:
    //  · geometry (size, radius, padding) expands on the springy curve from
    //    the first frame;
    //  · surface/ink/shadow settle into the card's palette over the middle
    //    of the move. Both faces share the page's opposite polarity, so
    //    this stays within one family — light app: #171717 dark pill →
    //    #121212 dark card; dark app: #ededed light pill → #ffffff light
    //    card — and the same-ink copy can crossfade directly with no grey
    //    dead frame.
    const geometry = f.toast.animate(
      [
        {
          width: from.width,
          height: from.height,
          borderRadius: from.borderRadius,
          padding: from.padding,
        },
        {
          width: to.width,
          height: to.height,
          borderRadius: to.borderRadius,
          padding: to.padding,
        },
      ],
      { duration: UPDATE_MORPH_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
    const surface = f.toast.animate(
      [
        {
          offset: 0,
          backgroundColor: from.backgroundColor,
          borderColor: from.borderColor,
          color: from.color,
          boxShadow: from.boxShadow,
        },
        {
          offset: 0.18,
          backgroundColor: from.backgroundColor,
          borderColor: from.borderColor,
          color: from.color,
          boxShadow: from.boxShadow,
          easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
        },
        {
          offset: 0.64,
          backgroundColor: to.backgroundColor,
          borderColor: to.borderColor,
          color: to.color,
          boxShadow: to.boxShadow,
        },
        {
          offset: 1,
          backgroundColor: to.backgroundColor,
          borderColor: to.borderColor,
          color: to.color,
          boxShadow: to.boxShadow,
        },
      ],
      { duration: UPDATE_MORPH_MS, easing: 'linear' },
    );
    animations = [geometry, surface];
  } catch {
    // No usable WAAPI interpolation: land cleanly on the ready face.
    f.toast.style.width = '';
    f.toast.style.height = '';
    return;
  }
  morphAnimations = animations;
  animations[0].addEventListener('finish', () => {
    if (morphAnimations === animations) {
      morphAnimations = [];
      f.toast.style.width = '';
      f.toast.style.height = '';
    }
  });
}

/**
 * Opens the update ask; resolves on the answer — true only from Reload,
 * false from Later and any takeover by a newer ask.
 *
 * If beat 1 is already on screen (beginUpdateFetching ran while the worker
 * installed), it is reused and morphs as soon as the minimum dwell allows.
 * If the worker was already waiting at boot, this starts beat 1 itself for
 * that minimum dwell first. A takeover while the ready card is up updates
 * the copy in place without replaying the fetching beat.
 */
export function openUpdateToast(options: UpdateToastOptions = {}): Promise<boolean> {
  const f = toastFace();
  const now = Date.now();
  const wasReady = phase === 'ready';

  // The takeover: a standing ask answers cancelled before this one takes
  // the stage. The visual is reused (not hidden) so a same-tick re-ask
  // never flickers between the two beats.
  if (standing) {
    const previous = standing;
    standing = null;
    previous('cancel');
  }
  clearMorphTimer();
  stopMorphAnimation();
  if (wasReady) {
    f.toast.style.width = '';
    f.toast.style.height = '';
  }
  resetBusy();

  f.title.textContent = options.title ?? 'Update available';
  f.sub.textContent = options.sub ?? 'Fixes & improvements';
  f.later.textContent = options.cancel ?? 'Later';
  f.reloadLabel.textContent = options.confirm ?? 'Reload';
  // While installs are running, beginUpdateFetching owns the copy
  // ('Downloading update…'); a bare open (already waiting) introduces
  // itself with the more accurate 'Preparing update…'.
  if (options.fetching !== undefined) {
    f.fetching.textContent = options.fetching;
  } else if (phase !== 'fetching') {
    f.fetching.textContent = PREPARING_COPY;
  }

  return new Promise<boolean>((resolve) => {
    standing = (answered) => resolve(answered === 'confirm');
    if (wasReady) {
      // A newer worker is ready while the card is already up: update the
      // copy in place and give the card a quiet re-entry pulse.
      f.toast.classList.remove('is-visible');
      void f.toast.offsetWidth;
      f.toast.classList.add('is-visible');
      return;
    }
    if (phase !== 'fetching') {
      beginFetchingStage(now);
    } else {
      f.toast.classList.add('is-visible');
    }
    const elapsed = now - fetchingShownAt;
    scheduleMorph(UPDATE_FETCHING_MIN_MS - elapsed);
  });
}
