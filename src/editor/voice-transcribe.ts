/**
 * Voice transcription — the orchestrator between the voice cards and
 * the on-device Whisper engine (padify-transcribe-worker.ts).
 *
 * THE SHAPE. Transcription is keyed by the attachment id and is fully
 * client-side: the bytes come from the local store first (the cloud pull
 * only when another device recorded them), decode to 16 kHz mono PCM on
 * the main thread (OfflineAudioContext is universal there; the worker
 * stays a pure inference engine), and ride one dedicated worker whose
 * lifecycle the module owns — created on the first "Transcribe" click,
 * kept warm so the model pays for itself, terminated on cancel.
 *
 * THE DISCIPLINES IT INHERITS:
 *  • voice-notes' single-flight rules — one transcription at a time (the
 *    engine serializes anyway; a second click is refused with an honest
 *    toast, never silently queued);
 *  • voice typing's failure contract — every refusal says what happened,
 *    nothing ever blocks the editor;
 *  • the transcript sidecar's derived-data rule (storage/transcripts.ts)
 *    — a result lands in the cache keyed by the attachment id and the UI
 *    hears about it through the phase listeners below.
 *
 * THE STUB. `window.__padifyVoiceTranscribeStub` (tests/e2e) replaces the
 * whole engine with a canned answer — the real model download has no
 * place in a CI run or a screenshot script.
 */

import { getAttachmentBytes } from '../storage/attachments';
import { putTranscript, type TranscriptRecord } from '../storage/transcripts';
import { fetchAttachment } from '../cloud/attachments';
import { getSetting } from '../state/settings';
import {
  DEFAULT_TRANSCRIBE_MODEL,
  TRANSCRIBE_MODELS,
  isTranscribeModelKey,
  migrateTranscribeModelKey,
  type TranscribeModelKey,
} from './transcribe-models';

/** The setting the choice rides — one write (the chooser's Start, the
 *  Preferences pane), every run reads (see rememberedTranscribeModel).
 *  Exported because the voice-notes surface reads it too (hasChosen —
 *  the chooser's one door) and the slop ledger flagged the literal
 *  riding twice with nothing binding the copies but spelling. */
export const TRANSCRIBE_MODEL_SETTING = 'userChosenTranscribeModel';

/** The engine every run uses when its caller does not name one: the
 *  setting (legacy names migrate, unknown values degrade to the
 *  default). The choose-once contract — a run never silently falls back
 *  to the shipped default over the user's pick. */
export function rememberedTranscribeModel(): TranscribeModelKey {
  return migrateTranscribeModelKey(getSetting(TRANSCRIBE_MODEL_SETTING));
}

/** The model the current run asked for — the record and the panel name it. */
let activeModel: TranscribeModelKey = DEFAULT_TRANSCRIBE_MODEL;

// ---------------------------------------------------------------------------
// Phases — what a voice card's transcribe chip reflects
// ---------------------------------------------------------------------------

export type TranscribePhase =
  | { state: 'idle' }
  /** The model is downloading (first opt-in) — 0..100, or null while a
   *  file's size is unknown. */
  | { state: 'loading'; progress: number | null }
  /** Inference is running; startedAt drives the honest elapsed clock. */
  | { state: 'transcribing'; startedAt: number }
  | { state: 'error'; message: string };

const phases = new Map<string, TranscribePhase>();
const listeners = new Set<(id: string) => void>();

function setPhase(id: string, phase: TranscribePhase): void {
  phases.set(id, phase);
  for (const listener of listeners) {
    listener(id);
  }
}

/** The phase one attachment's chip should render. */
export function getTranscribePhase(id: string): TranscribePhase {
  return phases.get(id) ?? { state: 'idle' };
}

/** The attachment id currently being transcribed, if any. */
export function activeTranscriptionId(): string | null {
  return activeId;
}

