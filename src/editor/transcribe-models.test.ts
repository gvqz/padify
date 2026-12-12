import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TRANSCRIBE_MODEL,
  TRANSCRIBE_MODELS,
  formatTranscribeSizeHint,
  isTranscribeModelKey,
  migrateTranscribeModelKey,
  modelKeyOfRepo,
  transcribeModelAvailable,
  type TranscribeModel,
} from './transcribe-models';

describe('the transcribe engine registry', () => {
  it('carries the four-rung ladder, in ladder order', () => {
    expect(Object.keys(TRANSCRIBE_MODELS)).toEqual(['quick', 'standard', 'accurate', 'max']);
  });

  it('every rung is a multilingual whisper conversion (never an .en fork)', () => {
    for (const model of Object.values(TRANSCRIBE_MODELS)) {
      expect(model.repo).toMatch(/^onnx-community\/whisper-(tiny|base|small|large-v3-turbo)$/);
      expect(model.repo.endsWith('.en')).toBe(false);
    }
  });

  it('the sizes are honest and ascending down the ladder', () => {
    const rungs = Object.values(TRANSCRIBE_MODELS) as TranscribeModel[];
    expect(rungs.map((rung) => rung.sizeHintMb)).toEqual([42, 77, 250, 1600]);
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

  it('exactly one rung is WebGPU-only — the max rung; the CPU rungs stay wasm', () => {
    expect(TRANSCRIBE_MODELS.max.device).toBe('webgpu');
    for (const key of ['quick', 'standard', 'accurate'] as const) {
      expect(TRANSCRIBE_MODELS[key].device).toBe('wasm');
    }
  });

  it('the key guard answers only registry keys', () => {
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
    expect(migrateTranscribeModelKey('accurate')).toBe('accurate');
    expect(migrateTranscribeModelKey('quick')).toBe('quick');
    expect(migrateTranscribeModelKey('nonsense')).toBe(DEFAULT_TRANSCRIBE_MODEL);
    expect(migrateTranscribeModelKey(null)).toBe(DEFAULT_TRANSCRIBE_MODEL);
  });

  it('a record’s repo id maps back to its rung; foreign ids degrade to the default', () => {
    expect(modelKeyOfRepo('onnx-community/whisper-tiny')).toBe('quick');
    expect(modelKeyOfRepo('onnx-community/whisper-base')).toBe('standard');
    expect(modelKeyOfRepo('onnx-community/whisper-small')).toBe('accurate');
    expect(modelKeyOfRepo('onnx-community/whisper-large-v3-turbo')).toBe('max');
    expect(modelKeyOfRepo('onnx-community/whisper-medium')).toBe(DEFAULT_TRANSCRIBE_MODEL);
  });
});

describe('engine availability — the WebGPU gate', () => {
  it('wasm rungs run everywhere', () => {
    const noGpu = { available: () => false };
    expect(transcribeModelAvailable('quick', noGpu)).toBe(true);
    expect(transcribeModelAvailable('standard', noGpu)).toBe(true);
    expect(transcribeModelAvailable('accurate', noGpu)).toBe(true);
  });

  it('the max rung rides the gpu probe — absent gpu means honestly unavailable', () => {
    expect(transcribeModelAvailable('max', { available: () => true })).toBe(true);
    expect(transcribeModelAvailable('max', { available: () => false })).toBe(false);
  });

  it('the gb rung speaks gb — the chooser never squints at 1600 MB', () => {
    expect(formatTranscribeSizeHint(42)).toBe('~42 MB');
    expect(formatTranscribeSizeHint(250)).toBe('~250 MB');
    expect(formatTranscribeSizeHint(1600)).toBe('~1.6 GB');
  });
});
