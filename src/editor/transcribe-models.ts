/**
 * Transcription — the model registry.
 *
 * The 2026-12 overhaul of the shipped two-tier build (issue #174's
 * feature, the owner's rework ask of 2026-12-12): the engine choice is
 * a LADDER of four on-device Whisper conversions, every rung measured
 * from the Hub, every rung working on the hardware it declares. The
 * choice is made ONCE (the first Transcribe click's chooser) and lives
 * in Settings afterwards — the registry's keys are the vocabulary the
 * setting, the chooser and the worker all speak.
 *
 *  • quick    — onnx-community/whisper-tiny, q8, ~42 MB one-time
 *               download, WASM CPU. The smallest honest engine: every
 *               browser, every device, the download of a few photos.
 *  • standard — onnx-community/whisper-base, q8, ~77 MB, WASM CPU.
 *               The default the feature shipped with (its old key was
 *               'fast' — migrated on read): the size/accuracy balance
 *               that made it the default is unchanged.
 *  • accurate — onnx-community/whisper-small, q8, ~250 MB, WASM CPU.
 *               The old opt-in second tier, kept verbatim: better
 *               grammar, punctuation and noisy-audio behavior at
 *               2-3x the inference time.
 *  • max      — onnx-community/whisper-large-v3-turbo, WebGPU ONLY
 *               (fp16 encoder + q4 decoder — the configuration the
 *               onnx-community's own WebGPU demo runs, measured
 *               ~1.6 GB one-time download). The flagship: 809M
 *               parameters of Whisper large-v3 with a 4-layer decoder
 *               — near-large accuracy at a fraction of the speed cost
 *               ON THE GPU. On the CPU it would be a brick, so the
 *               rung refuses to offer itself where navigator.gpu is
 *               absent instead of downloading a gigabyte to fail.
 *
 * The measured sizes (Hub listings, 2026-12-12): tiny q8 10.1+30.7,
 * base q8 23.2+53.7, small q8 92.3+156.8, turbo fp16 1274.3+334.1 MB.
 * The q4 trap the 2026-12-03 review caught still holds — whisper
 * decoders at q8 are SMALLER than their q4 (blockwise 4-bit pays for
 * itself only on bigger models), so the CPU rungs stay all-q8.
 *
 * WHAT WAS CONSIDERED AND DECLINED (the research the rework asked for):
 *  • distil-whisper (distil-small.en, 326 MB q8) — English-only
 *    weights; a notes app with a multilingual default must never
 *    silently degrade for the one language it happens to serve best,
 *    and at 326 MB it is heavier than the multilingual small rung it
 *    would sit beside. Declined 2026-12-03, still declined.
 *  • Voxtral-Mini-3B-2507 — a GB-scale 3B audio-LLM; the memory rent
 *    alone is wrong for a notepad's sidecar feature, and its pipeline
 *    is a chat transcription API rather than the streaming ASR seam
 *    this worker is built around.
 *  • NVIDIA Parakeet TDT 0.6B (v2/v3) — genuinely fast and accurate,
 *    but its NeMo TDT architecture is not convertible to the
 *    seq2seq ONNX graph Transformers.js speaks (upstream issue #1310:
 *    no ONNX path, custom runtime only). Cannot run here at any size.
 *  • whisper-medium — 769M params on WASM CPU with a 32-layer
 *    decoder: strictly dominated by large-v3-turbo (fewer decoder
 *    layers, better training) and by whisper-small on price. Dead rung.
 *
 * The dtype vocabulary mirrors Transformers.js's own; the registry
 * type-checks without dragging the library into main-thread modules.
 */

export type TranscribeModelKey = 'browser' | 'quick' | 'standard' | 'accurate' | 'max';

/**
 * The legacy keys the setting may still carry — the shipped build's
 * vocabulary. 'fast' was rebadged 'standard' (same repo, same dtype);
 * 'accurate' kept its name. Migrate on read; never write the old ones.
 */
const LEGACY_MODEL_KEYS: Partial<Record<string, TranscribeModelKey>> = {
  fast: 'standard',
  accurate: 'accurate',
};

/** The quantization vocabularies Transformers.js accepts — mirrored here
 *  so the registry type-checks without dragging the library into modules
 *  the main thread loads. */