/** Subscribes to phase changes (the id whose phase moved). Unsubscribe returned. */
export function onTranscribePhaseChange(listener: (id: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// ---------------------------------------------------------------------------
// The worker handle — one seam, production and stubs
// ---------------------------------------------------------------------------

/** The worker's event vocabulary (see padify-transcribe-worker.ts). */
export type TranscribeWorkerEvent =
  | { type: 'status'; phase: 'loading'; progress: number | null; file?: string }
  | { type: 'status'; phase: 'ready'; model?: string }
  | { type: 'status'; phase: 'transcribing'; id: string }
  | { type: 'status'; phase: 'error'; id?: string; message: string }
  | { type: 'result'; id: string; text: string; model: string };

export interface TranscribeWorkerHandle {
  post(message: unknown): void;
  terminate(): void;
  onMessage(handler: (event: TranscribeWorkerEvent) => void): void;
  onError?: (handler: (message: string) => void) => void;
}

export interface TranscribeDeps {
  createWorker?: () => TranscribeWorkerHandle | null;
  /** Recording bytes → 16 kHz mono PCM. */
  preparePcm?: (bytes: ArrayBuffer) => Promise<Float32Array>;
  /** Built-in browser SpeechRecognition runner (main thread, AbortSignal-cancelled). */
  transcribeBrowser?: (bytes: ArrayBuffer, signal: AbortSignal) => Promise<string>;
  loadLocal?: (id: string) => Promise<ArrayBuffer | null>;
  loadRemote?: (id: string) => Promise<Blob | null>;
  storeTranscript?: (record: TranscriptRecord) => Promise<boolean>;
  now?: () => number;
}

let deps: TranscribeDeps = {};
let handle: TranscribeWorkerHandle | null = null;
let browserAbort: AbortController | null = null;
let activeId: string | null = null;
let runToken = 0;
/** The tiers whose pipeline answered its load handshake — a warm engine
 *  skips the load wait entirely (a tier switch pays its own once). */
const readyTiers = new Set<TranscribeModelKey>();

/** The self-hosted ORT runtime's directory — same origin, under the base. */
function ortRuntimeDir(): string {
  const base = import.meta.env.BASE_URL ?? '/';
  return `${base}vendor/ort/`;
}

function productionWorker(): TranscribeWorkerHandle | null {
  if (typeof Worker === 'undefined') {
    return null;
  }
  let worker: Worker;
  try {
    worker = new Worker(new URL('./padify-transcribe-worker.ts', import.meta.url), {
      type: 'module',
    });
  } catch {
    return null;
  }
  return {
    post: (message) => worker.postMessage(message),
    terminate: () => worker.terminate(),
    onMessage: (handler) => {
      worker.onmessage = (event: MessageEvent) => handler(event.data as TranscribeWorkerEvent);
    },
    onError: (handler) => {
      worker.onerror = (event: ErrorEvent) => {
        handler(event.message || 'The transcription worker crashed.');
      };
      worker.onmessageerror = () => {
        handler('The transcription worker sent an unreadable message.');
      };
    },
  };
}

// ---------------------------------------------------------------------------
// The waiters — the load promise and one transcribe promise per run
// ---------------------------------------------------------------------------

type Waiter<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
};

let loadWaiter: Waiter<void> | null = null;
let transcribeWaiter: Waiter<{ text: string; model: string }> | null = null;

function rejectAllWaiters(error: Error): void {
  loadWaiter?.reject(error);
  loadWaiter = null;
  transcribeWaiter?.reject(error);
  transcribeWaiter = null;
}

function wireWorker(handleToWire: TranscribeWorkerHandle): void {
  handleToWire.onMessage((event) => {
    if (handle !== handleToWire) {
      return;
    }
    if (event.type === 'status' && event.phase === 'loading') {
      if (activeId) {
        setPhase(activeId, { state: 'loading', progress: event.progress ?? null });
      }
      return;
    }
    if (event.type === 'status' && event.phase === 'ready') {
      readyTiers.add(isTranscribeModelKey(event.model) ? event.model : DEFAULT_TRANSCRIBE_MODEL);
      loadWaiter?.resolve();
      loadWaiter = null;
      return;
    }
    if (event.type === 'status' && event.phase === 'transcribing') {
      if (event.id) {
        setPhase(event.id, { state: 'transcribing', startedAt: (deps.now ?? Date.now)() });
      }
      return;
    }
    if (event.type === 'status' && event.phase === 'error') {
      const error = new Error(event.message);
      if (event.id && transcribeWaiter) {
        transcribeWaiter.reject(error);
        transcribeWaiter = null;
      } else {
        loadWaiter?.reject(error);
        loadWaiter = null;
      }
      return;
    }
    if (event.type === 'result') {
      transcribeWaiter?.resolve({ text: event.text, model: event.model });
      transcribeWaiter = null;
    }
  });
  handleToWire.onError?.((message) => {
    if (handle !== handleToWire) {
      return;
    }
    handle = null;
    readyTiers.clear();
    try {
      handleToWire.terminate();
    } catch {
      /* already dead — harmless */
    }
    rejectAllWaiters(new Error(message || 'The transcription engine crashed.'));
  });
}

function ensureWorker(): TranscribeWorkerHandle {
  if (handle) {
    return handle;
  }
  const next = deps.createWorker?.() ?? productionWorker();
  if (!next) {
    throw new Error("This browser can't run the transcription engine (no Web Worker support).");
  }
  handle = next;
  wireWorker(next);
  return next;
}

/**
 * The loaded engine: creates the worker on first use, posts the load
 * handshake for the requested tier and — crucially — creates its gate
 * SYNCHRONOUSLY with the post, so a 'ready' arriving on the very next
 * macrotask cannot fall between the post and the wait.
 */
function ensureLoadedWorker(model: TranscribeModelKey): {
  worker: TranscribeWorkerHandle;
  readyGate: Promise<void>;
} {
  const worker = ensureWorker();
  if (readyTiers.has(model)) {
    return { worker, readyGate: Promise.resolve() };
  }
  loadWaiter ??= promiseWaiter<void>();
  // The gate is created with the post but awaited only after the audio
  // prep — a run that fails (or a cancel) before the await would leave
  // the rejection unconsumed, so the promise pre-arms its own catch.
  // Capturing the promise here prevents losing an early rejection if
  // loadWaiter is cleared to null while audio prep is still running.
  const readyGate = loadWaiter.promise;
  readyGate.catch(() => {});
  worker.post({ type: 'load', ortDir: ortRuntimeDir(), model });
  return { worker, readyGate };
}

/** The stub the tests and e2e inject instead of the 77 MB model. */
interface TranscribeStub {
  text?: string;
  error?: string;
  /** How long the fake transcribing phase runs (ms). */
  delayMs?: number;
}

function stubConfig(): TranscribeStub | null {
  return (
    (window as unknown as { __padifyVoiceTranscribeStub?: TranscribeStub })
      .__padifyVoiceTranscribeStub ?? null
  );
}

// ---------------------------------------------------------------------------
// The run — one attachment, start to finish
// ---------------------------------------------------------------------------

function transcribingCopy(reason: 'no-bytes' | 'undecodable'): string {
  switch (reason) {
    case 'no-bytes':
      return "The recording isn't on this device yet — it may still be syncing. Try again once it's downloaded.";
    case 'undecodable':
      return "This recording's audio couldn't be decoded for transcription.";
  }
}

/**
 * Starts transcribing one voice attachment with the given engine (the
 * remembered choice, unless the caller names one — the chooser's ONE
 * pick and the Preferences pane both write the setting). Refuses (with
 * the phase left untouched) when a transcription is already running,
 * when the engine can't start, or when the id is already mid-run.
 * Everything that CAN fail later reports through the phase listeners —
 * this call only refuses what is knowable now.
 */
export function startTranscription(
  id: string,
  model: TranscribeModelKey = rememberedTranscribeModel(),
): 'started' | 'busy' | 'unavailable' {
  if (activeId !== null) {
    return 'busy';
  }
  if (getTranscribePhase(id).state !== 'idle' && getTranscribePhase(id).state !== 'error') {
    return 'unavailable';
  }
  const token = ++runToken;
  activeId = id;
  activeModel = model;
  void runTranscription(id, token, model);
  return 'started';
}

async function runTranscription(
  id: string,
  token: number,
  model: TranscribeModelKey,
): Promise<void> {
  try {
    const stub = stubConfig();
    if (stub) {
      await runStub(id, token, stub);
      return;
    }

    if (model === 'browser') {
      setPhase(id, { state: 'loading', progress: null });
      const bytes = await resolveBytes(id);
      if (stale(token)) return;
      if (!bytes) {
        throw new Error(transcribingCopy('no-bytes'));
      }
      const controller = new AbortController();
      browserAbort = controller;
      setPhase(id, { state: 'transcribing', startedAt: (deps.now ?? Date.now)() });
      try {
        const runner = deps.transcribeBrowser ?? transcribeBytesWithBrowserSpeech;
        const text = await runner(bytes, controller.signal);
        if (stale(token)) return;
        const modelRepo = TRANSCRIBE_MODELS.browser.repo;
        const stored = await (deps.storeTranscript ?? putTranscript)({
          id,
          text: text.trim(),
          model: modelRepo,
          createdAt: (deps.now ?? Date.now)(),
        });
        if (stored) {
          cacheTranscriptSummary(id, text.trim(), modelRepo);
        } else {
          rememberSessionTranscript(id, text.trim(), modelRepo);
        }
        finishRun(id);
        return;
      } finally {
        if (browserAbort === controller) {
          browserAbort = null;
        }
      }
    }

    setPhase(id, { state: 'loading', progress: null });

    // The engine warms FIRST — its model download (the first-run cost)
    // overlaps the audio prep, and an engine that cannot start refuses
    // before a byte is decoded.
    const { worker, readyGate } = ensureLoadedWorker(model);

    const bytes = await resolveBytes(id);
    if (stale(token)) return;
    if (!bytes) {
      throw new Error(transcribingCopy('no-bytes'));
    }

    const prepare = deps.preparePcm ?? preparePcm16kMono;
    let pcm: Float32Array;
    try {
      pcm = await prepare(bytes);
    } catch {
      throw new Error(transcribingCopy('undecodable'));
    }
    if (stale(token)) return;

    await readyGate;
    if (stale(token)) return;

    setPhase(id, { state: 'transcribing', startedAt: (deps.now ?? Date.now)() });
    worker.post({ type: 'transcribe', id, pcm, model });
    const { text, model: producedBy } = await waitForResult();
    if (stale(token)) return;

    const stored = await (deps.storeTranscript ?? putTranscript)({
      id,
      text: text.trim(),
      model: producedBy,
      createdAt: (deps.now ?? Date.now)(),
    });
    if (stored) {
      cacheTranscriptSummary(id, text.trim(), producedBy);
    } else {
      // Degraded store: the transcript still stands for this session —
      // the phase goes idle and the UI serves the in-memory copy.
      rememberSessionTranscript(id, text.trim(), producedBy);
    }

    finishRun(id);
  } catch (error) {
    if (stale(token)) return;
    if (error instanceof CancelledError) {
      finishRun(id);
      return;
    }
    activeId = null;
    setPhase(id, {
      state: 'error',
      message: error instanceof Error ? error.message : 'Transcription failed.',
    });
  }
}

/** In-memory fallback when the sidecar can't write (session-scoped). */
const sessionTranscripts = new Map<string, { text: string; model: string }>();
/** Synchronous summary cache so chip paints never flash "Transcribe" before IndexedDB resolves. */
const transcriptSummaryCache = new Map<string, { text: string; model: string | null }>();
const TRANSCRIPT_CACHE_CAP = 64;

function cacheTranscriptSummary(id: string, text: string, model: string | null): void {
  if (!id) {
    return;
  }
  transcriptSummaryCache.delete(id);
  transcriptSummaryCache.set(id, { text, model });
  while (transcriptSummaryCache.size > TRANSCRIPT_CACHE_CAP) {
    const oldest = transcriptSummaryCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    transcriptSummaryCache.delete(oldest);
  }
}

/** Synchronous cache lookup for UI painting (null when not yet read). */
export function getCachedTranscriptSummary(
  id: string,
): { text: string; model: string | null } | null {
  return transcriptSummaryCache.get(id) ?? sessionTranscripts.get(id) ?? null;
}

function rememberSessionTranscript(id: string, text: string, model: string): void {
  sessionTranscripts.set(id, { text, model });
  cacheTranscriptSummary(id, text, model);
}

/**
 * The transcript for one attachment — the sidecar first, then the
 * session fallback. Resolves null when there is none (the caller renders
 * the transcribe affordance, not a transcript).
 */
export async function getTranscriptText(id: string): Promise<string | null> {
  const record = await getTranscriptRecord(id);
  return record?.text ?? null;
}

/**
 * The full record — the text AND the engine that produced it (the panel's
 * tag names it; a tier change re-runs instead of serving stale words).
 * The model is null for a session-fallback record only when the stub
 * produced it without one.
 */
export async function getTranscriptRecord(
  id: string,
): Promise<{ text: string; model: string | null } | null> {
  const { getTranscript } = await import('../storage/transcripts');
  const record = await getTranscript(id);
  if (record) {
    const summary = { text: record.text, model: record.model };
    cacheTranscriptSummary(id, summary.text, summary.model);
    return summary;
  }
  const session = sessionTranscripts.get(id);
  if (session) {
    cacheTranscriptSummary(id, session.text, session.model);
    return { text: session.text, model: session.model };
  }
  transcriptSummaryCache.delete(id);
  return null;
}

function finishRun(id: string): void {
  activeId = null;
  setPhase(id, { state: 'idle' });
}

function stale(token: number): boolean {
  return token !== runToken;
}

class CancelledError extends Error {
  constructor() {
    super('cancelled');
  }
}

async function resolveBytes(id: string): Promise<ArrayBuffer | null> {
  const loadLocal = deps.loadLocal ?? getAttachmentBytes;
  const local = await loadLocal(id);
  if (local) {
    return local;
  }
  const loadRemote = deps.loadRemote ?? fetchAttachment;
  const remote = await loadRemote(id);
  return remote ? remote.arrayBuffer() : null;
}

async function waitForResult(): Promise<{ text: string; model: string }> {
  transcribeWaiter ??= promiseWaiter<{ text: string; model: string }>();
  return transcribeWaiter.promise;
}

function promiseWaiter<T>(): Waiter<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// The audio prep — main-thread decode and resample to Whisper's diet
// ---------------------------------------------------------------------------

/**
 * Decodes any container the browser can play (the recordings are
 * WebM/Opus or MP4/AAC) down to 16 kHz mono Float32 — the exact input
 * Whisper's processor expects. OfflineAudioContext does the decode AND
 * the resample in one render; the platform's resampler is the same one
 * playback uses, so there is nothing hand-rolled to drift.
 */
export async function preparePcm16kMono(bytes: ArrayBuffer): Promise<Float32Array> {
  const Ctx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) {
    throw new Error('no AudioContext');
  }
  const decodeContext = new Ctx();
  let decoded: AudioBuffer;
  try {
    decoded = await decodeContext.decodeAudioData(bytes);
  } finally {
    void decodeContext.close().catch(() => {
      /* already closed — harmless */
    });
  }

  const targetRate = 16000;
  const frames = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const offline = new OfflineAudioContext(1, frames, targetRate);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  // A copy, not a view: the array transfers to the worker and the
  // AudioBuffer backs the original.
  return rendered.getChannelData(0).slice();
}

