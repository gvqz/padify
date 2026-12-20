import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeSetting, setSetting } from '../state/settings';
import { resetTranscribeModelProbesForTests } from '../editor/transcribe-models';
import { initTranscribePreferences, resetTranscribePreferencesForTests } from './transcribe-prefs';

function mountVoiceSettingsDom(): void {
  document.body.innerHTML = `
    <select id="transcribeModel"></select>
    <p id="transcribeModelHint"></p>
  `;
}

describe('initTranscribePreferences', () => {
  beforeEach(() => {
    localStorage.clear();
    resetTranscribeModelProbesForTests(null);
    removeSetting('userChosenTranscribeModel');
    mountVoiceSettingsDom();
    initTranscribePreferences();
  });

  afterEach(() => {
    resetTranscribePreferencesForTests();
    resetTranscribeModelProbesForTests(null);
    removeSetting('userChosenTranscribeModel');
    localStorage.clear();
    document.body.innerHTML = '';
    delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
  });

  it('syncs #transcribeModel and its hint when userChosenTranscribeModel changes or resets', () => {
    const select = document.getElementById('transcribeModel') as HTMLSelectElement;
    const hint = document.getElementById('transcribeModelHint') as HTMLElement;

    expect(select.value).toBe('standard');
    expect([...select.options].map((opt) => opt.value)).toEqual([
      'browser',
      'quick',
      'standard',
      'accurate',
      'max',
    ]);

    // Simulating the voice card's first-run chooser setting the model.
    setSetting('userChosenTranscribeModel', 'accurate');
    expect(select.value).toBe('accurate');
    expect(hint.textContent).toContain('Better punctuation and noisy audio');

    // Selecting the built-in browser engine when supported updates the hint without model cache wording.
    (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition = function () {};
    resetTranscribePreferencesForTests();
    mountVoiceSettingsDom();
    initTranscribePreferences();
    setSetting('userChosenTranscribeModel', 'browser');
    expect((document.getElementById('transcribeModel') as HTMLSelectElement).value).toBe('browser');
    expect((document.getElementById('transcribeModelHint') as HTMLElement).textContent).toContain(
      'built-in speech recognition',
    );

    // Simulating Settings -> Reset Preferences removing the setting.
    removeSetting('userChosenTranscribeModel');
    expect((document.getElementById('transcribeModel') as HTMLSelectElement).value).toBe(
      'standard',
    );
    expect((document.getElementById('transcribeModelHint') as HTMLElement).textContent).toContain(
      'balanced speed and accuracy',
    );
  });
});