export type TranscribeDtype =
  'auto' | 'q8' | 'int8' | 'uint8' | 'q4' | 'q4f16' | 'bnb4' | 'fp16' | 'fp32';

/** The inference backend a rung declares — the worker builds its pipeline
 *  with this device; 'webgpu' rungs refuse to run where the API or GPU
 *  adapter is absent rather than falling back to a CPU crawl nobody asked
 *  for, and 'browser' runs on the main thread via the Web Speech API. */
export type TranscribeDevice = 'browser' | 'wasm' | 'webgpu';

/** One engine the transcription pipeline can run. */
export interface TranscribeModel {
  /** The settings/chooser key. */
  key: TranscribeModelKey;
  /** The Hugging Face repo id (or built-in browser marker) recorded alongside transcripts. */
  repo: string;
  /** The Transformers.js dtype config — per-component for mixed quantizations. */
  dtype:
    TranscribeDtype | { encoder_model: TranscribeDtype; decoder_model_merged: TranscribeDtype };
  /** The runtime target — browser speech, WASM CPU, or WebGPU. */
  device: TranscribeDevice;
  /** The settings/chooser radio label. */
  label: string;
  /** The pre-download size hint, in MB (0 = built-in, no download). */
  sizeHintMb: number;
  /** One line the chooser shows under the label. */
  blurb: string;
}

export const TRANSCRIBE_MODELS: Record<TranscribeModelKey, TranscribeModel> = {
  browser: {
    key: 'browser',
    repo: 'browser/speech-recognition',
    dtype: 'auto',
    device: 'browser',
    label: 'Browser',
    sizeHintMb: 0,
    blurb: "No download — uses your browser's built-in speech recognition.",
  },
  quick: {
    key: 'quick',
    repo: 'onnx-community/whisper-tiny',
    dtype: 'q8',
    device: 'wasm',
    label: 'Quick',
    sizeHintMb: 42,
    blurb: 'Multilingual, ~42 MB — the smallest on-device Whisper.',
  },
  standard: {
    key: 'standard',
    repo: 'onnx-community/whisper-base',
    dtype: 'q8',
    device: 'wasm',
    label: 'Standard',
    sizeHintMb: 77,
    blurb: 'Multilingual, ~77 MB — the balanced default.',
  },
  accurate: {
    key: 'accurate',
    repo: 'onnx-community/whisper-small',
    dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    device: 'wasm',
    label: 'Accurate',
    sizeHintMb: 250,
    blurb: 'Better punctuation and noisy audio — a much bigger download.',
  },
  max: {
    key: 'max',
    repo: 'onnx-community/whisper-large-v3-turbo',
    dtype: { encoder_model: 'fp16', decoder_model_merged: 'q4' },
    device: 'webgpu',
    label: 'Max',
    sizeHintMb: 1600,
    blurb: 'Whisper large-v3-turbo on WebGPU — ~1.6 GB, needs a capable GPU.',
  },
};

/** The registry's default engine. */
export const DEFAULT_TRANSCRIBE_MODEL: TranscribeModelKey = 'standard';

/** A key the registry actually knows (guards the settings string and the
 *  worker's input). Legacy 'fast' is NOT a registry key — migrate first. */
export function isTranscribeModelKey(value: unknown): value is TranscribeModelKey {
  return (
    typeof value === 'string' &&
    value in TRANSCRIBE_MODELS &&
    Object.prototype.hasOwnProperty.call(TRANSCRIBE_MODELS, value)
  );
}

/**
 * Any stored engine name → the registry key it means. The legacy 'fast'
 * migrates to 'standard'; anything else unknown degrades to the default.
 * This is the one translation point — every read of the setting walks it.
 */
export function migrateTranscribeModelKey(value: unknown): TranscribeModelKey {
  if (isTranscribeModelKey(value)) {
    return value;
  }
  if (typeof value === 'string' && value in LEGACY_MODEL_KEYS) {
    return LEGACY_MODEL_KEYS[value] ?? DEFAULT_TRANSCRIBE_MODEL;
  }
  return DEFAULT_TRANSCRIBE_MODEL;
}

/** The repo id a record names → the registry key it came from (unknown ids
 *  degrade to the default — a foreign transcript still renders, its tag
 *  simply names its repo verbatim). */
export function modelKeyOfRepo(repo: string): TranscribeModelKey {
  for (const model of Object.values(TRANSCRIBE_MODELS)) {
    if (model.repo === repo) {
      return model.key;
    }
  }
  return DEFAULT_TRANSCRIBE_MODEL;
}