// ---------------------------------------------------------------------------
// Built-in browser speech recognition (Web Speech API MediaStreamTrack path)
// ---------------------------------------------------------------------------

interface BrowserRecognitionResultItem {
  readonly length: number;
  isFinal: boolean;
  [index: number]: { transcript?: string } | undefined;
}

interface BrowserRecognitionEvent extends Event {
  resultIndex: number;
  results: {
    readonly length: number;
    [index: number]: BrowserRecognitionResultItem | undefined;
  };
}

interface BrowserRecognitionErrorEvent extends Event {
  error: string;
  message?: string;
}

interface BrowserRecognitionLike extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(audioTrack?: MediaStreamTrack): void;
  stop(): void;
  abort(): void;
  onresult: ((event: BrowserRecognitionEvent) => void) | null;
  onerror: ((event: BrowserRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
}

type BrowserRecognitionCtor = new () => BrowserRecognitionLike;

function browserSpeechCtor(): BrowserRecognitionCtor | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const w = window as unknown as {
    SpeechRecognition?: BrowserRecognitionCtor;
    webkitSpeechRecognition?: BrowserRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function browserSpeechErrorMessage(code: string, lang: string): string | null {
  switch (code) {
    case 'network':
      return 'Built-in browser transcription needs an internet connection (or an offline speech pack installed in your browser).';
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Your browser refused built-in speech recognition.';
    case 'audio-capture':
      return "Built-in speech recognition couldn't read the recording's audio.";
    case 'language-not-supported':
      return `Built-in speech recognition doesn't support "${lang}".`;
    default:
      return null;
  }
}

/**
 * Feeds a saved recording silently through Web Audio (`MediaStreamDestination`)
 * into the browser's native `SpeechRecognition.start(track)` API so it
 * transcribes without downloads and without opening the live microphone.
 */
async function transcribeBytesWithBrowserSpeech(
  bytes: ArrayBuffer,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    throw new CancelledError();
  }
  const Ctor = browserSpeechCtor();
  if (!Ctor) {
    throw new Error(
      "This browser doesn't support built-in speech recognition. Pick another engine in Settings.",
    );
  }
  const Ctx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) {
    throw new Error(transcribingCopy('undecodable'));
  }

  const context = new Ctx();
  let decoded: AudioBuffer;
  try {
    decoded = await context.decodeAudioData(bytes.slice(0));
  } catch {
    void context.close().catch(() => {});
    throw new Error(transcribingCopy('undecodable'));
  }

  if (signal.aborted) {
    void context.close().catch(() => {});
    throw new CancelledError();
  }

  if (typeof context.createMediaStreamDestination !== 'function') {
    void context.close().catch(() => {});
    throw new Error(
      "This browser's built-in speech recognition can't transcribe saved audio recordings. Pick Quick or Standard in Settings.",
    );
  }

  const dest = context.createMediaStreamDestination();
  const track = dest.stream.getAudioTracks()[0];
  if (!track) {
    void context.close().catch(() => {});
    throw new Error(
      "This browser's built-in speech recognition can't transcribe saved audio recordings. Pick Quick or Standard in Settings.",
    );
  }

  // Release any live voice-typing session so browser SpeechRecognition doesn't collide.
  document.dispatchEvent(new CustomEvent('padify:voice-recording-starting'));

  const source = context.createBufferSource();
  source.buffer = decoded;
  source.connect(dest);

  const recognition = new Ctor();
  recognition.lang = navigator.language || 'en-US';
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  return new Promise<string>((resolve, reject) => {
    const finalChunks: string[] = [];
    let pendingInterim = '';
    let settled = false;
    let stopDelayTimer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (stopDelayTimer) {
        clearTimeout(stopDelayTimer);
        stopDelayTimer = null;
      }
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      signal.removeEventListener('abort', onAbort);
      source.onended = null;
      try {
        source.stop();
      } catch {
        /* already ended */
      }
      try {
        track.stop();
      } catch {
        /* already stopped */
      }
      void context.close().catch(() => {});
    };

    const settle = (err: Error | null, text = ''): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (err) {
        reject(err);
      } else {
        resolve(text);
      }
    };

    const onAbort = (): void => {
      try {
        recognition.abort();
      } catch {
        /* harmless */
      }
      settle(new CancelledError());
    };

    if (signal.aborted) {
      settle(new CancelledError());
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    recognition.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const res = event.results[i];
        const piece = res?.[0]?.transcript ?? '';
        if (res?.isFinal) {
          if (piece.trim()) {
            finalChunks.push(piece.trim());
          }
          pendingInterim = '';
        } else {
          interim += piece;
        }
      }
      if (interim.trim()) {
        pendingInterim = interim.trim();
      }
    };

    recognition.onerror = (event) => {
      if (event.error === 'no-speech' || event.error === 'aborted') {
        return;
      }
      const message =
        browserSpeechErrorMessage(event.error, recognition.lang) ??
        `Built-in speech recognition failed (${event.error}).`;
      try {
        recognition.abort();
      } catch {
        /* harmless */
      }
      settle(new Error(message));
    };

    recognition.onend = () => {
      const combined = [...finalChunks, ...(pendingInterim ? [pendingInterim] : [])]
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      settle(null, combined);
    };

    source.onended = () => {
      stopDelayTimer = setTimeout(() => {
        stopDelayTimer = null;
        try {
          recognition.stop();
        } catch {
          recognition.onend?.();
        }
      }, 200);
    };

    const budgetMs = Math.max(15_000, Math.round(decoded.duration * 1000) + 12_000);
    hardTimer = setTimeout(() => {
      try {
        recognition.stop();
      } catch {
        recognition.onend?.();
      }
    }, budgetMs);

    try {
      // Explicit track argument prevents browsers without MediaStreamTrack
      // SpeechRecognition support from silently falling back to the live mic.
      if (typeof recognition.start !== 'function') {
        throw new Error('no start');
      }
      recognition.start(track);
      void context
        .resume()
        .catch(() => {})
        .finally(() => {
          if (!settled) {
            try {
              source.start();
            } catch {
              settle(new Error(transcribingCopy('undecodable')));
            }
          }
        });
    } catch {
      try {
        recognition.abort();
      } catch {
        /* harmless */
      }
      settle(
        new Error(
          "This browser's built-in speech recognition can't transcribe saved recordings. Pick Quick or Standard in Settings.",
        ),
      );
    }
  });
}

