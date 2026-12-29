/**
 * Padify cloud sync — user interface.
 *
 * Three surfaces, all hidden until the owner configures a sync project:
 *  • a navbar cloud icon with a live status dot,
 *  • a Cloud panel anchored under that icon (sign-in / sign-up + account
 *    view with the live sync state),
 *  • an "Account" section inside Settings — the sync-status row, the
 *    storage card (cloud/usage.ts) and the shared-links inventory.
 */

import { $ } from '../lib/q';
import { closeModal } from '../ui/behavior/modal';
import { openPanel } from '../ui/behavior/panel';
import { showToast } from '../ui/toast';
import {
  createPairing,
  formatPairingCode,
  pairingStatus,
  pairingUrl,
  readPairingParam,
} from './pair';
import { qrSvg } from '../lib/qr';
import { getCloudSync, sessionAlive, type CloudStatus } from './sync';

const enum DotState {
  OFF = 'off',
  BUSY = 'busy',
  OK = 'ok',
  ERROR = 'error',
}

let mode: 'sign-in' | 'sign-up' = 'sign-in';

/**
 * The pane the user manually steered to, on top of the sync status's own
 * account/auth split: 'offer' shows the pairing QR while signed in,
 * 'claim' shows the pairing input while signed out. Any signed-in-ness
 * transition drops the manual view — a claim that succeeds lands on the
 * account pane, a session that dies mid-offer lands on the auth pane —
 * and so does leaving the panel (the close handler below).
 */
let paneView: 'auto' | 'offer' | 'claim' = 'auto';
/** The signed-in-ness renderModal last applied — the transition detector
 *  that ends manual pane steering (see renderModal). */
let lastPaneSignedIn: boolean | null = null;

/** The offered code while the QR pane shows — the poll reads it; null
 *  means no live offer (timers stopped, pane closed). */
let offeredCode: string | null = null;
let offerCountdown: number | null = null;
let offerPoll: number | null = null;

let cloudSettingsBound = false;
/** The nested status renderer, exposed for the lazy-dialog mount hook. */
let repaintCloudSettings: ((status: CloudStatus) => void) | null = null;

/**
 * Reveals and wires the Settings → Account controls. The Preferences
 * dialog is lazy, so this runs from initCloudUI (no-op before the mount)
 * and again from the modal-mounted hook; the guard allows one binding.
 */
export function bindCloudSettings(): void {
  const section = $('#cloudSettingsSection');
  const nav = $('#cloudSettingsNav');
  if (!section.length) return;
  section.removeAttr('hidden');
  // The rebuilt settings modal gives the section a nav tab too — reveal it
  // with the pane (see ui/settings-nav.ts; the tablist skips both while
  // hidden).
  nav.removeAttr('hidden');
  if (cloudSettingsBound) return;
  cloudSettingsBound = true;
  // The dialog mounted after boot may have missed the status render that
  // filled its summary; paint it now from the live status.
  repaintCloudSettings?.(getCloudSync().getStatus());
  $('#cloudSettingsManage').on('click', () => {
    closeModal($('#preferencesModal').get(0));
    setTimeout(() => {
      openPanel($('#cloudModal').get(0), $('#cloudNavContainer').get(0));
    }, 200);
  });
}