/** Cached result of `navigator.gpu.requestAdapter()` so Max disables itself
 *  when `navigator.gpu` exists on a browser with no usable GPU adapter. */
let cachedWebgpuAdapter: boolean | null = null;
let webgpuAdapterProbe: Promise<boolean> | null = null;

/** True when this browser exposes Web Speech API speech recognition. */
export function browserSpeechAvailable(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  const w = window as unknown as {
    SpeechRecognition?: unknown;
    webkitSpeechRecognition?: unknown;
  };
  return Boolean(w.SpeechRecognition ?? w.webkitSpeechRecognition);
}

/** True when this browser can run the given engine — consulted by the chooser,
 *  the settings list, and the run path alike so all three agree. */
export function transcribeModelAvailable(
  model: TranscribeModelKey,
  probes: { available?: () => boolean; speechAvailable?: () => boolean } = {},
): boolean {
  const spec = TRANSCRIBE_MODELS[model];
  if (!spec) {
    return false;
  }
  if (spec.device === 'browser') {
    return (probes.speechAvailable ?? browserSpeechAvailable)();
  }
  if (spec.device === 'webgpu') {
    return (probes.available ?? webgpuAvailable)();
  }
  return true;
}

/** Whether this environment exposes WebGPU (and if probed, has a usable adapter). */
export function webgpuAvailable(): boolean {
  if (cachedWebgpuAdapter !== null) {
    return cachedWebgpuAdapter;
  }
  return (
    typeof navigator !== 'undefined' && typeof (navigator as { gpu?: unknown }).gpu !== 'undefined'
  );
}

/** Probes `navigator.gpu.requestAdapter()` once and caches whether a real
 *  WebGPU GPU adapter exists (many Linux/VM/headless browsers expose
 *  `navigator.gpu` with zero adapters). */
export async function probeWebgpuAdapter(): Promise<boolean> {
  if (cachedWebgpuAdapter !== null) {
    return cachedWebgpuAdapter;
  }
  const gpu =
    typeof navigator !== 'undefined'
      ? (navigator as { gpu?: { requestAdapter?: () => Promise<unknown> } }).gpu
      : undefined;
  if (!gpu || typeof gpu.requestAdapter !== 'function') {
    cachedWebgpuAdapter = false;
    return false;
  }
  if (!webgpuAdapterProbe) {
    webgpuAdapterProbe = gpu
      .requestAdapter()
      .then((adapter) => {
        cachedWebgpuAdapter = Boolean(adapter);
        return cachedWebgpuAdapter;
      })
      .catch(() => {
        cachedWebgpuAdapter = false;
        return false;
      });
  }
  return webgpuAdapterProbe;
}

/** Short human reason when an engine cannot run in the current browser. */
export function transcribeModelUnavailableReason(model: TranscribeModelKey): string {
  const spec = TRANSCRIBE_MODELS[model];
  if (!spec) {
    return 'this engine is unknown';
  }
  if (spec.device === 'browser') {
    return "this browser doesn't support built-in speech recognition";
  }
  if (spec.device === 'webgpu') {
    if (
      cachedWebgpuAdapter === false &&
      typeof navigator !== 'undefined' &&
      typeof (navigator as { gpu?: unknown }).gpu !== 'undefined'
    ) {
      return 'no WebGPU adapter is available here';
    }
    return "this browser doesn't have WebGPU";
  }
  return 'unavailable';
}

/** The test seam for resetting the cached WebGPU adapter probe. */
export function resetTranscribeModelProbesForTests(cachedGpu: boolean | null = null): void {
  cachedWebgpuAdapter = cachedGpu;
  webgpuAdapterProbe = null;
}

/** The chooser's size copy: 0 is built-in ("No download"), MB reads as MB,
 *  the gigabyte rung says GB — "~1.6 GB" is honest, "~1600 MB" is a squint. */
export function formatTranscribeSizeHint(sizeHintMb: number): string {
  if (sizeHintMb <= 0) {
    return 'No download';
  }
  if (sizeHintMb >= 1000) {
    return `~${(sizeHintMb / 1000).toFixed(1).replace(/\.0$/, '')} GB`;
  }
  return `~${sizeHintMb} MB`;
}
