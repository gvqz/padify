/**
 * Transcription preferences — the Settings face of the engine choice.
 *
 * The choose-once contract's second half: the card's chooser is the ONE
 * time the user picks an engine; THIS pane is the anytime way to change
 * it. It is a thin DOM-only wiring over the settings choke point (like
 * settings-nav.ts — no editor state, no feature imports beyond the
 * registry): the select's options ARE the registry, the remembered pick
 * restores on open, and every change writes the setting that every
 * Transcribe click reads.
 *
 * Honesty rules, same as the chooser: a rung this browser cannot run
 * (the WebGPU rung without WebGPU) sits DISABLED in the list with its
 * reason spelled in its option text — never silently missing — and if
 * the remembered pick is one of those (a setting carried from another
 * browser), the select falls back to the default and the hint says why.
 */

import {
  DEFAULT_TRANSCRIBE_MODEL,
  TRANSCRIBE_MODELS,
  formatTranscribeSizeHint,
  migrateTranscribeModelKey,
  probeWebgpuAdapter,
  transcribeModelAvailable,
  transcribeModelUnavailableReason,
  type TranscribeModelKey,
} from '../editor/transcribe-models';
import { getSetting, onChangeSetting, setSetting } from '../state/settings';

/** The setting the choice rides (settings.ts owns the key's spelling). */
const TRANSCRIBE_MODEL_SETTING = 'userChosenTranscribeModel';

/** Guard so the wiring lands exactly once (boot's DOM-only pass). */
let initialized = false;
let unsubscribeSetting: (() => void) | null = null;

/** The select's option copy — the honest size rides with the name. */
function optionLabel(key: TranscribeModelKey): string {
  const model = TRANSCRIBE_MODELS[key];
  return `${model.label} · ${formatTranscribeSizeHint(model.sizeHintMb)}`;
}

function unavailableOptionText(key: TranscribeModelKey): string {
  const suffix =
    TRANSCRIBE_MODELS[key].device === 'browser' ? 'not supported here' : 'needs WebGPU';
  return `${optionLabel(key)} — ${suffix}`;
}

export function initTranscribePreferences(): void {
  if (initialized) {
    return;
  }
  const select = document.getElementById('transcribeModel') as HTMLSelectElement | null;
  const hint = document.getElementById('transcribeModelHint');
  if (!select) {
    // The markup contract (boot's assertMarkupContract) fails loudly if
    // the preferences partial is missing entirely; landing here without
    // the select means the partial lost the Voice pane — stay inert
    // rather than half-wired.
    return;
  }
  initialized = true;

  // The registry IS the list — one option per rung, in ladder order.
  const options = new Map<TranscribeModelKey, HTMLOptionElement>();
  for (const model of Object.values(TRANSCRIBE_MODELS)) {
    const option = document.createElement('option');
    option.value = model.key;
    const available = transcribeModelAvailable(model.key);
    option.textContent = available ? optionLabel(model.key) : unavailableOptionText(model.key);
    option.disabled = !available;
    options.set(model.key, option);
    select.append(option);
  }

  const paintHint = (): void => {
    if (!hint) {
      return;
    }
    const key = select.value as TranscribeModelKey;
    const model = TRANSCRIBE_MODELS[key];
    if (!model) {
      return;
    }
    const chosenHere = migrateTranscribeModelKey(getSetting(TRANSCRIBE_MODEL_SETTING));
    if (!transcribeModelAvailable(model.key)) {
      hint.textContent = `The ${model.label} engine isn't available here — ${transcribeModelUnavailableReason(model.key)}. Runs that ask for it will offer a re-pick instead.`;
    } else if (model.device === 'browser') {
      hint.textContent = `${model.blurb} Uses your browser's speech engine with no files to download.`;
    } else {
      hint.textContent = `${model.blurb} Runs entirely on this device — the audio never leaves your browser. The files download once, on first use.`;
    }
    if (!transcribeModelAvailable(chosenHere) && chosenHere !== DEFAULT_TRANSCRIBE_MODEL) {
      hint.textContent = `Your last pick (${TRANSCRIBE_MODELS[chosenHere].label}) isn't available here (${transcribeModelUnavailableReason(chosenHere)}) — showing the default instead. ${hint.textContent}`;
    }
  };

  const syncFromSetting = (): void => {
    const rememberedNow = migrateTranscribeModelKey(getSetting(TRANSCRIBE_MODEL_SETTING));
    select.value = transcribeModelAvailable(rememberedNow)
      ? rememberedNow
      : DEFAULT_TRANSCRIBE_MODEL;
    paintHint();
  };

  syncFromSetting();

  select.addEventListener('change', () => {
    const key = select.value as TranscribeModelKey;
    if (!TRANSCRIBE_MODELS[key]) {
      return; // a value the registry doesn't know is a markup bug — refuse it
    }
    setSetting(TRANSCRIBE_MODEL_SETTING, key);
    paintHint();
  });

  unsubscribeSetting = onChangeSetting(TRANSCRIBE_MODEL_SETTING, () => {
    syncFromSetting();
  });

  void probeWebgpuAdapter().then((hasGpu) => {
    if (hasGpu || !select.isConnected) {
      return;
    }
    const maxOption = options.get('max');
    if (maxOption) {
      maxOption.disabled = true;
      maxOption.textContent = unavailableOptionText('max');
    }
    syncFromSetting();
  });
}

/** Test seam: clears the guard and empties the list a test filled. */
export function resetTranscribePreferencesForTests(): void {
  unsubscribeSetting?.();
  unsubscribeSetting = null;
  initialized = false;
  const select = document.getElementById('transcribeModel') as HTMLSelectElement | null;
  if (select) {
    select.textContent = '';
  }
}