// ---------------------------------------------------------------------------
// The stub run — tests and e2e, no model, no network
// ---------------------------------------------------------------------------

async function runStub(id: string, token: number, stub: TranscribeStub): Promise<void> {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  setPhase(id, { state: 'loading', progress: 100 });
  await wait(50);
  if (stale(token)) return;
  setPhase(id, { state: 'transcribing', startedAt: (deps.now ?? Date.now)() });
  await wait(stub.delayMs ?? 300);
  if (stale(token)) return;

  if (stub.error) {
    activeId = null;
    setPhase(id, { state: 'error', message: stub.error });
    return;
  }
  const text = stub.text ?? '';
  const model = TRANSCRIBE_MODELS[activeModel].repo;
  const stored = await (deps.storeTranscript ?? putTranscript)({
    id,
    text,
    model,
    createdAt: (deps.now ?? Date.now)(),
  });
  if (stored) {
    cacheTranscriptSummary(id, text, model);
  } else {
    rememberSessionTranscript(id, text, model);
  }
  finishRun(id);
}

// ---------------------------------------------------------------------------
// Cancel and lifecycle
// ---------------------------------------------------------------------------

/**
 * Cancels the running transcription (the chip's click while busy). The
 * worker is terminated — the model download's completed files stay in
 * the browser cache, so a restart skips everything already fetched.
 */
