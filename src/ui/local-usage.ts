/**
 * The Account pane's device-local storage card — the browser's grant,
 * made visible.
 *
 * The cloud storage card above it reports the SERVER's quotas (25 MB of
 * notes, 200 MB of attachments). This card reports THIS device: the
 * origin quota navigator.storage.estimate() grants, plus the optional
 * downloads a note app can grow on the side — offline music bytes,
 * transcription engine files — each with its own clear button. They
 * share one origin quota with the notes by browser design; when the
 * notes need room, the quota-relief valve (storage/persistence.ts)
 * clears the same caches from below.
 *
 * Sources register here (the engine files from this module, offline
 * music from app.ts — the one feature import the layering rules keep
 * behind the composition root). A source that holds nothing stays
 * hidden: a "Transcription engine — 0 B" row is noise, and the honest
 * state for never-downloaded models is absence.
 *
 * Refresh discipline mirrors cloud/usage.ts: the fetches ride the
 * settings modal's open event (bindLocalUsageSettings) and the first
 * mount (initLocalUsageCard, from the preferences modal-mounted hook).
 * Clearing uses the house two-step confirm — first tap arms, second tap
 * commits, a tap elsewhere disarms.
 */

import {
  clearEngineModelCache,
  engineModelCacheFacts,
  type EngineCacheFacts,
} from '../editor/transcribe-model-cache';
import { formatBytes } from '../lib/bytes';
import { $ } from '../lib/q';
import { estimateStorage } from '../storage/persistence';
import { TwoStepConfirm } from './sheet-kit';

/** One optional download this device can hold — shown when it holds bytes. */
export interface LocalUsageSource {
  /** Stable id — also the confirm key and the row's data attribute. */
  id: string;
  /** The row's name, e.g. "Offline music". */
  label: string;
  /**
   * What this source holds, human-formatted ("42 MB · 9 songs"), or
   * null when it holds nothing — the row hides.
   */
  describe(): Promise<string | null>;
  /** Empties the source's bytes. Fail-silent: the row re-reads after. */
  clear(): Promise<void>;
}

const sources = new Map<string, LocalUsageSource>();
const confirm = new TwoStepConfirm({ ttlMs: 4000 });
let bound = false;
let clearWired = false;
let refreshInFlight: Promise<void> | null = null;

/** The transcription engine's files — core (no feature import needed). */
const engineModelSource: LocalUsageSource = {
  id: 'engine-models',
  label: 'Transcription engine files',
  describe: async () => {
    const facts = await engineModelCacheFacts();
    return facts && facts.files > 0 ? describeEngineFiles(facts) : null;
  },
  clear: clearEngineModelCache,
};
registerLocalUsageSource(engineModelSource);

/** Registers (or replaces) one source. Sources render in registration order. */
export function registerLocalUsageSource(source: LocalUsageSource): void {
  sources.set(source.id, source);
}

function describeEngineFiles(facts: EngineCacheFacts): string {
  const unit = facts.files === 1 ? 'file' : 'files';
  return `${formatBytes(facts.bytes)} · ${facts.files} ${unit}`;
}

/**
 * Wires the card's refresh to the settings modal's open event. The
 * Preferences dialog is lazy, so this no-ops before the mount and lands
 * from the modal-mounted hook (initPreferencesSurface) — the same
 * dance cloud/usage.ts does.
 */
export function bindLocalUsageSettings(): void {
  if (bound) return;
  if (!document.getElementById('preferencesModal')) return;
  bound = true;
  $('#preferencesModal').on('show.bs.modal', () => {
    void refreshLocalUsage();
  });
}

/**
 * First paint + the clear wiring, from the preferences modal-mounted
 * hook (or a test that mounted the markup by hand).
 */
export function initLocalUsageCard(): void {
  bindLocalUsageSettings();
  if (!clearWired) {
    clearWired = true;
    wireClearGesture();
  }
  void refreshLocalUsage();
}

/** Reads the origin estimate and every source, then renders. Single-flight. */
export function refreshLocalUsage(): Promise<void> {
  refreshInFlight ??= paint().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

async function paint(): Promise<void> {
  // The origin bar: one segment against the browser's whole grant. A
  // browser that will not say reads honestly ("usage private") rather
  // than guessing zeros.
  const estimate = await estimateStorage();
  const $originUsage = $('#localOriginUsage');
  const $originBar = $('#localOriginBar');
  if (estimate && estimate.quota > 0) {
    $originUsage.text(`${formatBytes(estimate.usage)} of ${formatBytes(estimate.quota)}`);
    $originBar
      .empty()
      .append(
        `<span class="storage-seg seg-standard" style="width:${Math.min(
          100,
          (estimate.usage / estimate.quota) * 100,
        )}%" aria-hidden="true"></span>`,
      );
    $originBar.attr(
      'aria-label',
      `Device storage: ${formatBytes(estimate.usage)} of ${formatBytes(estimate.quota)} used`,
    );
  } else {
    $originUsage.text('Usage private in this browser');
    $originBar.empty().removeAttr('aria-label');
  }

  // The source rows: describe() decides presence. One container, rebuilt
  // per refresh — the row for a source that emptied itself disappears.
  const $rows = $('#localSourceRows').empty();
  for (const source of sources.values()) {
    let description: string | null = null;
    try {
      description = await source.describe();
    } catch {
      description = null; // a flaky source reads as "not held"
    }
    if (!description) continue;

    const group = $('<div class="storage-group local-usage-row"></div>');
    group.attr('data-local-source', source.id);
    const head = $('<div class="storage-group-head"></div>');
    head.append($('<span class="storage-group-name"></span>').text(source.label));
    const right = $('<span class="storage-group-head-right"></span>');
    right.append($('<span class="storage-group-usage"></span>').text(description));
    const clearButton = $(
      '<button type="button" class="pref-action-btn local-usage-clear">Clear</button>',
    );
    clearButton.attr('data-local-clear', source.id);
    clearButton.attr('aria-label', `Clear ${source.label}`);
    right.append(clearButton);
    head.append(right);
    group.append(head);
    $rows.append(group);
  }

  // The card's summary names what the grant holds.
  $('#localDeviceHint').text(
    'This browser\u2019s storage — notes, attachments and downloaded extras share one grant.',
  );
}

/**
 * The clear gesture, delegated once on the document — the rows rebuild
 * on every refresh, so a per-row listener would leak. First tap arms
 * the button (the label turns the question), the second commits and
 * the card re-reads: a cleared source's row disappears, the origin bar
 * updates.
 */
function wireClearGesture(): void {
  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest<HTMLButtonElement>('[data-local-clear]');
    if (!button) return;
    const source = sources.get(button.dataset.localClear ?? '');
    if (!source) return;
    if (confirm.tap(source.id, button, 'Clear?')) {
      void source.clear().then(() => refreshLocalUsage());
    }
  });
}

/** Test hook — drop every registration and binding. The document-level
 *  clear gesture stays wired once it ever was (a page never unwires
 *  it); only the modal binding resets with the modal's own markup. */
export function resetLocalUsageForTests(): void {
  sources.clear();
  registerLocalUsageSource(engineModelSource);
  bound = false;
}
