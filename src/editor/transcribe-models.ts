/**
 * Transcription — the model registry.
 *
 * The upgrade the owner asked for (the 2026-12-03 review of the shipped
 * whisper-base build): accuracy within the SAME setup — the same worker,
 * the same self-hosted ORT runtime, the same Hub-source weights, the same
 * sidecar — by giving the engine a second engine to be. Two tiers, both
 * multilingual Whisper conversions run on-device:
 *
 *  • fast     — onnx-community/whisper-base, q8 (~77 MB one-time download).
 *               The default: the size the feature shipped with, runs on
 *               WASM CPU in every browser.
 *  • accurate — onnx-community/whisper-small, q8 (~250 MB one-time
 *               download). A 244M-parameter model where base is 74M:
 *               noticeably better grammar, punctuation and noisy-audio
 *               behavior, at roughly 2-3x the inference time. MEASURED
 *               sizes from the Hub listing (2026-12-03): the encoder
 *               quantized is 92.3 MB, the merged decoder quantized is
 *               157 MB — and the q4 decoder is LARGER than its q8 (233 MB
 *               vs 157 MB; 4-bit blockwise pays for itself only on bigger
 *               models), so the "mixed quantization" shortcut some
 *               upgrade notes describe is a trap at this size. The
 *               honest tier is all-q8.
 *
 * Moonshine was considered and declined: its weights are English-only
 * (the -ja/-ko forks aside), and this app's multilingual default must
 * never silently degrade for the one language it happens to serve best.
 *
 * The choice rides an explicit user pick — the card's chooser panel on
 * first use, remembered through the settings choke point afterwards —
 * never an automatic 250 MB download.
 */

export type TranscribeModelKey = 'fast' | 'accurate';

/** The quantization vocabularies Transformers.js accepts — mirrored here
 *  so the registry type-checks without dragging the library into modules
 *  the main thread loads. */
export type TranscribeDtype =
  'auto' | 'q8' | 'int8' | 'uint8' | 'q4' | 'q4f16' | 'bnb4' | 'fp16' | 'fp32';

/** One engine the transcription worker can load. */
export interface TranscribeModel {
  /** The settings/chooser key. */
  key: TranscribeModelKey;
  /** The Hugging Face repo id the worker downloads from. */
  repo: string;
  /** The Transformers.js dtype config — per-component for mixed quantizations. */
  dtype:
    TranscribeDtype | { encoder_model: TranscribeDtype; decoder_model_merged: TranscribeDtype };
  /** The chooser's radio label. */
  label: string;
  /** The pre-download size hint, in MB (the real count streams during it). */
  sizeHintMb: number;
  /** One line the chooser shows under the label. */
  blurb: string;
}

export const TRANSCRIBE_MODELS: Record<TranscribeModelKey, TranscribeModel> = {
  fast: {
    key: 'fast',
    repo: 'onnx-community/whisper-base',
    dtype: 'q8',
    label: 'Fast',
    sizeHintMb: 77,
    blurb: 'Multilingual, quick to download, runs everywhere.',
  },
  accurate: {
    key: 'accurate',
    repo: 'onnx-community/whisper-small',
    dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    label: 'Accurate',
    sizeHintMb: 250,
    blurb: 'Better punctuation and noisy audio — a much bigger download.',
  },
};

/** The registry's default engine. */
export const DEFAULT_TRANSCRIBE_MODEL: TranscribeModelKey = 'fast';

/** A key the registry actually knows (guards the settings string and the worker's input). */
export function isTranscribeModelKey(value: unknown): value is TranscribeModelKey {
  return value === 'fast' || value === 'accurate';
}

/** The repo id a record names → the registry key it came from (unknown ids degrade to the default). */
export function modelKeyOfRepo(repo: string): TranscribeModelKey {
  for (const model of Object.values(TRANSCRIBE_MODELS)) {
    if (model.repo === repo) {
      return model.key;
    }
  }
  return DEFAULT_TRANSCRIBE_MODEL;
}
