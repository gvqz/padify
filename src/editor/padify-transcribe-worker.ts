/**
 * Padify's transcription worker — the WASM side of voice-note
 * transcription (see voice-transcribe.ts for the orchestrator that owns
 * this file's lifecycle).
 *
 * THE SHAPE. Transformers.js runs the quantized Whisper model
 * (onnx-community/whisper-base — multilingual, q8, ~77 MB downloaded
 * once, cached by the browser's Cache Storage) entirely on-device: the
 * recording's bytes never leave the user's machine. This worker is the
 * ONLY place in the app that compiles WebAssembly, and the build gives
 * its chunk the one CSP that admits it — scripts/build-headers.mjs finds
 * this file by the WORKER_MARKER below and pins
 * `script-src 'self' 'wasm-unsafe-eval'` onto exactly this chunk, so the
 * page's own policy never loosens.
 *
 * THE CONTRACT. Two commands in, three kinds of events out:
 *   → {type:'load', ortDir}      load (and cache) the pipeline;
 *     ← {type:'status', phase:'loading', progress}   0..100 or null;
 *     ← {type:'status', phase:'ready'};
 *   → {type:'transcribe', id, pcm}   16 kHz mono Float32 PCM (transferred);
 *     ← {type:'status', phase:'transcribing', id};
 *     ← {type:'result', id, text}        the model's plain text ('' = silence);
 *     ← {type:'status', phase:'error', id?, message}  every failure says why.
 *
 * THE RENT. The model stays resident once loaded — a second transcription
 * of any recording is warm — which is the cost the user opted into with
 * the first click.
 */

import { env, pipeline } from '@huggingface/transformers';

/** The build's content-key for this chunk (see build-headers.mjs). */
export const WORKER_MARKER = 'padify-transcribe-worker:v1';

/** The one model, pinned: multilingual base, q8 quantization on WASM. */
const MODEL_ID = 'onnx-community/whisper-base';
const MODEL_DTYPE = 'q8' as const;

/** Whisper's native window and the overlap the pipeline stitches with. */
const CHUNK_LENGTH_S = 30;
const STRIDE_LENGTH_S = 5;

/** The structural shape of this scope — no WebWorker lib in the app's
 *  tsconfig, the DOM-lib build types `self` as Window. */
interface WorkerScope {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown): void;
}

type IncomingMessage =
  { type: 'load'; ortDir: string } | { type: 'transcribe'; id: string; pcm: Float32Array };

type ProgressShape = { status?: string; progress?: number; file?: string };

const scope = self as unknown as WorkerScope;

/**
 * The engine, typed structurally: the library's own pipeline() union is
 * too complex for tsc (TS2590 across every pipeline flavor) and the app
 * needs exactly two calls of it. One load, one transcribe — nothing else
 * of the engine's surface exists here.
 */
type AsrInstance = (
  audio: Float32Array,
  options?: { chunk_length_s?: number; stride_length_s?: number },
) => Promise<{ text?: string } | Array<{ text?: string }>>;

type AsrFactory = (
  task: 'automatic-speech-recognition',
  model: string,
  options: {
    dtype: 'q8';
    device: 'wasm';
    progress_callback?: (progress: unknown) => void;
  },
) => Promise<AsrInstance>;

/** One honest error line — the raw cause rides along for the panel. */
function errorMessage(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `The model could not run — ${detail}`;
}

let asr: AsrInstance | null = null;

scope.onmessage = (event: MessageEvent) => {
  const message = event.data as IncomingMessage;

  if (message.type === 'load') {
    void (async () => {
      try {
        // The self-hosted ORT runtime (vendor/ort/, same origin — the
        // glue .mjs imports under script-src 'self', the .wasm binary
        // fetches under connect-src 'self'). Empty string = the default
        // CDN, which nothing in this app's policy admits — the build
        // always provides the directory.
        const wasm = env.backends.onnx?.wasm;
        if (message.ortDir && wasm) {
          wasm.wasmPaths = message.ortDir;
        }
        // Models come from the Hugging Face hub over https: (the worker's
        // connect-src) and land in the browser's Cache Storage — the
        // one-time download is opt-in and offline after it.
        env.allowLocalModels = false;
        env.useBrowserCache = true;

        const createAsr = pipeline as unknown as AsrFactory;
        asr = await createAsr('automatic-speech-recognition', MODEL_ID, {
          dtype: MODEL_DTYPE,
          device: 'wasm',
          progress_callback: (progress: unknown) => {
            const info = progress as ProgressShape;
            if (info.status === 'progress' && typeof info.progress === 'number') {
              scope.postMessage({
                type: 'status',
                phase: 'loading',
                progress: info.progress,
                file: info.file,
              });
            }
          },
        });
        scope.postMessage({ type: 'status', phase: 'ready', marker: WORKER_MARKER });
      } catch (error) {
        scope.postMessage({ type: 'status', phase: 'error', message: errorMessage(error) });
      }
    })();
    return;
  }

  if (message.type === 'transcribe') {
    void (async () => {
      if (!asr) {
        scope.postMessage({
          type: 'status',
          phase: 'error',
          id: message.id,
          message: 'The transcription engine was not ready — try again.',
        });
        return;
      }
      scope.postMessage({ type: 'status', phase: 'transcribing', id: message.id });
      try {
        const output = await asr(message.pcm, {
          chunk_length_s: CHUNK_LENGTH_S,
          stride_length_s: STRIDE_LENGTH_S,
        });
        const text = Array.isArray(output) ? (output[0]?.text ?? '') : (output?.text ?? '');
        scope.postMessage({ type: 'result', id: message.id, text: text.trim() });
      } catch (error) {
        scope.postMessage({
          type: 'status',
          phase: 'error',
          id: message.id,
          message: errorMessage(error),
        });
      }
    })();
  }
};