export function cancelTranscription(): void {
  if (activeId === null) {
    return;
  }
  runToken += 1; // every in-flight step is stale
  const id = activeId;
  activeId = null;
  readyTiers.clear();
  browserAbort?.abort();
  browserAbort = null;
  rejectAllWaiters(new CancelledError());
  try {
    handle?.terminate();
  } catch {
    /* already gone — harmless */
  }
  handle = null;
  finishRun(id);
}

/** Boot: the sidecar's orphan sweep (recordings that died keep no text). */
export function initVoiceTranscription(): void {
  void import('../storage/transcripts')
    .then(({ sweepOrphanTranscripts }) => {
      void sweepOrphanTranscripts().catch(() => {
        /* degraded store — nothing to sweep */
      });
    })
    .catch(() => {
      /* the chunk itself failed (offline boot) — the sweep is optional */
    });
}

/** The test seam — resets every module handle and injects deps. */
export function resetVoiceTranscribeForTests(next: TranscribeDeps = {}): void {
  cancelTranscription();
  // cancelTranscription returns early when no run is active — the warm
  // worker of a finished run must still die here: tests inject fresh
  // handles per case, and a leaked one would swallow every post.
  try {
    handle?.terminate();
  } catch {
    /* already gone — harmless */
  }
  handle = null;
  readyTiers.clear();
  activeModel = DEFAULT_TRANSCRIBE_MODEL;
  rejectAllWaiters(new CancelledError());
  deps = next;
  phases.clear();
  listeners.clear();
  sessionTranscripts.clear();
  transcriptSummaryCache.clear();
}
