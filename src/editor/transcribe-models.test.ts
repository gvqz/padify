/**
 * The transcription tier registry, pinned: two multilingual engines, the
 * Fast default, honest sizes (the accurate tier never undersells its
 * download), dtype configs inside the runtime's vocabulary, and the
 * guards that keep foreign keys and foreign repos out.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TRANSCRIBE_MODEL,
  TRANSCRIBE_MODELS,
  isTranscribeModelKey,
  modelKeyOfRepo,
} from './transcribe-models';

describe('the transcribe tier registry', () => {
  it('carries exactly two tiers — the shipped default and the opt-in', () => {
    expect(Object.keys(TRANSCRIBE_MODELS).sort()).toEqual(['accurate', 'fast']);
    expect(DEFAULT_TRANSCRIBE_MODEL).toBe('fast');
  });

  it('both tiers are multilingual whisper conversions (never the .en forks)', () => {
    for (const model of Object.values(TRANSCRIBE_MODELS)) {
      expect(model.repo).toMatch(/^onnx-community\/whisper-/);
      expect(model.repo).not.toContain('.en');
    }
  });

  it('the accurate tier is the big one, and never undersells the download', () => {
    expect(TRANSCRIBE_MODELS.accurate.sizeHintMb).toBeGreaterThan(
      TRANSCRIBE_MODELS.fast.sizeHintMb * 2,
    );
    for (const model of Object.values(TRANSCRIBE_MODELS)) {
      expect(model.sizeHintMb).toBeGreaterThan(0);
      expect(model.blurb.length).toBeGreaterThan(0);
    }
  });

  it('the dtype configs stay inside the runtime vocabulary', () => {
    const VALID = new Set(['auto', 'q8', 'int8', 'uint8', 'q4', 'q4f16', 'bnb4', 'fp16', 'fp32']);
    for (const model of Object.values(TRANSCRIBE_MODELS)) {
      const dtypes = typeof model.dtype === 'string' ? [model.dtype] : Object.values(model.dtype);
      for (const dtype of dtypes) {
        expect(VALID.has(dtype)).toBe(true);
      }
    }
    // Fast rides the plain q8 the feature shipped with.
    expect(TRANSCRIBE_MODELS.fast.dtype).toBe('q8');
    // Accurate is the honest all-q8: the Hub's q4 decoder is LARGER than
    // its q8 (233 MB vs 157 MB), so the mixed-quantization shortcut is a
    // trap at whisper-small's size.
    expect(TRANSCRIBE_MODELS.accurate.dtype).toEqual({
      encoder_model: 'q8',
      decoder_model_merged: 'q8',
    });
  });

  it('the key guard answers only registry keys', () => {
    expect(isTranscribeModelKey('fast')).toBe(true);
    expect(isTranscribeModelKey('accurate')).toBe(true);
    expect(isTranscribeModelKey('huge')).toBe(false);
    expect(isTranscribeModelKey(null)).toBe(false);
    expect(isTranscribeModelKey(undefined)).toBe(false);
  });

  it('a record\u2019s repo id maps back to its tier; foreign ids degrade to the default', () => {
    expect(modelKeyOfRepo('onnx-community/whisper-base')).toBe('fast');
    expect(modelKeyOfRepo('onnx-community/whisper-small')).toBe('accurate');
    expect(modelKeyOfRepo('onnx-community/whisper-large-v3-turbo')).toBe('fast');
    expect(modelKeyOfRepo('some/future-engine')).toBe('fast');
  });
});