export function initCloudUI(): void {
  const sync = getCloudSync();

  // Cloud sync is always configured (the default points at the same
  // origin — see config.ts); an "unconfigured install" guard here was
  // dead ceremony around a config that can never be absent.

  const $button = $('#cloudNavContainer');
  const $dot = $('#cloudStatusDot');
  $button.removeAttr('hidden');
  bindCloudSettings();

  // ---- status rendering -----------------------------------------------------

  const renderStatus = (status: CloudStatus): void => {
    let dot = DotState.OFF;
    let title = 'Cloud sync';

    switch (status.state) {
      case 'unconfigured':
        return;
      case 'signed-out':
        dot = DotState.OFF;
        title = !navigator.onLine
          ? 'Cloud sync — offline; your notes are saved on this device'
          : 'Cloud sync — sign in to back up your notes';
        break;
      case 'signed-in':
        switch (status.sync) {
          case 'syncing':
            dot = DotState.BUSY;
            title = 'Cloud sync — syncing…';
            break;
          case 'pending':
            dot = DotState.BUSY;
            title = 'Cloud sync — changes waiting to upload';
            break;
          case 'idle':
            dot = DotState.OK;
            title = !navigator.onLine
              ? 'Cloud sync — offline; changes are saved on this device'
              : status.lastSyncAt
                ? `Cloud sync — up to date (last sync ${formatTime(status.lastSyncAt)})`
                : 'Cloud sync — up to date';
            break;
        }
        // A stuck note is not an error state — the rest of the queue
        // still syncs — but it must be visible from the navbar, not only
        // inside the modal.
        if (status.warning) {
          title = `Cloud sync — ${status.warning}`;
        }
        break;
      case 'error':
        dot = DotState.ERROR;
        title = `Cloud sync — ${status.message}`;
        break;
    }

    $dot.attr('class', `cloud-status-dot ${dot}`);
    $button.attr('title', title);

    // Modal (both panes) + settings summary reflect the same status.
    renderModal(status);
    renderSettingsSummary(status);
  };

  // ---- navbar ----------------------------------------------------------------

  // The panel hangs from the cloud icon itself — the anchor is the
  // button, the panel opens under it and dies on outside click / Escape
  // (see ui/behavior/panel.ts). The anchor's click toggles.
  $button.on('click', () => {
    openPanel($('#cloudModal').get(0), $('#cloudNavContainer').get(0));
  });

  // ---- modal ------------------------------------------------------------------

  const $submit = $('#cloudAuthSubmit');
  const $switch = $('#cloudAuthSwitch');
  const $error = $('#cloudAuthError');
  const $notice = $('#cloudAuthNotice');
  const $email = $('#cloudAuthEmail');
  const $password = $('#cloudAuthPassword');
  const $pane = $('#cloudAuthPane');
  const $form = $('#cloudAuthForm');
  const $offline = $('#cloudOfflineNotice');

  const setMode = (next: 'sign-in' | 'sign-up'): void => {
    mode = next;
    $error.text('').attr('hidden', 'hidden');
    $notice.text('').attr('hidden', 'hidden');
    $submit.text(next === 'sign-in' ? 'Sign in' : 'Create account');
    $switch.text(
      next === 'sign-in' ? 'New here? Create an account' : 'Already have an account? Sign in',
    );
    $password.attr('autocomplete', next === 'sign-in' ? 'current-password' : 'new-password');
  };

  $switch.on('click', (event) => {
    event.preventDefault();
    setMode(mode === 'sign-in' ? 'sign-up' : 'sign-in');
  });

  $form.on('submit', async (event) => {
    event.preventDefault();

    // Offline, the attempt cannot leave the device — it would die in
    // fetch and read back as a wrong password. The panel is already
    // saying so (the notice, the disabled form); this is the last
    // resort for a stuck click or a network flap mid-edit.
    if (!navigator.onLine) {
      showError("You're offline — sign-in is paused until the network returns.");
      return;
    }

    const email = String($email.val() ?? '').trim();
    const password = String($password.val() ?? '');
    $error.attr('hidden', 'hidden');
    $notice.attr('hidden', 'hidden');

    if (!email || !email.includes('@')) {
      showError('Enter a valid email address.');
      return;
    }
    if (password.length < 8) {
      showError('Password must be at least 8 characters.');
      return;
    }

    const $buttonEl = $submit;
    const busyLabel = mode === 'sign-in' ? 'Signing in…' : 'Creating account…';
    $buttonEl.prop('disabled', true).text(busyLabel);

    try {
      const result =
        mode === 'sign-in'
          ? await sync.signIn(email, password)
          : await sync.signUp(email, password);

      if (!result.ok) {
        showError(result.message ?? 'Something went wrong. Try again.');
        return;
      }

      $password.val('');
      showToast('Signed in — your notes will sync to the cloud.');
      // The status subscription swaps the panes; keep the modal open so the
      // user sees the account view with the fresh sync state.
    } finally {
      $buttonEl.prop('disabled', !navigator.onLine);
      // The busy label must not outlive the attempt: a failed sign-in
      // used to leave "Creating account…" on an enabled button.
      $buttonEl.text(mode === 'sign-in' ? 'Sign in' : 'Create account');
      // Deliberately NOT calling setMode here: it would wipe the error
      // message the failure path above just rendered.
    }
  });

  $('#cloudSyncNow').on('click', () => {
    sync.syncNow();
  });

  $('#cloudSignOut').on('click', async () => {
    await sync.signOut();
    showToast('Signed out. Your notes stay on this device.');
    setMode('sign-in');
  });

  // Settings → Account → Manage: leave Settings, open the Cloud panel
  // under the topbar's cloud icon.
  // ---- device pairing ---------------------------------------------------------
  // "Link another device": the signed-in device offers a 5-minute,
  // one-time code (on screen AND in a QR); the new device claims it under
  // the sign-in form. The claim itself routes through sync.pairSignIn —
  // same session store, same account-switch guard as a password sign-in.

  $('#cloudLinkDevice').on('click', () => {
    void openPairingOffer();
  });

  $('#cloudPairDone').on('click', () => {
    closePairingOffer();
  });

  $('#cloudPairRegenerate').on('click', () => {
    void openPairingOffer();
  });

  $('#cloudPairEntry').on('click', (event) => {
    event.preventDefault();
    openPairingClaim();
  });

  $('#cloudPairClaimBack').on('click', (event) => {
    event.preventDefault();
    paneView = 'auto';
    renderModal(sync.getStatus());
  });

  // The claim input self-formats: digits only, grouped like the display
  // code ("384 512"), so what the user types matches what the other
  // screen shows. The submit path strips everything but the digits again
  // (the server re-normalizes — paste artifacts survive).
  $('#cloudPairCodeInput').on('input', function () {
    const digits = String($(this).val() ?? '')
      .replace(/\D+/g, '')
      .slice(0, 6);
    $(this).val(groupPairingDigits(digits));
  });

  $('#cloudPairClaimForm').on('submit', async (event) => {
    event.preventDefault();

    // Same honesty as the sign-in form: offline, the claim cannot leave
    // the device, and a fetch failure would read back as a bad code.
    if (!navigator.onLine) {
      showClaimError("You're offline — sign-in is paused until the network returns.");
      return;
    }

    const code = String($('#cloudPairCodeInput').val() ?? '').replace(/\D+/g, '');
    if (code.length !== 6) {
      showClaimError('Enter the 6-digit code shown on your other device.');
      return;
    }

    $('#cloudPairClaimError').attr('hidden', 'hidden');
    const $submit = $('#cloudPairClaimSubmit');
    $submit.prop('disabled', true).text('Linking…');

    try {
      const result = await sync.pairSignIn(code);
      if (!result.ok) {
        showClaimError(result.message ?? 'Something went wrong. Try again.');
        return;
      }
      showToast('Linked — this device now syncs with your account.');
      // The status subscription swaps the panes; renderModal drops the
      // manual view on the signed-in transition.
    } finally {
      $submit.prop('disabled', !navigator.onLine);
      // A failed attempt must not leave "Linking…" on an enabled button.
      $submit.text('Link this device');
    }
  });

  // Leaving the panel by ANY path (outside click, Escape, anchor toggle)
  // ends the offer's clocks and the manual pane. The code itself stays on
  // the server until its TTL — it was shown on screen — but a panel nobody
  // looks at should not keep polling.
  $('#cloudModal')
    .get(0)
    ?.addEventListener('panel:hide', () => {
      stopOfferTimers();
      offeredCode = null;
      if (paneView !== 'auto') {
        paneView = 'auto';
        renderModal(sync.getStatus());
      }
    });

  async function openPairingOffer(): Promise<void> {
    paneView = 'offer';
    renderModal(sync.getStatus());
    showPairError(null);
    $('#cloudPairQr').empty();
    $('#cloudPairCode').text('');
    $('#cloudPairMeta').text('Generating a code…');
    $('#cloudPairRegenerate').attr('hidden', 'hidden');
    stopOfferTimers();
    offeredCode = null;

    // The offer lives on the server — the new device must reach the SAME
    // code through it — so offline there is nothing to show. The pane
    // stays with the honest error instead of a QR that cannot work.
    if (!navigator.onLine) {
      showPairError(
        "You're offline — pairing needs the network. Try again once you're back online.",
      );
      return;
    }

    try {
      const offered = await createPairing();
      // The user may have closed the panel (or the session died) while
      // the offer was in flight — do not resurrect a dead pane's clocks.
      if (paneView !== 'offer' || !navigator.onLine) {
        return;
      }
      offeredCode = offered.code;
      $('#cloudPairQr').html(qrSvg(pairingUrl(offered.code)));
      $('#cloudPairCode').text(formatPairingCode(offered.code));

      const tick = (): void => {
        const left = (offeredCode ? offered.expiresAt : 0) - Date.now();
        if (left <= 0) {
          expireOffer();
          return;
        }
        $('#cloudPairMeta').text(`Expires in ${formatCountdown(left)}`);
      };
      tick();
      offerCountdown = window.setInterval(tick, 1000);
      offerPoll = window.setInterval(pollOffer, 2000);
    } catch (error) {
      if (paneView === 'offer') {
        showPairError(pairErrorMessage(error));
      }
    }
  }

  function pollOffer(): void {
    const code = offeredCode;
    if (!code) {
      return;
    }
    void pairingStatus(code)
      .then((state) => {
        if (offeredCode !== code) {
          return;
        }
        if (state.claimed) {
          stopOfferTimers();
          $('#cloudPairMeta')
            .addClass('is-claimed')
            .text('Device linked — it can sign in and sync now.');
          return;
        }
        if (!state.valid) {
          // Swept or expired server-side: same terminal state as the
          // countdown reaching zero.
          expireOffer();
        }
      })
      .catch(() => {
        /* A dropped poll is not a dead offer — the countdown keeps
           running and the next poll retries. */
      });
  }

  function expireOffer(): void {
    stopOfferTimers();
    $('#cloudPairMeta')
      .removeClass('is-claimed')
      .text('This code expired — codes last five minutes.');
    $('#cloudPairRegenerate').removeAttr('hidden');
  }

  function closePairingOffer(): void {
    stopOfferTimers();
    offeredCode = null;
    paneView = 'auto';
    renderModal(sync.getStatus());
  }

  function stopOfferTimers(): void {
    if (offerCountdown !== null) {
      window.clearInterval(offerCountdown);
      offerCountdown = null;
    }
    if (offerPoll !== null) {
      window.clearInterval(offerPoll);
      offerPoll = null;
    }
  }

  function openPairingClaim(): void {
    paneView = 'claim';
    renderModal(sync.getStatus());
    showClaimError(null);
    $('#cloudPairCodeInput').val('');
    focusPairInput();
  }

  /** The claim input's caret — HTMLElement because the $ wrapper's
   *  .get(0) answers Element | Document and only the element focuses. */
  function focusPairInput(): void {
    const input = $('#cloudPairCodeInput').get(0);
    if (input instanceof HTMLElement) {
      input.focus({ preventScroll: true });
    }
  }

  function showPairError(message: string | null): void {
    const $pairError = $('#cloudPairError');
    if (message === null) {
      $pairError.attr('hidden', 'hidden');
      return;
    }
    $pairError.text(message).removeAttr('hidden');
  }

  function showClaimError(message: string | null): void {
    const $claimError = $('#cloudPairClaimError');
    if (message === null) {
      $claimError.attr('hidden', 'hidden');
      return;
    }
    $claimError.text(message).removeAttr('hidden');
  }

  function pairErrorMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    if (/failed to fetch|networkerror|load failed/i.test(message)) {
      return 'Could not reach the sync server. Check your connection and try again.';
    }
    if (/too many/i.test(message)) {
      return 'Too many attempts — wait a moment and try again.';
    }
    return message || 'Something went wrong. Try again.';
  }

  function showError(message: string): void {
    $notice.attr('hidden', 'hidden');
    $error.text(message).removeAttr('hidden');
  }

  function renderModal(status: CloudStatus): void {
    // A live-but-offline session keeps the account pane: a sign-in form
    // reads as "I was signed out", and the network dropping is not that
    // (sessionAlive — sync.ts; only a 401 ends a session).
    const signedIn = sessionAlive(status);
    const $paneIn = $('#cloudSignedInPane');
    // The hero mark carries the state — the base classes stay, only the
    // state class flips (wiping them turned the tile into a stray dot).
    $('#cloudModalStatusDot').attr('class', `cloud-mark is-state ${dotFor(status)}`);

    // A signed-in-ness transition ends any manual pane steering (see
    // paneView): the claim that succeeded IS a sign-in; the session that
    // died mid-offer is a sign-out.
    if (lastPaneSignedIn !== null && signedIn !== lastPaneSignedIn) {
      paneView = 'auto';
      stopOfferTimers();
      offeredCode = null;
    }
    lastPaneSignedIn = signedIn;

    // Three panes per signed-in-ness: the status's own pane, plus the
    // pairing offer (signed in) / claim (signed out) that replaces it
    // while the user works a pairing.
    const offerVisible = signedIn && paneView === 'offer';
    const claimVisible = !signedIn && paneView === 'claim';
    $pane.attr('hidden', !signedIn && !claimVisible ? null : 'hidden');
    $paneIn.attr('hidden', signedIn && !offerVisible ? null : 'hidden');
    $('#cloudPairingPane').attr('hidden', offerVisible ? null : 'hidden');
    $('#cloudPairClaimPane').attr('hidden', claimVisible ? null : 'hidden');

    if (signedIn) {
      $('#cloudAccountEmail').text(status.email);
      // The avatar carries the account's initial — a face for the account
      // row that a bare email never had.
      $('#cloudAccountAvatar').text((status.email.trim()[0] ?? '·').toUpperCase());
      $('#cloudLastSync').text(
        status.state === 'error'
          ? 'Will resume when the network returns'
          : status.lastSyncAt
            ? `Last sync ${formatTime(status.lastSyncAt)}`
            : 'Syncing for the first time…',
      );
      $('#cloudStatusLine').text(statusLine(status));
    }

    // The manual sync button spins while a sync is in flight — the click
    // is otherwise indistinguishable from a miss.
    $('#cloudSyncNow').toggleClass(
      'is-busy',
      status.state === 'signed-in' && (status.sync === 'syncing' || status.sync === 'pending'),
    );
  }

  function dotFor(status: CloudStatus): string {
    switch (status.state) {
      case 'signed-in':
        return status.sync === 'idle' ? DotState.OK : DotState.BUSY;
      case 'error':
        return DotState.ERROR;
      default:
        return DotState.OFF;
    }
  }

  /** The Settings → Account summary line (module scope: the lazy dialog's
   * mount hook repaints it from the live status). */
  function renderSettingsSummary(status: CloudStatus): void {
    const $summary = $('#cloudSettingsSummary');
    // Same honesty as the modal: a live-but-offline session still owns
    // this summary — "Sign in to back up…" would read as a sign-out the
    // network did not perform.
    if (sessionAlive(status)) {
      $summary.text(`${statusLine(status)} — ${status.email}`);
    } else {
      $summary.text('Sign in to back up your notes and pick them up on any device.');
    }
  }
  repaintCloudSettings = renderSettingsSummary;

  function statusLine(status: CloudStatus): string {
    switch (status.state) {
      case 'signed-in':
        switch (status.sync) {
          case 'syncing':
            return 'Syncing…';
          case 'pending':
            return 'Changes waiting to upload';
          default:
            // Offline, "Everything is backed up" is a promise the
            // network cannot keep — the line says what is true instead,
            // in the engine's own retryable-state wording, so the chip,
            // the modal line and the Settings summary speak one voice.
            if (!navigator.onLine) {
              return 'Offline — changes are safe on this device and will sync later.';
            }
            // "Everything is backed up" stops being true the moment one
            // note cannot leave the device: the warning replaces the
            // reassurance, because the reassurance is now a lie.
            return status.warning ?? 'Everything is backed up';
        }
      case 'error':
        return status.message;
      default:
        return '';
    }
  }

  setMode('sign-in');

  // ---- the scanned QR entry ---------------------------------------------
  // A QR landing opens THIS app with the code in the fragment; the claim
  // pane opens prefilled — one deliberate tap ("Link this device") stays
  // between the scan and the session, so a mis-aimed camera never signs
  // anyone in. readPairingParam has already stripped the hash by now, so
  // a reload cannot resurrect a stale code form.
  const scannedCode = readPairingParam();
  if (scannedCode) {
    if (sessionAlive(sync.getStatus())) {
      // This device already runs the account — the QR was meant for
      // another device. Say so instead of showing a claim form that
      // makes no sense here.
      showToast('This device is already signed in.');
    } else {
      paneView = 'claim';
      $('#cloudPairCodeInput').val(formatPairingCode(scannedCode));
      openPanel($('#cloudModal').get(0), $('#cloudNavContainer').get(0));
      // The panel's delayed autofocus would target the (hidden) email
      // field — the claim input carries no autofocus marker — so the
      // prefilled field takes the caret explicitly; the open timer
      // respects a caret that already entered the panel.
      focusPairInput();
    }
  }

  // ---- connectivity honesty (the status-bar chip: offline-indicator.ts)
  // Offline, a sign-in form is a promise the network cannot keep. The
  // notice says what is true, the form stands down, and both hand
  // control back the moment the network returns. The pairing claim is a
  // sign-in — same honesty, same stand-down.
  const applyConnectivity = (): void => {
    const offline = !navigator.onLine;
    $offline.attr('hidden', offline ? null : 'hidden');
    $email.prop('disabled', offline);
    $password.prop('disabled', offline);
    $submit.prop('disabled', offline);
    $switch.prop('disabled', offline);
    $('#cloudPairOfflineNotice').attr('hidden', offline ? null : 'hidden');
    $('#cloudPairCodeInput').prop('disabled', offline);
    $('#cloudPairClaimSubmit').prop('disabled', offline);
    // The status line's honesty rides connectivity too: without this
    // repaint, "Everything is backed up" outlives the network leaving
    // while the chip already flipped — two indicators disagreeing about
    // the same network. renderStatus is idempotent DOM painting, so the
    // extra call is free; the online flip repaints it back the same way.
    renderStatus(sync.getStatus());
  };
  applyConnectivity();
  window.addEventListener('online', applyConnectivity);
  window.addEventListener('offline', applyConnectivity);

  // Subscribe last: the listener fires immediately with the current status,
  // so every const above must already be initialized.
  sync.subscribe(renderStatus);
}

/** "384512" → "384 512", partials included — the display grouping the
 *  offer pane and the claim input share. */
function groupPairingDigits(digits: string): string {
  return digits.length > 3 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits;
}

/** Milliseconds left → "4:32" — the pairing countdown's shape. */
function formatCountdown(msLeft: number): string {
  const totalSeconds = Math.max(0, Math.ceil(msLeft / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
}
