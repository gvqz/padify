import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_TRANSCRIBE_MODEL,
  TRANSCRIBE_MODELS,
  browserSpeechAvailable,
  formatTranscribeSizeHint,
  isTranscribeModelKey,
  migrateTranscribeModelKey,
  modelKeyOfRepo,
  probeWebgpuAdapter,
  resetTranscribeModelProbesForTests,
  transcribeModelAvailable,
  transcribeModelUnavailableReason,
  type TranscribeModel,
} from './transcribe-models';

afterEach(() => {
  resetTranscribeModelProbesForTests(null);
  delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
});

describe('the transcribe engine registry', () => {
  it('carries the five-rung ladder, in ladder order', () => {
    expect(Object.keys(TRANSCRIBE_MODELS)).toEqual([
      'browser',
      'quick',
      'standard',
      'accurate',
      'max',
    ]);
  });

  it('every whisper rung is a multilingual conversion (never an .en fork)', () => {
    for (const model of Object.values(TRANSCRIBE_MODELS)) {
      if (model.key === 'browser') {
        expect(model.repo).toBe('browser/speech-recognition');
        continue;
      }
      expect(model.repo).toMatch(/^onnx-community\/whisper-(tiny|base|small|large-v3-turbo)$/);
      expect(model.repo.endsWith('.en')).toBe(false);
    }
  });

  it('the sizes are honest and ascending down the ladder', () => {
    const rungs = Object.values(TRANSCRIBE_MODELS) as TranscribeModel[];
    expect(rungs.map((rung) => rung.sizeHintMb)).toEqual([0, 42, 77, 250, 1600]);
    for (let i = 1; i < rungs.length; i += 1) {
      expect(rungs[i]!.sizeHintMb).toBeGreaterThan(rungs[i - 1]!.sizeHintMb);
    }
  });

  it('the shipped default is the standard rung (the old fast, rebadged)', () => {
    expect(DEFAULT_TRANSCRIBE_MODEL).toBe('standard');
    expect(TRANSCRIBE_MODELS.standard.repo).toBe('onnx-community/whisper-base');
  });

  it('the dtype configs stay inside the runtime vocabulary', () => {
    const vocabulary = new Set([
      'auto',
      'q8',
      'int8',
      'uint8',
      'q4',
      'q4f16',
      'bnb4',
      'fp16',
      'fp32',
    ]);
    for (const model of Object.values(TRANSCRIBE_MODELS)) {
      const dtypes =
        typeof model.dtype === 'string'
          ? [model.dtype]
          : [model.dtype.encoder_model, model.dtype.decoder_model_merged];
      for (const dtype of dtypes) {
        expect(vocabulary.has(dtype)).toBe(true);
      }
    }
  });

  it('declares browser, wasm, and webgpu devices honestly across rungs', () => {
    expect(TRANSCRIBE_MODELS.browser.device).toBe('browser');
    expect(TRANSCRIBE_MODELS.max.device).toBe('webgpu');
    for (const key of ['quick', 'standard', 'accurate'] as const) {
      expect(TRANSCRIBE_MODELS[key].device).toBe('wasm');
    }
  });

  it('the key guard answers only registry keys', () => {
    expect(isTranscribeModelKey('browser')).toBe(true);
    expect(isTranscribeModelKey('quick')).toBe(true);
    expect(isTranscribeModelKey('standard')).toBe(true);
    expect(isTranscribeModelKey('accurate')).toBe(true);
    expect(isTranscribeModelKey('max')).toBe(true);
    expect(isTranscribeModelKey('fast')).toBe(false);
    expect(isTranscribeModelKey(null)).toBe(false);
    expect(isTranscribeModelKey('nonsense')).toBe(false);
  });

  it('the legacy fast setting migrates to standard; unknown values degrade to the default', () => {
    expect(migrateTranscribeModelKey('fast')).toBe('standard');
    expect(migrateTranscribeModelKey('browser')).toBe('browser');
    expect(migrateTranscribeModelKey('accurate')).toBe('accurate');
    expect(migrateTranscribeModelKey('quick')).toBe('quick');
    expect(migrateTranscribeModelKey('nonsense')).toBe(DEFAULT_TRANSCRIBE_MODEL);
    expect(migrateTranscribeModelKey(null)).toBe(DEFAULT_TRANSCRIBE_MODEL);
  });

  it('a record’s repo id maps back to its rung; foreign ids degrade to the default', () => {
    expect(modelKeyOfRepo('browser/speech-recognition')).toBe('browser');
    expect(modelKeyOfRepo('onnx-community/whisper-tiny')).toBe('quick');
    expect(modelKeyOfRepo('onnx-community/whisper-base')).toBe('standard');
    expect(modelKeyOfRepo('onnx-community/whisper-small')).toBe('accurate');
    expect(modelKeyOfRepo('onnx-community/whisper-large-v3-turbo')).toBe('max');
    expect(modelKeyOfRepo('onnx-community/whisper-medium')).toBe(DEFAULT_TRANSCRIBE_MODEL);
  });
});

describe('engine availability — browser speech and WebGPU gate', () => {
  it('wasm rungs run everywhere', () => {
    const none = { available: () => false, speechAvailable: () => false };
    expect(transcribeModelAvailable('quick', none)).toBe(true);
    expect(transcribeModelAvailable('standard', none)).toBe(true);
    expect(transcribeModelAvailable('accurate', none)).toBe(true);
  });

  it('the browser rung probes window.SpeechRecognition / webkitSpeechRecognition', () => {
    expect(transcribeModelAvailable('browser', { speechAvailable: () => true })).toBe(true);
    expect(transcribeModelAvailable('browser', { speechAvailable: () => false })).toBe(false);
    expect(browserSpeechAvailable()).toBe(false);
    (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition = function () {};
    expect(browserSpeechAvailable()).toBe(true);
  });

  it('the max rung rides the gpu probe — absent gpu or null adapter means honestly unavailable', async () => {
    expect(transcribeModelAvailable('max', { available: () => true })).toBe(true);
    expect(transcribeModelAvailable('max', { available: () => false })).toBe(false);

    const origDesc = Object.getOwnPropertyDescriptor(navigator, 'gpu');
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: { requestAdapter: async () => null },
    });
    try {
      expect(await probeWebgpuAdapter()).toBe(false);
      expect(transcribeModelAvailable('max')).toBe(false);
      expect(transcribeModelUnavailableReason('max')).toContain('no WebGPU adapter');
    } finally {
      if (origDesc) {
        Object.defineProperty(navigator, 'gpu', origDesc);
      } else {
        delete (navigator as unknown as { gpu?: unknown }).gpu;
      }
    }
  });

  it('formats built-in, MB, and GB size hints cleanly', () => {
    expect(formatTranscribeSizeHint(0)).toBe('No download');
    expect(formatTranscribeSizeHint(42)).toBe('~42 MB');
    expect(formatTranscribeSizeHint(250)).toBe('~250 MB');
    expect(formatTranscribeSizeHint(1600)).toBe('~1.6 GB');
  });
});
