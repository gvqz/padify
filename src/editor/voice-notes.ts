/**
 * Voice notes — the recording card on the rich note surface.
 *
 * THE SHAPE. A voice note is not a note type: the audio is an attachment
 * (the store the image pipeline built — storage/attachments.ts, the cloud
 * flush, the server's blob table), and the note carries the same tiny
 * reference every other tenant does. The stored card is exactly
 *
 *   <audio src="padify-att:<id>" data-duration="<ms>"></audio>
 *
 * admitted by the storage subset's voice vocabulary (storage-subset.ts),
 * collected by the shared ref grammar (shared/att-refs.ts — both garbage
 * collectors, the single-note envelope and the workspace envelope ride
 * it), and styled/wired by this module. THE SCOPE is the owner's call
 * (2026-11-22): capture lives on the RICH surface alone — the toolbar's
 * mic row; plain and markdown notes stay text/image as they are.
 *
 * THE LIVE ELEMENT NEVER CARRIES BYTES. The DOM's src stays the literal
 * `padify-att:` ref for the surface's whole lifetime — a blob URL would
 * fail the subset's src gate at the next absorb and silently delete the
 * card (the one catastrophic path this design closes). Playback runs on
 * a JS-owned Audio element fed from a bounded blob-URL cache; the DOM
 * element is a styled card the player drives through CSS variables.
 *
 * THE DISCIPLINES IT INHERITS:
 *  • note-images' capture contract — over-cap and degraded-store failures
 *    refuse HERE with an honest message, never poisoning the upload flush;
 *  • voice typing's session rules (voice.ts) — the mic is released the
 *    moment a session ends, switching notes ends the session, and every
 *    failure path says what happened;
 *  • math's shell pattern — decoration is a post-paint pass, idempotent,
 *    and the wrapper it builds is a tag outside the subset, so every
 *    absorb unwraps the chrome away (the sanitizer owns the vocabulary).
 */

import { $, type Q } from '../lib/q';
import { showToast } from '../ui/toast';
import { getEditorPort } from './port';
import { isRichNote } from './note-types';
import { getTabManager } from '../tabs';
import {
  activeTranscriptionId,
  cancelTranscription,
  getCachedTranscriptSummary,
  getTranscribePhase,
  getTranscriptRecord,
  getTranscriptText,
  onTranscribePhaseChange,
  rememberedTranscribeModel,
  startTranscription,
  TRANSCRIBE_MODEL_SETTING,
  type TranscribePhase,
} from './voice-transcribe';
import {
  DEFAULT_TRANSCRIBE_MODEL,
  TRANSCRIBE_MODELS,
  formatTranscribeSizeHint,
  modelKeyOfRepo,
  probeWebgpuAdapter,
  transcribeModelAvailable,
  transcribeModelUnavailableReason,
  type TranscribeModel,
  type TranscribeModelKey,
} from './transcribe-models';
import { getSetting, setSetting } from '../state/settings';
import {
  getAttachmentBlob,
  newAttachmentId,
  putAttachment,
  type AttachmentMeta,
} from '../storage/attachments';
import { fetchAttachment, notifyAttachmentLedgerChanged } from '../cloud/attachments';
import { MAX_ATTACHMENT_BYTES } from '../../shared/wire';
import { padifyAttRef } from '../../shared/att-refs';

// ---------------------------------------------------------------------------
// Capture — the recorder session
// ---------------------------------------------------------------------------

/** The mime ladder, best first: Opus/WebM everywhere it exists, MP4 for Safari. */
const RECORDER_MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'] as const;

/** The capture-side byte ceiling — the wire contract's one number. */
export const MAX_RECORDING_BYTES = MAX_ATTACHMENT_BYTES;

/**
 * The auto-stop guard. Opus voice at typical bitrates leaves minutes of
 * headroom below the 5 MB cap, but a user should never record twenty
 * minutes of talk into a discard. The stop path's own cap check stays —
 * this guard is the seatbelt in front of it.
 */
export const MAX_RECORDING_MS = 20 * 60 * 1000;

/** The minimum worth keeping — a stray click is not a recording. */
const MIN_RECORDING_MS = 300;

/** Why a recording didn't land — the toast's vocabulary. */
export type VoiceCaptureFailure =
  'unsupported' | 'no-mic' | 'mic-blocked' | 'empty' | 'too-large' | 'no-storage' | 'failed';

export type VoiceCaptureResult =
  | { ok: true; id: string; mime: string; durationMs: number }
  | { ok: false; reason: VoiceCaptureFailure };

/**
 * The pluggable recorder seam (tests inject; production wraps
 * MediaRecorder). The adapter owns the native event wiring so handlers
 * here never touch browser event types. `stop()` resolves after the
 * encoder has delivered its final chunk — without a timeslice, everything
 * arrives at stop, so assembling before that resolution reads an empty
 * take.
 */
export interface VoiceRecorderLike {
  start(): void;
  stop(): Promise<void>;
  pause?(): void;
  resume?(): void;
  onData(handler: (chunk: Blob) => void): void;
  onError(handler: () => void): void;
}

export type VoiceRecorderFactory = (mime: string, stream: MediaStream) => VoiceRecorderLike;

/** The pluggable mic (tests inject; production is getUserMedia). */
export type MicOpener = () => Promise<MediaStream>;

/** The pluggable store write (tests inject a spy). */
export type AttachmentStore = (
  meta: Omit<AttachmentMeta, 'uploaded' | 'createdAt'>,
  blob: Blob,
) => Promise<boolean>;

export interface VoiceCaptureDeps {
  openMic?: MicOpener;
  createRecorder?: VoiceRecorderFactory;
  store?: AttachmentStore;
  now?: () => number;
  onFatalError?: (reason: VoiceCaptureFailure) => void;
}

/** The first mime this browser can actually encode, or null. */
export function pickRecorderMime(): string | null {
  if (typeof MediaRecorder === 'undefined') {
    return null;
  }
  for (const mime of RECORDER_MIMES) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    } catch {
      // A browser that throws on isTypeSupported simply loses this rung.
    }
  }
  return null;
}

/** The store meta's mime: the base type only — parameters (`;codecs=…`)
 *  fail the wire's mime pattern and would land as octet-stream lies. */
function baseMime(mime: string): string {
  return (mime.split(';', 1)[0] ?? '').trim().toLowerCase() || 'audio/webm';
}

/**
 * One recording session. `stop()` assembles, caps and stores the take
 * (resolving with the stored card's coordinates), `cancel()` throws the
 * take away, `onLevel` drives the live wave. The mic stream is torn down
 * on every exit — recording-per-session teardown is privacy-correct
 * behavior the old app got right.
 */
export interface VoiceCaptureSession {
  /** Elapsed recording time in ms excluding paused time. */
  elapsedMs(): number;
  /** Whether the session is currently paused. */
  isPaused(): boolean;
  /** Pauses recording and freezes elapsed time. */
  pause(): void;
  /** Resumes recording after a pause. */
  resume(): void;
  /** Fires with the mic's instantaneous level, 0..1.
   *  Never fires when the platform gives no analyser — the wave rests. */
  onLevel(callback: ((level: number) => void) | null): void;
  stop(): Promise<VoiceCaptureResult>;
  cancel(): void;
}

/**
 * A capture start: the session, or the reason the mic never opened.
 * Result-object, not an exception — every caller renders the reason.
 */
export type VoiceCaptureStart =
  { started: true; session: VoiceCaptureSession } | { started: false; reason: VoiceCaptureFailure };

/**
 * Opens the mic and starts recording. Every failure path releases the
 * stream before returning, so a blocked mic never leaks a capture track.
 */
export async function startVoiceCapture(deps: VoiceCaptureDeps = {}): Promise<VoiceCaptureStart> {
  const picked = pickRecorderMime();
  if (picked === null) {
    return { started: false, reason: 'unsupported' };
  }
  // The narrowed alias — closures below (endSession) run after this line,
  // but the type checker wants the non-null fact spelled out for them.
  const mime: string = picked;
  const openMic = deps.openMic ?? (() => navigator.mediaDevices.getUserMedia({ audio: true }));
  const now = deps.now ?? (() => performance.now());

  let stream: MediaStream;
  try {
    stream = await openMic();
  } catch (error) {
    return { started: false, reason: fromMicError(error) };
  }

  let recorder: VoiceRecorderLike;
  try {
    recorder = (deps.createRecorder ?? defaultRecorderFactory)(mime, stream);
  } catch {
    releaseStream(stream);
    return { started: false, reason: 'failed' };
  }

  const chunks: Blob[] = [];
  const startedAt = now();
  let pausedAt: number | null = null;
  let pausedAccumMs = 0;
  let levelCallback: ((level: number) => void) | null = null;
  let levelTimer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let levelRelease: (() => void) | null = null;

  const activeElapsedMs = (): number => {
    if (stopped) {
      return 0;
    }
    const endPoint = pausedAt ?? now();
    return Math.max(0, endPoint - startedAt - pausedAccumMs);
  };

  recorder.onData((chunk) => {
    if (chunk && chunk.size > 0) {
      chunks.push(chunk);
    }
  });
  // A mid-take device error (the track ended — mic yanked by the OS or
  // another app): end the session honestly rather than sit on a dead mic.
  recorder.onError(() => {
    void endSession('failed').then((result) => {
      if (!result.ok) {
        deps.onFatalError?.(result.reason);
      }
    });
  });

  try {
    recorder.start();
  } catch {
    releaseStream(stream);
    return { started: false, reason: 'failed' };
  }

  // The live wave: sample the track through an analyser when the platform
  // offers one (AudioContext is absent in jsdom — the wave rests there).
  const levelReader = createLevelReader(stream);
  if (levelReader) {
    levelRelease = levelReader.release;
    levelTimer = setInterval(() => {
      if (levelCallback && !stopped && pausedAt === null) {
        levelCallback(levelReader.read());
      }
    }, 50);
  }

  function releaseStream(live: MediaStream): void {
    for (const track of live.getTracks()) {
      track.stop();
    }
  }

  function cleanup(): void {
    stopped = true;
    pausedAt = null;
    if (levelTimer) {
      clearInterval(levelTimer);
      levelTimer = null;
    }
    levelRelease?.();
    releaseStream(stream);
  }

  /**
   * The one exit: the encoder's final chunk, then teardown, then either
   * the override verdict (a device error) or the full assemble → cap →
   * store path.
   */
  async function endSession(override?: VoiceCaptureFailure): Promise<VoiceCaptureResult> {
    if (stopped) {
      return { ok: false, reason: override ?? 'failed' };
    }
    const durationMs = activeElapsedMs();

    if (override) {
      cleanup();
      return { ok: false, reason: override };
    }
    // Everything the take holds arrives with the stop — ask first, tear
    // down second (a released stream mid-encode could truncate the tail).
    try {
      await recorder.stop();
    } catch {
      // keep whatever already arrived
    }
    cleanup();

    if (durationMs < MIN_RECORDING_MS || chunks.length === 0) {
      return { ok: false, reason: 'empty' };
    }

    const blob = new Blob(chunks, { type: mime });
    if (blob.size > MAX_RECORDING_BYTES) {
      return { ok: false, reason: 'too-large' };
    }

    const store = deps.store ?? putAttachment;
    const id = newAttachmentId();
    const stored = await store(
      { id, name: voiceRecordingName(), mime: baseMime(mime), size: blob.size },
      blob,
    );
    if (!stored) {
      return { ok: false, reason: 'no-storage' };
    }
    // The pending upload joins the ledger's picture immediately — the
    // chip's count is honest even offline, exactly like a captured image.
    notifyAttachmentLedgerChanged();
    return { ok: true, id, mime: baseMime(mime), durationMs: Math.round(durationMs) };
  }

  function fromMicError(error: unknown): VoiceCaptureFailure {
    const name = error instanceof DOMException ? error.name : '';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      return 'mic-blocked';
    }
    if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      return 'no-mic';
    }
    return 'failed';
  }

  return {
    started: true,
    session: {
      elapsedMs: activeElapsedMs,
      isPaused: () => pausedAt !== null,
      pause: () => {
        if (stopped || pausedAt !== null) {
          return;
        }
        try {
          recorder.pause?.();
        } catch {
          return;
        }
        pausedAt = now();
        levelCallback?.(0);
      },
      resume: () => {
        if (stopped || pausedAt === null) {
          return;
        }
        try {
          recorder.resume?.();
        } catch {
          return;
        }
        pausedAccumMs += Math.max(0, now() - pausedAt);
        pausedAt = null;
      },
      onLevel(callback) {
        levelCallback = callback;
      },
      stop: () => endSession(),
      cancel: () => {
        // The take is thrown away — the encoder's stop runs unawaited (its
        // chunk lands in the discarded buffer) and the mic goes now.
        try {
          void recorder.stop();
        } catch {
          /* already stopped — harmless */
        }
        cleanup();
        chunks.length = 0;
      },
    },
  };
}

function defaultRecorderFactory(mime: string, stream: MediaStream): VoiceRecorderLike {
  const recorder = new MediaRecorder(stream, { mimeType: mime });
  return {
    start: () => recorder.start(),
    pause: () => {
      if (recorder.state === 'recording') {
        recorder.pause();
      }
    },
    resume: () => {
      if (recorder.state === 'paused') {
        recorder.resume();
      }
    },
    stop: () =>
      new Promise<void>((resolve) => {
        // Guard against a wedged encoder never firing `onstop`.
        let done = false;
        const finish = (): void => {
          if (done) {
            return;
          }
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 4_000);
        // The spec's order: stop() → dataavailable (the tail chunk) →
        // stop event. Resolving on the stop event means the chunk the
        // handler collected is already in.
        recorder.onstop = finish;
        try {
          if (recorder.state === 'inactive') {
            finish();
            return;
          }
          recorder.stop();
        } catch {
          finish(); // already stopped — keep whatever arrived
        }
      }),
    onData: (handler) => {
      recorder.ondataavailable = (event) => handler(event.data);
    },
    onError: (handler) => {
      recorder.onerror = () => handler();
    },
  };
}

/** The live mic level, sampled through an analyser (null when none). */
function createLevelReader(stream: MediaStream): { read(): number; release(): void } | null {
  try {
    const Ctx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) {
      return null;
    }
    const context = new Ctx();
    void context.resume().catch(() => {
      /* browser may still unlock on the next tick */
    });
    const source = context.createMediaStreamSource(stream);
    const node = context.createAnalyser();
    node.fftSize = 256;
    node.smoothingTimeConstant = 0.6;
    source.connect(node);
    const buffer = new Uint8Array(node.fftSize);
    let smoothed = 0;
    return {
      read: () => {
        if (context.state === 'suspended') {
          void context.resume().catch(() => {});
        }
        node.getByteTimeDomainData(buffer);
        let peak = 0;
        let sumSq = 0;
        for (let i = 0; i < buffer.length; i += 1) {
          const sample = (buffer[i]! - 128) / 128;
          const abs = Math.abs(sample);
          if (abs > peak) {
            peak = abs;
          }
          sumSq += sample * sample;
        }
        const rms = Math.sqrt(sumSq / buffer.length);
        const linear = Math.min(1, rms * 4.5 + peak * 1.4);
        const target = linear > 0.01 ? Math.pow(linear, 0.65) : 0;
        smoothed =
          target > smoothed ? smoothed * 0.25 + target * 0.75 : smoothed * 0.68 + target * 0.32;
        return smoothed;
      },
      release: () => {
        try {
          source.disconnect();
          void context.close();
        } catch {
          /* already closed — harmless */
        }
      },
    };
  } catch {
    return null;
  }
}

/** The stored attachment's name — the one a download or the store UI shows. */
export function voiceRecordingName(at: Date = new Date()): string {
  const when = at
    .toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    })
    .replace(/\s+/g, ' ')
    .trim();
  return `Voice recording — ${when}`;
}

/** The toast copy for a capture refusal — honest about the why. */
export function voiceFailureMessage(reason: VoiceCaptureFailure): string {
  switch (reason) {
    case 'unsupported':
      return "Voice recording isn't supported in this browser.";
    case 'mic-blocked':
      return 'Microphone access is blocked. Allow it in your browser settings and try again.';
    case 'no-mic':
      return 'No microphone was found on this device.';
    case 'empty':
      return 'Nothing was recorded — the take was too short to keep.';
    case 'too-large':
      return `That recording is too long — voice notes are capped at ${Math.round(MAX_RECORDING_BYTES / 1_000_000)} MB.`;
    case 'no-storage':
      return "This device can't store recordings (no IndexedDB) — the take was not kept.";
    case 'failed':
      return 'The recording failed. Try again.';
  }
}

// ---------------------------------------------------------------------------
// Playback — the bounded blob-URL cache and the one-at-a-time player
// ---------------------------------------------------------------------------

/** The loader seams (tests inject; production reads store then cloud). */
export interface VoicePlaybackDeps {
  loadLocal?: (id: string) => Promise<Blob | null>;
  loadRemote?: (id: string) => Promise<Blob | null>;
  createUrl?: (blob: Blob) => string;
  revokeUrl?: (url: string) => void;
}

/**
 * How many recordings' bytes may sit in blob URLs at once. Recordings are
 * megabytes, the rich surface is one element that repaints freely, and
 * nothing here revokes per paint — an LRU keeps the worst case bounded.
 */
export const VOICE_URL_CACHE_LIMIT = 8;

/**
 * The bounded blob-URL store behind the player: get() refreshes recency,
 * put() revokes the evicted, drop() forgets one. Exported for the test
 * suite; the app reaches it only through the module's resolve path.
 */
export class VoiceUrlCache {
  private entries = new Map<string, string>();

  constructor(
    private readonly createUrl: (blob: Blob) => string,
    private readonly revokeUrl: (url: string) => void,
  ) {}

  get(id: string): string | undefined {
    const url = this.entries.get(id);
    if (url !== undefined) {
      // Refresh recency: re-inserting moves the key to the Map's tail.
      this.entries.delete(id);
      this.entries.set(id, url);
    }
    return url;
  }

  put(id: string, blob: Blob): string {
    this.drop(id);
    const url = this.createUrl(blob);
    this.entries.set(id, url);
    while (this.entries.size > VOICE_URL_CACHE_LIMIT) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined || oldest === id) {
        break;
      }
      this.drop(oldest);
    }
    return url;
  }

  drop(id: string): void {
    const url = this.entries.get(id);
    if (url !== undefined) {
      this.entries.delete(id);
      this.revokeUrl(url);
    }
  }
}

interface ActiveVoicePlayer {
  /** The live wrapper (figure.padify-voice) — the chrome's parent. */
  wrapper: HTMLElement;
  id: string;
  audio: HTMLAudioElement;
  durationMs: number;
  wave: HTMLElement | null;
  time: HTMLElement | null;
  playBtn: HTMLButtonElement | null;
}

/** The DI seams and the caches they feed — module state by design: the
 *  rich surface is a single element that outlives every note. */
let playbackDeps: VoicePlaybackDeps = {};
let urlCache: VoiceUrlCache | null = null;
let activeVoicePlayer: ActiveVoicePlayer | null = null;

/** Session-scoped playback speed cycled from the card's speed toggle. */
const PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const;
let playbackRate: (typeof PLAYBACK_RATES)[number] = 1;

/** Paused playhead positions (ms) keyed by attachment id — bounded LRU. */
const pausedPositions = new Map<string, number>();
const PAUSED_POSITIONS_CAP = 32;

function rememberPausedPosition(id: string, positionMs: number): void {
  if (!id || positionMs <= 0) {
    pausedPositions.delete(id);
    return;
  }
  pausedPositions.delete(id);
  pausedPositions.set(id, positionMs);
  while (pausedPositions.size > PAUSED_POSITIONS_CAP) {
    const oldest = pausedPositions.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    pausedPositions.delete(oldest);
  }
}

function formatPlaybackRate(rate: number): string {
  return `${rate}×`;
}

function cyclePlaybackRate(): number {
  const index = PLAYBACK_RATES.indexOf(playbackRate);
  const next = PLAYBACK_RATES[(index + 1) % PLAYBACK_RATES.length] ?? 1;
  playbackRate = next;
  if (activeVoicePlayer) {
    activeVoicePlayer.audio.playbackRate = playbackRate;
  }
  document.querySelectorAll<HTMLButtonElement>('#note .padify-voice-speed').forEach((btn) => {
    btn.textContent = formatPlaybackRate(playbackRate);
    btn.setAttribute('aria-label', `Playback speed ${formatPlaybackRate(playbackRate)}`);
  });
  return playbackRate;
}

function cache(): VoiceUrlCache {
  if (!urlCache) {
    urlCache = new VoiceUrlCache(
      (blob) => playbackDeps.createUrl?.(blob) ?? URL.createObjectURL(blob),
      (url) => playbackDeps.revokeUrl?.(url) ?? URL.revokeObjectURL(url),
    );
  }
  return urlCache;
}

/** The ms → m:ss clock the card and the recording bar share. */
export function formatVoiceClock(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Elapsed clock using floor (no early jump ahead or overshoot past total). */
function formatElapsedClock(ms: number, totalMs: number): string {
  const clamped = totalMs > 0 ? Math.min(totalMs, Math.max(0, ms)) : Math.max(0, ms);
  const totalSeconds = Math.floor(clamped / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** The card's stored duration (the capture wrote it; 0 when absent). */
function readCardDurationMs(element: HTMLElement): number {
  const raw = Number(element.getAttribute('data-duration'));
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function cardTotalDurationMs(wrapper: HTMLElement, audio?: HTMLAudioElement): number {
  const card = wrapper.querySelector<HTMLElement>('audio[src^="padify-att:"]');
  const stored = card ? readCardDurationMs(card) : 0;
  if (stored > 0) {
    return stored;
  }
  if (audio && Number.isFinite(audio.duration) && audio.duration > 0) {
    return Math.round(audio.duration * 1000);
  }
  return 0;
}

function paintCardPosition(
  wrapper: HTMLElement,
  positionMs: number,
  totalMs: number,
  wave: HTMLElement | null = wrapper.querySelector<HTMLElement>('.padify-voice-wave'),
  time: HTMLElement | null = wrapper.querySelector<HTMLElement>('.padify-voice-time'),
): void {
  const clamped =
    totalMs > 0 ? Math.min(totalMs, Math.max(0, positionMs)) : Math.max(0, positionMs);
  const fraction = totalMs > 0 ? Math.min(1, clamped / totalMs) : 0;
  paintWaveProgress(wave, fraction);
  if (time) {
    if (totalMs > 0) {
      time.textContent = `${formatElapsedClock(clamped, totalMs)} / ${formatVoiceClock(totalMs)}`;
    } else if (clamped > 0) {
      time.textContent = `${formatElapsedClock(clamped, 0)} / …`;
    } else {
      time.textContent = 'voice note';
    }
  }
}

function syncPlayButtonState(wrapper: HTMLElement, playing: boolean): void {
  const btn = wrapper.querySelector<HTMLElement>('.padify-voice-btn');
  if (btn) {
    btn.setAttribute('aria-label', playing ? 'Pause voice note' : 'Play voice note');
    btn.setAttribute('aria-pressed', String(playing));
  }
}

/**
 * Playback parked for the next paint — the state a repaint interrupts.
 * The surface's paint replaces the whole note DOM on every model-made
 * edit (a toolbar format, an undo, a paste). A disconnected card PARKS
 * its position and the next decoration pass RESUMES it from there.
 */
interface ParkedVoicePlayback {
  id: string;
  positionMs: number;
  durationMs: number;
}

let parkedPlayback: ParkedVoicePlayback | null = null;
let playbackAttemptToken = 0;

/**
 * Pauses the currently playing card in place, preserving its playhead and
 * timestamp so clicking play resumes where the user left off.
 */
function pauseVoicePlayback(): void {
  playbackAttemptToken += 1;
  parkedPlayback = null;
  if (!activeVoicePlayer) {
    return;
  }
  const { wrapper, id, audio, durationMs, wave, time } = activeVoicePlayer;
  activeVoicePlayer = null;
  const total =
    durationMs > 0
      ? durationMs
      : Number.isFinite(audio.duration) && audio.duration > 0
        ? Math.round(audio.duration * 1000)
        : 0;
  const positionMs = Math.max(0, audio.currentTime * 1000);
  if (id && positionMs > 200 && (total <= 0 || positionMs < total - 250)) {
    rememberPausedPosition(id, positionMs);
  } else {
    pausedPositions.delete(id);
  }
  audio.pause();
  // removeAttribute + load, never src = '' (COR-11): the empty string
  // IS a URL — the page's own — and the element starts fetching the
  // document as media (an error event and a wasted request per
  // teardown). The spec's reset is removing the attribute and loading.
  audio.removeAttribute('src');
  audio.load();
  if (wrapper.isConnected) {
    wrapper.classList.remove('voice-playing');
    wrapper.classList.toggle('voice-paused', pausedPositions.has(id));
    syncPlayButtonState(wrapper, false);
    paintCardPosition(wrapper, pausedPositions.get(id) ?? 0, total, wave, time);
  }
}

/**
 * Stops the playing recording, if any — and any parked one with it: this
 * is the full reset exit (a note switch, another card starting, end of
 * track, or test reset).
 */
export function stopVoicePlayback(): void {
  playbackAttemptToken += 1;
  parkedPlayback = null;
  if (!activeVoicePlayer) {
    return;
  }
  const { wrapper, id, audio, durationMs, wave, time } = activeVoicePlayer;
  activeVoicePlayer = null;
  pausedPositions.delete(id);
  const total =
    durationMs > 0
      ? durationMs
      : Number.isFinite(audio.duration) && audio.duration > 0
        ? Math.round(audio.duration * 1000)
        : 0;
  audio.pause();
  // removeAttribute + load, never src = '' (COR-11): the empty string
  // IS a URL — the page's own — and the element starts fetching the
  // document as media (an error event and a wasted request per
  // teardown). The spec's reset is removing the attribute and loading.
  audio.removeAttribute('src');
  audio.load();
  if (wrapper.isConnected) {
    wrapper.classList.remove('voice-playing', 'voice-paused');
    syncPlayButtonState(wrapper, false);
    paintWaveProgress(wave, 0);
    if (time) {
      time.textContent = total > 0 ? `0:00 / ${formatVoiceClock(total)}` : 'voice note';
    }
  }
}

/**
 * Parks the playing recording for the next paint: captures position and
 * tears down the detached Audio element cleanly so no resource leaks.
 */
function parkVoicePlayback(): void {
  const player = activeVoicePlayer;
  if (!player) {
    return;
  }
  const id = player.id;
  if (id) {
    parkedPlayback = {
      id,
      positionMs: Math.max(0, player.audio.currentTime * 1000),
      durationMs: player.durationMs,
    };
  }
  player.audio.pause();
  // removeAttribute + load, never src = '' (COR-11): the empty string
  // IS a URL — the page's own — and the element starts fetching the
  // document as media (an error event and a wasted request per
  // teardown). The spec's reset is removing the attribute and loading.
  player.audio.removeAttribute('src');
  player.audio.load();
  activeVoicePlayer = null;
  player.wrapper.classList.remove('voice-playing');
  syncPlayButtonState(player.wrapper, false);
}

/** Seeks one card to a fraction (0..1) — live when playing, stored when idle/paused. */
function seekVoiceCard(wrapper: HTMLElement, fraction: number): void {
  const clampedFraction = Math.max(0, Math.min(1, fraction));
  const card = wrapper.querySelector<HTMLElement>('audio[src^="padify-att:"]');
  const id = card ? transcriptIdOf(card) : '';
  const total = cardTotalDurationMs(
    wrapper,
    activeVoicePlayer?.wrapper === wrapper ? activeVoicePlayer.audio : undefined,
  );
  if (total <= 0) {
    return;
  }
  const targetMs = clampedFraction * total;
  if (activeVoicePlayer?.wrapper === wrapper) {
    try {
      activeVoicePlayer.audio.currentTime = targetMs / 1000;
    } catch {
      /* ignore seek refusal before metadata */
    }
    paintCardPosition(wrapper, targetMs, total, activeVoicePlayer.wave, activeVoicePlayer.time);
    return;
  }
  if (id) {
    rememberPausedPosition(id, targetMs);
    wrapper.classList.toggle('voice-paused', targetMs > 0);
  }
  paintCardPosition(wrapper, targetMs, total);
}

async function resolveVoiceBlob(id: string): Promise<Blob | null> {
  const loadLocal = playbackDeps.loadLocal ?? getAttachmentBlob;
  const loadRemote = playbackDeps.loadRemote ?? fetchAttachment;
  const local = await loadLocal(id);
  const blob = local ?? (await loadRemote(id));
  if (!blob) {
    return null;
  }
  if (!local) {
    try {
      await putAttachment(
        {
          id,
          name: `${id}.audio`,
          mime: blob.type.toLowerCase().startsWith('audio/')
            ? baseMime(blob.type)
            : blob.type || 'application/octet-stream',
          size: blob.size,
        },
        blob,
      );
    } catch {
      // A degraded store still gets this session's playback.
    }
  }
  return blob;
}

async function resolveVoiceUrl(id: string): Promise<string | null> {
  const cached = cache().get(id);
  if (cached !== undefined) {
    return cached;
  }
  const blob = await resolveVoiceBlob(id);
  if (!blob) {
    return null;
  }
  return cache().put(id, blob);
}

/** The file extension a stored recording's mime deserves — Safari
 *  records audio/mp4 (an .m4a, not the .webm every download used to
 *  claim), Firefox writes audio/ogg. The store's mime rides the blob
 *  itself, so the name follows the bytes. */
function mimeExtension(mime: string): string {
  const base = baseMime(mime);
  if (base === 'audio/mp4' || base === 'audio/aac') {
    return '.m4a';
  }
  if (base === 'audio/ogg') {
    return '.ogg';
  }
  return '.webm';
}

async function downloadVoiceRecording(id: string): Promise<void> {
  try {
    // The blob, not just the URL: the download name follows the stored
    // mime (the Appendix-B slop entry — Safari's mp4 takes went out
    // wearing a .webm name). The playback cache still answers the URL;
    // the download path is one-shot, so its object URL is its own.
    const blob = await resolveVoiceBlob(id);
    if (!blob) {
      showToast('The recording is not available to download yet.');
      return;
    }
    const url = playbackDeps.createUrl?.(blob) ?? URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `voice-note-${id.slice(0, 8)}${mimeExtension(blob.type)}`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    if (playbackDeps.revokeUrl) {
      playbackDeps.revokeUrl(url);
    } else {
      URL.revokeObjectURL(url);
    }
  } catch {
    showToast('Could not download this recording.');
  }
}

/**
 * Starts (or resumes from pause) playback for one card. Only one recording
 * plays at a time — starting another resets the previous.
 */
async function toggleVoiceCardPlayback(wrapper: HTMLElement): Promise<void> {
  const card = wrapper.querySelector('audio[src^="padify-att:"]');
  const ref = card?.getAttribute('src') ?? '';
  const id = ref.startsWith('padify-att:') ? ref.slice('padify-att:'.length) : '';
  if (!id) {
    return;
  }
  if (activeVoicePlayer?.wrapper === wrapper) {
    pauseVoicePlayback();
    return;
  }
  const resumeAtMs = pausedPositions.get(id) ?? 0;
  stopVoicePlayback();
  const attemptToken = playbackAttemptToken;

  let url: string | null;
  try {
    url = await resolveVoiceUrl(id);
  } catch {
    url = null;
  }
  // A newer click/stop or a repaint during the fetch supersedes this play.
  if (attemptToken !== playbackAttemptToken || !wrapper.isConnected) {
    return;
  }
  if (!url) {
    wrapper.setAttribute('data-padify-missing', '');
    const time = wrapper.querySelector<HTMLElement>('.padify-voice-time');
    if (time) {
      time.textContent = 'unavailable';
    }
    return;
  }
  wrapper.removeAttribute('data-padify-missing');

  await startVoicePlayer(wrapper, card as HTMLElement, url, resumeAtMs);
}

/**
 * Wires and starts the one active player for a card — the shared engine
 * of the toggle click, resume from pause, and post-repaint resume.
 */
async function startVoicePlayer(
  wrapper: HTMLElement,
  card: HTMLElement,
  url: string,
  startAtMs = 0,
): Promise<void> {
  if (activeVoicePlayer) {
    stopVoicePlayback();
  }
  const id = transcriptIdOf(card);
  const playerAudio = new Audio(url);
  playerAudio.playbackRate = playbackRate;
  let pendingStartSec = startAtMs > 0 ? startAtMs / 1000 : 0;
  if (pendingStartSec > 0) {
    try {
      playerAudio.currentTime = pendingStartSec;
      if (Math.abs(playerAudio.currentTime - pendingStartSec) < 0.05) {
        pendingStartSec = 0;
      }
    } catch {
      // Metadata isn't ready yet — apply once loadedmetadata fires.
    }
  }
  const wave = wrapper.querySelector<HTMLElement>('.padify-voice-wave');
  const time = wrapper.querySelector<HTMLElement>('.padify-voice-time');
  const playBtn = wrapper.querySelector<HTMLButtonElement>('.padify-voice-btn');
  const player: ActiveVoicePlayer = {
    wrapper,
    id,
    audio: playerAudio,
    durationMs: readCardDurationMs(card),
    wave,
    time,
    playBtn,
  };
  activeVoicePlayer = player;
  pausedPositions.delete(id);

  const paint = (): void => {
    if (activeVoicePlayer !== player) {
      return;
    }
    const rawTotal =
      player.durationMs > 0
        ? player.durationMs
        : Number.isFinite(playerAudio.duration) && playerAudio.duration > 0
          ? Math.round(playerAudio.duration * 1000)
          : 0;
    const rawPlayed = Math.max(0, playerAudio.currentTime * 1000);
    paintCardPosition(wrapper, rawPlayed, rawTotal, wave, time);
    if (!wrapper.isConnected) {
      parkVoicePlayback();
    }
  };

  playerAudio.addEventListener('loadedmetadata', () => {
    if (activeVoicePlayer !== player) {
      return;
    }
    if (pendingStartSec > 0) {
      try {
        playerAudio.currentTime = pendingStartSec;
      } catch {
        // A refusing element plays from zero rather than failing.
      }
      pendingStartSec = 0;
    }
    paint();
  });
  playerAudio.addEventListener('timeupdate', paint);
  playerAudio.addEventListener('error', () => {
    if (activeVoicePlayer !== player) {
      return;
    }
    stopVoicePlayback();
    wrapper.setAttribute('data-padify-missing', '');
    if (time) {
      time.textContent = 'unavailable';
    }
    showToast('The recording could not play. Try again.');
  });
  playerAudio.addEventListener('ended', () => {
    if (activeVoicePlayer !== player) {
      return;
    }
    const total =
      player.durationMs > 0
        ? player.durationMs
        : Number.isFinite(playerAudio.duration) && playerAudio.duration > 0
          ? Math.round(playerAudio.duration * 1000)
          : 0;
    activeVoicePlayer = null;
    pausedPositions.delete(id);
    // removeAttribute + load, never src = '' (COR-11): the empty string
    // IS a URL — the page's own — and the element starts fetching the
    // document as media.
    playerAudio.removeAttribute('src');
    playerAudio.load();
    wrapper.classList.remove('voice-playing', 'voice-paused');
    syncPlayButtonState(wrapper, false);
    paintWaveProgress(wave, 0);
    if (time) {
      time.textContent = total > 0 ? `0:00 / ${formatVoiceClock(total)}` : 'voice note';
    }
  });

  wrapper.classList.remove('voice-paused');
  wrapper.classList.add('voice-playing');
  syncPlayButtonState(wrapper, true);
  paint();
  try {
    await playerAudio.play();
  } catch {
    if (activeVoicePlayer !== player) {
      return;
    }
    stopVoicePlayback();
    showToast('The recording could not play. Try again.');
  }
}

// ---------------------------------------------------------------------------
// Decoration — the post-paint pass (math's renderMathIn pattern)
// ---------------------------------------------------------------------------

/** The waveform's bar count — rich enough to read like a real voice memo,
 *  sparse enough that every bar stays crisp at mobile widths. */
const WAVE_BARS = 44;

/** Decoded peak cache keyed by attachment id (bounded LRU). */
const decodedPeaksCache = new Map<string, number[]>();
const decodedPeaksInflight = new Set<string>();
const PEAKS_CACHE_CAP = 32;

function cacheDecodedPeaks(id: string, peaks: number[]): void {
  decodedPeaksCache.delete(id);
  decodedPeaksCache.set(id, peaks);
  while (decodedPeaksCache.size > PEAKS_CACHE_CAP) {
    const oldest = decodedPeaksCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    decodedPeaksCache.delete(oldest);
  }
}

/** A stable 32-bit hash of the attachment id — fallback shape before audio
 *  peaks decode, or when offline / in environments without AudioContext. */
function hashAttachmentId(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function deterministicHeights(id: string): number[] {
  let seed = hashAttachmentId(id) || 1;
  const out: number[] = [];
  for (let i = 0; i < WAVE_BARS; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const jitter = (seed >>> 16) / 65535;
    const envelope = 0.6 + 0.4 * Math.sin(Math.PI * (i / (WAVE_BARS - 1)));
    out.push(Math.round(28 + 72 * Math.min(1, (0.35 + 0.65 * jitter) * envelope)));
  }
  return out;
}

function applyWaveHeights(wave: HTMLElement, heights: number[]): void {
  const bars = wave.querySelectorAll<HTMLElement>('i');
  bars.forEach((bar, index) => {
    const height = heights[index];
    if (height !== undefined) {
      bar.style.setProperty('--h', `${height}%`);
    }
  });
}

function buildWaveBars(wave: HTMLElement, id: string): void {
  const heights = decodedPeaksCache.get(id) ?? deterministicHeights(id);
  for (let i = 0; i < WAVE_BARS; i += 1) {
    const bar = document.createElement('i');
    bar.style.setProperty('--h', `${heights[i] ?? 40}%`);
    bar.style.setProperty('--i', String(i));
    wave.append(bar);
  }
}

/** Asynchronously decodes real audio peaks for one card when AudioContext exists. */
async function hydrateRealWaveform(wave: HTMLElement, id: string): Promise<void> {
  if (!id || decodedPeaksCache.has(id) || decodedPeaksInflight.has(id)) {
    return;
  }
  const Ctx =
    typeof window !== 'undefined'
      ? (window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;
  if (!Ctx) {
    return;
  }
  decodedPeaksInflight.add(id);
  let context: AudioContext | null = null;
  try {
    const loadLocal = playbackDeps.loadLocal ?? getAttachmentBlob;
    const blob = await loadLocal(id);
    if (!blob || !wave.isConnected) {
      return;
    }
    const buffer = await blob.arrayBuffer();
    context = new Ctx();
    const decoded = await context.decodeAudioData(buffer.slice(0));
    const channel = decoded.getChannelData(0);
    if (!channel || channel.length === 0) {
      return;
    }
    const blockSize = Math.max(1, Math.floor(channel.length / WAVE_BARS));
    const raw: number[] = [];
    let maxVal = 0.01;
    for (let i = 0; i < WAVE_BARS; i += 1) {
      const start = i * blockSize;
      const end = Math.min(channel.length, start + blockSize);
      let peak = 0;
      let sumSq = 0;
      const count = Math.max(1, end - start);
      const step = Math.max(1, Math.floor(count / 256));
      let samples = 0;
      for (let j = start; j < end; j += step) {
        const v = Math.abs(channel[j] ?? 0);
        if (v > peak) {
          peak = v;
        }
        sumSq += v * v;
        samples += 1;
      }
      const rms = Math.sqrt(sumSq / Math.max(1, samples));
      const amp = rms * 0.65 + peak * 0.35;
      if (amp > maxVal) {
        maxVal = amp;
      }
      raw.push(amp);
    }
    // Soft 95th-percentile reference + perceptual curve keeps real speech
    // and synthetic tones looking balanced instead of flat dots with spikes.
    const sorted = [...raw].sort((a, b) => a - b);
    const refIdx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.92));
    const ref = Math.max(0.02, sorted[refIdx] ?? maxVal);
    const peaks = raw.map((v) => {
      if (maxVal < 0.015) {
        return 22;
      }
      const norm = Math.min(1, v / ref);
      return Math.round(22 + Math.pow(norm, 0.55) * 76);
    });
    cacheDecodedPeaks(id, peaks);
    if (wave.isConnected) {
      applyWaveHeights(wave, peaks);
      wave.dataset.waveform = 'real';
    }
  } catch {
    // Offline, undecodable, or stubbed blob — deterministic bars stay cleanly.
  } finally {
    decodedPeaksInflight.delete(id);
    if (context) {
      void context.close().catch(() => {});
    }
  }
}

/** Paints the waveform's progress fraction and flips played bars cleanly. */
function paintWaveProgress(wave: HTMLElement | null, fraction: number): void {
  const clamped = Math.max(0, Math.min(1, fraction));
  wave?.style.setProperty('--p', String(clamped));
  if (wave?.getAttribute('role') === 'slider') {
    wave.setAttribute('aria-valuenow', String(Math.round(clamped * 100)));
  }
  const bars = wave?.querySelectorAll<HTMLElement>('i');
  if (!bars || bars.length === 0) {
    return;
  }
  const playedBars = Math.round(clamped * bars.length);
  bars.forEach((bar, index) => {
    bar.classList.toggle('is-played', index < playedBars);
  });
}

/**
 * Which panels a repaint interrupted, by attachment id — the surface's
 * paint replaces the whole note DOM on every model-made edit (a toolbar
 * format, an undo, a paste), and the OLD contract let every open
 * transcript/chooser/error panel vanish under the reader's fingers with
 * the edit. The new contract: the KIND of panel is remembered per card,
 * and the next decoration pass re-opens exactly that — the reader keeps
 * their place. Bounded (a panel state is an id and a word): the oldest
 * entries fall away past the cap.
 */
type VoicePanelKind = 'panel' | 'chooser' | 'error';
const openPanelStates = new Map<string, VoicePanelKind>();
const OPEN_PANEL_STATE_CAP = 24;

function rememberOpenPanel(id: string, kind: VoicePanelKind): void {
  if (id === '') {
    return;
  }
  openPanelStates.delete(id);
  openPanelStates.set(id, kind);
  while (openPanelStates.size > OPEN_PANEL_STATE_CAP) {
    const oldest = openPanelStates.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    openPanelStates.delete(oldest);
  }
}

function forgetOpenPanel(id: string): void {
  openPanelStates.delete(id);
}

/** Re-opens the panel a repaint closed, if its card still warrants one. */
function restoreOpenPanel(wrapper: HTMLElement, card: HTMLElement): void {
  const id = transcriptIdOf(card);
  const kind = openPanelStates.get(id);
  if (!kind || !wrapper.isConnected) {
    return;
  }
  if (kind === 'chooser') {
    openModelChooser(wrapper, id);
    return;
  }
  if (kind === 'error') {
    const phase = getTranscribePhase(id);
    if (phase.state === 'error') {
      openErrorPanel(wrapper, phase.message);
    } else {
      forgetOpenPanel(id);
    }
    return;
  }
  // 'panel' — the transcript itself is a store read away; the hydrate
  // pass below owns the chip, this owns the reader's open card. The
  // state is RE-CHECKED after the read: an insert (or any close) that
  // lands while the record resolves has already forgotten the id, and
  // a restore that ignored it would reopen a panel the user just
  // closed — the exact opposite of the contract this serves.
  void (async () => {
    const record = await getTranscriptRecord(id);
    if (openPanelStates.get(id) !== 'panel' || !wrapper.isConnected) {
      return;
    }
    if (!wrapper.querySelector('.padify-voice-transcript')) {
      if (record === null) {
        forgetOpenPanel(id);
        return;
      }
      toggleTranscriptPanel(wrapper, record);
    }
  })();
}

/**
 * The live card — two clean, balanced strips wrapped inside `figure.padify-voice`:
 *   • Player strip: crisp play/pause button, interactive scrubbable waveform,
 *     tabular elapsed / total clock.
 *   • Utility strip: Transcribe/Transcript/Retry button left, quiet speed &
 *     download controls right.
 *
 * All chrome lives inside the FIGURE wrapper outside the sanitizer subset, so
 * the stored note HTML remains strictly `<audio src="padify-att:…" data-duration="…">`.
 */
export function decorateVoiceNotes(root: HTMLElement): void {
  if (activeVoicePlayer && !activeVoicePlayer.wrapper.isConnected) {
    parkVoicePlayback();
  }

  const cards = root.querySelectorAll<HTMLElement>('audio[src^="padify-att:"]');
  cards.forEach((card) => {
    if (card.getAttribute('preload') !== 'none') {
      card.setAttribute('preload', 'none');
    }

    const parent = card.parentElement;
    if (parent?.classList.contains('padify-voice')) {
      return;
    }

    const id = transcriptIdOf(card);
    const durationMs = readCardDurationMs(card);
    const wrapper = document.createElement('figure');
    wrapper.className = 'padify-voice';
    wrapper.setAttribute('contenteditable', 'false');

    const playerRow = document.createElement('div');
    playerRow.className = 'padify-voice-player';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'padify-voice-btn';
    button.setAttribute('aria-label', 'Play voice note');
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void toggleVoiceCardPlayback(wrapper);
    });

    const wave = document.createElement('div');
    wave.className = 'padify-voice-wave';
    wave.setAttribute('role', 'slider');
    wave.setAttribute('tabindex', '0');
    wave.setAttribute('aria-label', 'Seek voice note');
    wave.setAttribute('aria-valuemin', '0');
    wave.setAttribute('aria-valuemax', '100');
    wave.setAttribute('aria-valuenow', '0');
    buildWaveBars(wave, id);

    // Pointer click & drag scrubbing directly on the waveform.
    const fractionAtPointer = (clientX: number): number => {
      const rect = wave.getBoundingClientRect();
      if (rect.width <= 0) {
        return 0;
      }
      return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    };
    let scrubbing = false;
    wave.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      scrubbing = true;
      wave.classList.add('is-scrubbing');
      try {
        wave.setPointerCapture(event.pointerId);
      } catch {
        /* jsdom / unsupported pointer capture */
      }
      const frac = fractionAtPointer(event.clientX);
      wave.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
      seekVoiceCard(wrapper, frac);
    });
    wave.addEventListener('pointermove', (event) => {
      if (!scrubbing) {
        return;
      }
      const frac = fractionAtPointer(event.clientX);
      wave.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
      seekVoiceCard(wrapper, frac);
    });
    const endScrub = (event: PointerEvent): void => {
      if (!scrubbing) {
        return;
      }
      scrubbing = false;
      wave.classList.remove('is-scrubbing');
      try {
        wave.releasePointerCapture(event.pointerId);
      } catch {
        /* harmless */
      }
    };
    wave.addEventListener('pointerup', endScrub);
    wave.addEventListener('pointercancel', endScrub);
    wave.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    wave.addEventListener('keydown', (event) => {
      const total = cardTotalDurationMs(wrapper);
      if (total <= 0) {
        return;
      }
      const currentMs =
        activeVoicePlayer?.wrapper === wrapper
          ? activeVoicePlayer.audio.currentTime * 1000
          : (pausedPositions.get(id) ?? 0);
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        event.stopPropagation();
        const delta = event.key === 'ArrowRight' ? 5_000 : -5_000;
        const nextFrac = Math.max(0, Math.min(1, (currentMs + delta) / total));
        wave.setAttribute('aria-valuenow', String(Math.round(nextFrac * 100)));
        seekVoiceCard(wrapper, nextFrac);
      } else if (event.key === ' ' || event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        void toggleVoiceCardPlayback(wrapper);
      }
    });

    const time = document.createElement('span');
    time.className = 'padify-voice-time';
    const pausedMs = pausedPositions.get(id) ?? 0;
    if (pausedMs > 0 && durationMs > 0) {
      wrapper.classList.add('voice-paused');
      paintWaveProgress(wave, Math.min(1, pausedMs / durationMs));
      time.textContent = `${formatElapsedClock(pausedMs, durationMs)} / ${formatVoiceClock(durationMs)}`;
    } else {
      time.textContent = durationMs > 0 ? `0:00 / ${formatVoiceClock(durationMs)}` : 'voice note';
    }

    playerRow.append(button, wave, time);

    const footer = document.createElement('div');
    footer.className = 'padify-voice-footer';

    const chip = buildTranscribeChip(id);
    chip.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void handleTranscribeChipClick(wrapper, card);
    });

    const tools = document.createElement('div');
    tools.className = 'padify-voice-tools';

    const speedBtn = document.createElement('button');
    speedBtn.type = 'button';
    speedBtn.className = 'padify-voice-tool padify-voice-speed';
    speedBtn.textContent = formatPlaybackRate(playbackRate);
    speedBtn.setAttribute('aria-label', `Playback speed ${formatPlaybackRate(playbackRate)}`);
    speedBtn.title = 'Change playback speed';
    speedBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      cyclePlaybackRate();
    });

    const downloadBtn = document.createElement('button');
    downloadBtn.type = 'button';
    downloadBtn.className = 'padify-voice-tool padify-voice-download';
    downloadBtn.setAttribute('aria-label', 'Download recording');
    downloadBtn.title = 'Download recording';
    downloadBtn.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
    downloadBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void downloadVoiceRecording(id);
    });

    tools.append(speedBtn, downloadBtn);
    footer.append(chip, tools);

    parent?.insertBefore(wrapper, card);
    wrapper.append(card, playerRow, footer);

    wrapper.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void toggleVoiceCardPlayback(wrapper);
    });

    restoreOpenPanel(wrapper, card);
    const parked = parkedPlayback;
    if (parked && parked.id === id) {
      parkedPlayback = null;
      const resumeToken = playbackAttemptToken;
      void (async () => {
        let url: string | null;
        try {
          url = await resolveVoiceUrl(parked.id);
        } catch {
          url = null;
        }
        if (
          resumeToken !== playbackAttemptToken ||
          !url ||
          !wrapper.isConnected ||
          activeVoicePlayer
        ) {
          return;
        }
        await startVoicePlayer(wrapper, card, url, parked.positionMs);
      })();
    }

    void hydrateRealWaveform(wave, id);
    void hydrateTranscribeChrome(wrapper, card);
  });

  if (root.id === 'note' && parkedPlayback !== null) {
    parkedPlayback = null;
  }
}

// ---------------------------------------------------------------------------
// Transcription — the card's chip and the transcript panel
// ---------------------------------------------------------------------------

const TRANSCRIPT_PANEL_OPEN_CLASS = 'voice-transcript-open';

function transcriptIdOf(card: HTMLElement): string {
  const ref = card.getAttribute('src') ?? '';
  return ref.startsWith('padify-att:') ? ref.slice('padify-att:'.length) : '';
}

function buildTranscribeChip(id: string): HTMLButtonElement {
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'padify-voice-transcribe';
  const cached = getCachedTranscriptSummary(id);
  const phase = getTranscribePhase(id);
  paintChipFromPhase(chip, phase, cached);
  return chip;
}

/** The card's chip, if it is still on a live surface. */
function chipOf(wrapper: HTMLElement): HTMLElement | null {
  return wrapper.querySelector<HTMLElement>('.padify-voice-transcribe');
}

/** The card's panel root, built on first use (most cards never open one). */
function ensurePanel(wrapper: HTMLElement): HTMLElement {
  let panel = wrapper.querySelector<HTMLElement>('.padify-voice-transcript');
  if (panel) {
    return panel;
  }
  panel = document.createElement('div');
  panel.className = 'padify-voice-transcript';
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', 'Transcript');
  // Clicks inside the panel are the panel's — never the card's play toggle.
  panel.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePanel(wrapper);
      chipOf(wrapper)?.focus();
    }
  });
  wrapper.append(panel);
  return panel;
}

function closePanel(wrapper: HTMLElement): void {
  const card = wrapper.querySelector<HTMLElement>('audio[src^="padify-att:"]');
  if (card) {
    forgetOpenPanel(transcriptIdOf(card));
  }
  wrapper.classList.remove(TRANSCRIPT_PANEL_OPEN_CLASS);
  wrapper.querySelector('.padify-voice-transcript')?.remove();
}

/**
 * Paints the chip from the phase and the cached transcript. Runs on
 * decoration (sync summary cache avoids any 1-frame "Transcribe" flash)
 * and on every phase event and ticker tick.
 */
async function hydrateTranscribeChrome(wrapper: HTMLElement, card: HTMLElement): Promise<void> {
  const id = transcriptIdOf(card);
  if (!id || !wrapper.isConnected) {
    return;
  }
  const chip = chipOf(wrapper);
  if (!chip) {
    return;
  }
  const phase = getTranscribePhase(id);
  paintChipFromPhase(chip, phase, getCachedTranscriptSummary(id));

  if (phase.state === 'idle') {
    const cached = await getTranscriptText(id);
    if (!wrapper.isConnected || !chip.isConnected) {
      return;
    }
    if (cached !== null && chip.dataset.phase === 'idle') {
      chip.textContent = 'Transcript';
      chip.classList.add('voice-chip-done');
      chip.style.removeProperty('--p');
      chip.setAttribute(
        'aria-label',
        cached === '' ? 'View transcript — nothing was heard' : 'View transcript',
      );
    }
  }
}

function paintChipFromPhase(
  chip: HTMLElement,
  phase: TranscribePhase,
  cachedSummary: { text: string; model: string | null } | null = null,
): void {
  chip.classList.toggle('voice-chip-done', false);
  chip.dataset.phase =
    phase.state === 'loading' || phase.state === 'transcribing' ? 'busy' : phase.state;
  switch (phase.state) {
    case 'loading': {
      const pct =
        phase.progress !== null && Number.isFinite(phase.progress)
          ? Math.max(0, Math.min(100, Math.round(phase.progress)))
          : null;
      chip.textContent = pct === null ? 'Loading model…' : `Loading model ${pct}%`;
      if (pct !== null) {
        chip.style.setProperty('--p', `${pct}%`);
      } else {
        chip.style.removeProperty('--p');
      }
      chip.setAttribute('aria-label', 'The transcription model is loading — click to cancel');
      break;
    }
    case 'transcribing':
      chip.style.removeProperty('--p');
      chip.textContent = `Transcribing… ${formatVoiceClock(Date.now() - phase.startedAt)}`;
      chip.setAttribute('aria-label', 'Transcription is running — click to cancel');
      break;
    case 'error':
      chip.style.removeProperty('--p');
      chip.textContent = 'Retry';
      chip.setAttribute('aria-label', 'Transcription failed — open for details');
      break;
    default:
      chip.style.removeProperty('--p');
      if (cachedSummary !== null) {
        chip.textContent = 'Transcript';
        chip.classList.add('voice-chip-done');
        chip.setAttribute(
          'aria-label',
          cachedSummary.text === '' ? 'View transcript — nothing was heard' : 'View transcript',
        );
      } else {
        chip.textContent = 'Transcribe';
        chip.setAttribute('aria-label', 'Transcribe this recording');
      }
  }
}

/** One repaint for every live card carrying the id (the phase's ripple). */
function refreshCardsForId(id: string): void {
  const cards = document.querySelectorAll<HTMLElement>(
    `#note audio[src="padify-att:${CSS.escape(id)}"]`,
  );
  cards.forEach((card) => {
    const wrapper = card.closest<HTMLElement>('.padify-voice');
    if (wrapper) {
      void hydrateTranscribeChrome(wrapper, card);
    }
  });
}

/** The chip's click: cancel while busy, open the panel when done, else choose a tier. */
async function handleTranscribeChipClick(wrapper: HTMLElement, card: HTMLElement): Promise<void> {
  const id = transcriptIdOf(card);
  if (!id) {
    return;
  }
  const phase = getTranscribePhase(id);
  if (phase.state === 'loading' || phase.state === 'transcribing') {
    cancelTranscription();
    showToast('Transcription cancelled.');
    return;
  }
  if (phase.state === 'error') {
    openErrorPanel(wrapper, phase.message);
    return;
  }
  const cached = await getTranscriptRecord(id);
  if (!wrapper.isConnected) {
    return;
  }
  if (cached !== null) {
    toggleTranscriptPanel(wrapper, cached);
    return;
  }
  // CHOOSE ONCE (the owner's rework rule): the chooser opens only for a
  // user who has never picked an engine. Everyone else's click just
  // runs — the pick lives in Settings, changeable there anytime.
  if (hasChosenTranscribeModel()) {
    startRunWithRememberedModel(wrapper, id);
    return;
  }
  openModelChooser(wrapper, id);
}

/**
 * A run with the remembered engine, gated honestly: an engine this
 *  browser cannot run (the WebGPU rung without WebGPU) refuses before
 *  any byte moves, with the chooser right there to re-pick — the
 *  setting could have been carried from another browser or another
 *  device, and a download that ends in a refusal is the one waste this
 *  feature must never spend.
 */
function startRunWithRememberedModel(wrapper: HTMLElement, id: string): void {
  const model = rememberedTranscribeModel();
  if (!transcribeModelAvailable(model)) {
    showToast(
      `The ${TRANSCRIBE_MODELS[model].label} engine can't run here — ${transcribeModelUnavailableReason(model)}. Pick another engine.`,
    );
    openModelChooser(wrapper, id);
    return;
  }
  if (model === 'max') {
    void probeWebgpuAdapter().then((hasGpu) => {
      if (!wrapper.isConnected) {
        return;
      }
      if (!hasGpu) {
        showToast(
          `The ${TRANSCRIBE_MODELS[model].label} engine can't run here — ${transcribeModelUnavailableReason(model)}. Pick another engine.`,
        );
        openModelChooser(wrapper, id);
        return;
      }
      if (startTranscription(id, model) === 'busy') {
        showToast('A transcription is already running — let it finish first.');
      }
    });
    return;
  }
  if (startTranscription(id, model) === 'busy') {
    showToast('A transcription is already running — let it finish first.');
  }
}

/** True when the user has picked an engine at least once — the ONE door
 *  the chooser ever opens through. After this, the model lives in
 *  Settings and every Transcribe click just runs. */
function hasChosenTranscribeModel(): boolean {
  return getSetting(TRANSCRIBE_MODEL_SETTING) !== null;
}

// The transcribing ticker — the elapsed clock on a busy chip repaints
// once a second while a run is live, and stops when the lane is free.
let ticker: ReturnType<typeof setInterval> | null = null;

function syncTicker(): void {
  const busy = activeTranscriptionId() !== null;
  if (busy && ticker === null) {
    ticker = setInterval(() => {
      const id = activeTranscriptionId();
      if (id) {
        refreshCardsForId(id);
      }
    }, 1000);
  } else if (!busy && ticker !== null) {
    clearInterval(ticker);
    ticker = null;
  }
}

function toggleTranscriptPanel(
  wrapper: HTMLElement,
  record: { text: string; model: string | null },
): void {
  const existing = wrapper.querySelector<HTMLElement>('.padify-voice-transcript');
  if (existing) {
    closePanel(wrapper);
    return;
  }
  const panel = ensurePanel(wrapper);
  wrapper.classList.add(TRANSCRIPT_PANEL_OPEN_CLASS);
  const card = wrapper.querySelector<HTMLElement>('audio[src^="padify-att:"]');
  const id = card ? transcriptIdOf(card) : '';
  if (id) {
    rememberOpenPanel(id, 'panel');
  }

  const isEmpty = record.text.trim() === '';

  const header = document.createElement('div');
  header.className = 'padify-voice-transcript-head';
  const title = document.createElement('span');
  title.className = 'padify-voice-transcript-title';
  title.textContent = 'Transcript';
  const closeBtn = panelActionButton('Close', () => closePanel(wrapper), 'ghost');
  closeBtn.setAttribute('aria-label', 'Close transcript');
  header.append(title, closeBtn);

  const body = document.createElement('div');
  body.className = 'padify-voice-transcript-text';
  if (isEmpty) {
    body.classList.add('is-empty');
    body.textContent = '(nothing was heard)';
  } else {
    body.textContent = record.text;
  }

  const actions = document.createElement('div');
  actions.className = 'padify-voice-transcript-actions';

  const insertBtn = panelActionButton(
    'Insert into note',
    () => {
      if (isEmpty) {
        return;
      }
      if (insertTranscriptIntoNote(record.text, wrapper)) {
        closePanel(wrapper);
      } else {
        showToast('The transcript could not be inserted into the note.');
      }
    },
    'primary',
  );
  if (isEmpty) {
    insertBtn.disabled = true;
  }

  const copyBtn = panelActionButton('Copy', () => {
    if (isEmpty) {
      return;
    }
    void navigator.clipboard
      .writeText(record.text)
      .then(() => {
        copyBtn.textContent = 'Copied';
        copyBtn.classList.add('is-confirmed');
        setTimeout(() => {
          if (copyBtn.isConnected) {
            copyBtn.textContent = 'Copy';
            copyBtn.classList.remove('is-confirmed');
          }
        }, 1500);
        showToast('Transcript copied.');
      })
      .catch(() => showToast('The transcript could not be copied.'));
  });
  if (isEmpty) {
    copyBtn.disabled = true;
  }

  const rerun = (): void => {
    closePanel(wrapper);
    const current = wrapper.querySelector<HTMLElement>('audio[src^="padify-att:"]');
    if (current) {
      startRunWithRememberedModel(wrapper, transcriptIdOf(current));
    }
  };

  const changeEngine = (): void => {
    if (id) {
      openModelChooser(wrapper, id);
    }
  };

  actions.append(
    insertBtn,
    copyBtn,
    panelActionButton('Re-transcribe', rerun),
    panelActionButton('Change engine', changeEngine, 'ghost'),
  );

  const meta = document.createElement('div');
  meta.className = 'padify-voice-transcript-meta';

  const tag = document.createElement('span');
  tag.className = 'padify-voice-transcript-model';
  if (record.model) {
    if (record.model === TRANSCRIBE_MODELS.browser.repo) {
      tag.textContent = 'Via browser (built-in speech recognition).';
    } else {
      const spec: TranscribeModel | undefined = TRANSCRIBE_MODELS[modelKeyOfRepo(record.model)];
      const short = record.model.split('/')[1] ?? record.model;
      tag.textContent = spec ? `Via ${spec.label.toLowerCase()} (${short}).` : `Via ${short}.`;
    }
  }

  const hint = document.createElement('span');
  hint.className = 'padify-voice-transcript-hint';
  hint.textContent = 'Machine transcript — check it before you keep it.';

  if (tag.textContent) {
    meta.append(tag, hint);
  } else {
    meta.append(hint);
  }

  panel.append(header, body, actions, meta);
}

// ---------------------------------------------------------------------------
// The tier chooser — the accuracy upgrade's one door
// ---------------------------------------------------------------------------

/**
 * The model chooser: clean hairline-divided list of engines with aligned
 * size metadata, arrow-key navigation, Escape close, and one clear primary CTA.
 */
function openModelChooser(wrapper: HTMLElement, id: string): void {
  const panel = ensurePanel(wrapper);
  wrapper.classList.add(TRANSCRIPT_PANEL_OPEN_CLASS);
  rememberOpenPanel(id, 'chooser');
  panel.textContent = '';

  const head = document.createElement('div');
  head.className = 'padify-voice-transcript-head';
  const title = document.createElement('span');
  title.className = 'padify-voice-transcript-title';
  title.textContent = 'Pick a transcription engine';
  head.append(
    title,
    panelActionButton('Dismiss', () => closePanel(wrapper), 'ghost'),
  );

  const privacy = document.createElement('div');
  privacy.className = 'padify-voice-transcript-hint';
  privacy.textContent =
    'Whisper runs on this device — the audio never leaves your browser. Browser uses built-in speech recognition.';

  const remembered = rememberedTranscribeModel();
  let chosen = transcribeModelAvailable(remembered) ? remembered : DEFAULT_TRANSCRIBE_MODEL;
  const picker = document.createElement('div');
  picker.className = 'padify-voice-model-picker';
  picker.setAttribute('role', 'radiogroup');
  picker.setAttribute('aria-label', 'Transcription engine');
  const rows = new Map<TranscribeModelKey, HTMLElement>();
  const startLabel = (): string =>
    `Transcribe · ${formatTranscribeSizeHint(TRANSCRIBE_MODELS[chosen].sizeHintMb)}`;
  const startAction = panelActionButton(startLabel(), () => startRun(), 'primary');

  const select = (model: TranscribeModelKey, moveFocus = false): void => {
    if (!transcribeModelAvailable(model)) {
      return;
    }
    chosen = model;
    for (const [key, element] of rows) {
      const active = key === model;
      element.setAttribute('aria-checked', String(active));
      element.classList.toggle('is-chosen', active);
      if (element.getAttribute('aria-disabled') !== 'true') {
        element.setAttribute('tabindex', active ? '0' : '-1');
      }
      if (active && moveFocus) {
        element.focus();
      }
    }
    startAction.textContent = startLabel();
  };

  const availableKeys = (): TranscribeModelKey[] =>
    [...rows.entries()]
      .filter(([, el]) => el.getAttribute('aria-disabled') !== 'true')
      .map(([key]) => key);

  for (const model of Object.values(TRANSCRIBE_MODELS)) {
    const available = transcribeModelAvailable(model.key);
    const isChosen = available && chosen === model.key;
    const row = document.createElement('div');
    row.className = 'padify-voice-model-option';
    row.setAttribute('role', 'radio');
    row.setAttribute('tabindex', isChosen ? '0' : '-1');
    row.setAttribute('aria-checked', String(isChosen));
    if (!available) {
      row.classList.add('is-unavailable');
      row.setAttribute('aria-disabled', 'true');
    } else if (isChosen) {
      row.classList.add('is-chosen');
    }

    const headRow = document.createElement('div');
    headRow.className = 'padify-voice-model-head';
    const name = document.createElement('strong');
    name.textContent = model.label;
    const sep = document.createElement('span');
    sep.className = 'padify-voice-model-sep';
    sep.textContent = ' · ';
    const size = document.createElement('span');
    size.className = 'padify-voice-model-size';
    size.textContent = formatTranscribeSizeHint(model.sizeHintMb);
    headRow.append(name, sep, size);

    const blurb = document.createElement('small');
    blurb.textContent = available
      ? model.blurb
      : `${model.blurb} Unavailable — ${transcribeModelUnavailableReason(model.key)}.`;
    row.append(headRow, blurb);

    row.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      select(model.key);
    });
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        select(model.key);
        return;
      }
      const keys = availableKeys();
      const idx = keys.indexOf(model.key);
      if (keys.length === 0 || idx === -1) {
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        select(keys[(idx + 1) % keys.length]!, true);
      } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
        event.preventDefault();
        event.stopPropagation();
        select(keys[(idx - 1 + keys.length) % keys.length]!, true);
      } else if (event.key === 'Home') {
        event.preventDefault();
        event.stopPropagation();
        select(keys[0]!, true);
      } else if (event.key === 'End') {
        event.preventDefault();
        event.stopPropagation();
        select(keys[keys.length - 1]!, true);
      }
    });
    rows.set(model.key, row);
    picker.append(row);
  }

  void probeWebgpuAdapter().then((hasGpu) => {
    if (hasGpu || !picker.isConnected) {
      return;
    }
    const maxRow = rows.get('max');
    if (!maxRow) {
      return;
    }
    maxRow.classList.add('is-unavailable');
    maxRow.classList.remove('is-chosen');
    maxRow.setAttribute('aria-disabled', 'true');
    maxRow.setAttribute('aria-checked', 'false');
    maxRow.setAttribute('tabindex', '-1');
    const blurb = maxRow.querySelector('small');
    if (blurb) {
      blurb.textContent = `${TRANSCRIBE_MODELS.max.blurb} Unavailable — ${transcribeModelUnavailableReason('max')}.`;
    }
    if (chosen === 'max') {
      select(DEFAULT_TRANSCRIBE_MODEL);
    }
  });

  const startRun = (): void => {
    setSetting(TRANSCRIBE_MODEL_SETTING, chosen);
    closePanel(wrapper);
    if (startTranscription(id, chosen) === 'busy') {
      showToast('A transcription is already running — let it finish first.');
    }
  };

  const footer = document.createElement('div');
  footer.className = 'padify-voice-chooser-foot';
  const changeAnytime = document.createElement('span');
  changeAnytime.className = 'padify-voice-transcript-hint';
  changeAnytime.textContent = 'You pick this once — change it anytime in Settings.';
  footer.append(changeAnytime, startAction);

  panel.append(head, privacy, picker, footer);
}

function openErrorPanel(wrapper: HTMLElement, message: string): void {
  const panel = ensurePanel(wrapper);
  wrapper.classList.add(TRANSCRIPT_PANEL_OPEN_CLASS);
  const card = wrapper.querySelector<HTMLElement>('audio[src^="padify-att:"]');
  const id = card ? transcriptIdOf(card) : '';
  if (id) {
    rememberOpenPanel(id, 'error');
  }
  panel.textContent = '';

  const frame = document.createElement('div');
  frame.className = 'padify-voice-error';
  const mark = document.createElement('span');
  mark.className = 'padify-voice-error-mark';
  mark.setAttribute('aria-hidden', 'true');
  const note = document.createElement('div');
  note.className = 'padify-voice-error-note';
  const head = document.createElement('strong');
  head.className = 'padify-voice-error-head';
  head.textContent = 'The transcription could not run';
  const body = document.createElement('div');
  body.className = 'padify-voice-transcript-text is-error';
  body.textContent = message;
  note.append(head, body);
  frame.append(mark, note);

  const actions = document.createElement('div');
  actions.className = 'padify-voice-transcript-actions';
  const retry = (): void => {
    closePanel(wrapper);
    const current = wrapper.querySelector<HTMLElement>('audio[src^="padify-att:"]');
    if (current) {
      startRunWithRememberedModel(wrapper, transcriptIdOf(current));
    }
  };
  actions.append(
    panelActionButton('Try again', retry, 'primary'),
    panelActionButton('Change engine', () => {
      if (id) {
        openModelChooser(wrapper, id);
      }
    }),
    panelActionButton('Dismiss', () => closePanel(wrapper), 'ghost'),
  );

  panel.append(frame, actions);
}

function panelActionButton(
  label: string,
  onClick: () => void,
  variant: 'default' | 'primary' | 'ghost' = 'default',
): HTMLButtonElement {
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'padify-voice-action';
  if (variant !== 'default') {
    action.classList.add(`is-${variant}`);
  }
  action.textContent = label;
  action.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return action;
}

/**
 * Lands the transcript in the note at the caret — the editor's own typed
 * ops, so the insertion is undoable and the caret rules are the engine's.
 * Single-line transcripts ride insertText; a multi-line one goes in with
 * REAL line breaks (soft <br>s — the note body's oldest line vehicle).
 */
export function insertTranscriptIntoNote(text: string, wrapper?: HTMLElement): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  const port = getEditorPort();
  if (!port) {
    return false;
  }
  port.focus();
  port.ensureCaretInside();
  if (!trimmed.includes('\n')) {
    return port.insertText(trimmed);
  }
  // Multi-line: one run with soft breaks. NOT <p> blocks — verified
  // against a bare fixture (2026-12-03): execCommand's insertHTML refuses
  // a caret canonicalized into a non-editable atom (a voice card as the
  // note's last child owns every "end of note" position) and unwraps
  // <p> blocks at any text-node caret. The soft break survives both.
  const html = escapedWithSoftBreaks(trimmed);
  if (port.insertHtml(html)) {
    return true;
  }
  // The browser refused the caret the note held — park it where an insert
  // can land (the last editable text node, or a spliced zero-width space,
  // the engine's own caret-run plumbing) and try once more.
  if (wrapper) {
    parkCaretForInsertion(wrapper);
    if (port.insertHtml(html)) {
      dismissSplicedAnchor();
      return true;
    }
  }
  // Last resort: the model op — line breaks collapse to spaces, but the
  // words land. The spliced anchor is plumbing, never content: whatever
  // happened above, a zero-width space must not stay behind in the note
  // (the old path leaked it exactly here — both insertHtml attempts
  // refused, the plain-text fallback carried the insert, and the splice
  // rode along into the model).
  dismissSplicedAnchor();
  return port.insertText(trimmed);
}

/** Escapes the transcript and rides soft breaks: paragraph gaps as a
 *  double <br>, single newlines as one. */
function escapedWithSoftBreaks(text: string): string {
  const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return escaped.replace(/\n{2,}/g, '<br><br>').replace(/\n/g, '<br>');
}

/** The zero-width anchor a park spliced — removed after a good insert. */
let splicedAnchor: Text | null = null;
const ZERO_WIDTH_ANCHOR = '\u200B';

function dismissSplicedAnchor(): void {
  if (splicedAnchor?.isConnected && splicedAnchor.textContent === ZERO_WIDTH_ANCHOR) {
    splicedAnchor.remove();
  }
  splicedAnchor = null;
}

/**
 * Parks the caret where an insert can actually land: the end of the last
 * editable text node inside the wrapper's editor host; a spliced
 * zero-width space when the host holds none (it absorbs as nothing —
 * document.ts already treats the ZWSP as caret-run plumbing).
 */
function parkCaretForInsertion(wrapper: HTMLElement): void {
  splicedAnchor = null;
  const host = wrapper.closest<HTMLElement>('[contenteditable="true"]');
  if (!host) {
    return;
  }
  const hosts = (node: Node): boolean => {
    let current: Node | null = node;
    while (current && current !== host) {
      const element = current instanceof Element ? current : current.parentElement;
      if (element && element.getAttribute('contenteditable') === 'false') {
        return false;
      }
      current = current.parentNode;
    }
    return current === host;
  };
  const texts: Text[] = [];
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    if (hosts(current) && (current as Text).length > 0) {
      texts.push(current as Text);
    }
    current = walker.nextNode();
  }
  const selection = window.getSelection();
  const range = document.createRange();
  const last = texts.at(-1);
  if (last) {
    range.setStart(last, last.length);
    range.collapse(true);
  } else {
    splicedAnchor = document.createTextNode(ZERO_WIDTH_ANCHOR);
    host.append(splicedAnchor);
    range.setStart(splicedAnchor, splicedAnchor.length);
    range.collapse(true);
  }
  selection?.removeAllRanges();
  selection?.addRange(range);
}

/**
 * Wires the transcription chrome to the orchestrator's phase stream —
 * one listener for the whole app (no per-card subscriptions to leak),
 * plus the elapsed-clock ticker.
 */
export function initVoiceTranscriptionUI(): void {
  onTranscribePhaseChange((id) => {
    refreshCardsForId(id);
    syncTicker();
  });
}

// ---------------------------------------------------------------------------
// The recording bar — the session UI (the voice-typing bar's sibling)
// ---------------------------------------------------------------------------

let activeSession: VoiceCaptureSession | null = null;
let clockTimer: ReturnType<typeof setInterval> | null = null;
let startingRecording = false;
let stoppingRecording = false;
let recordingGen = 0;
let recordingHooksBound = false;

function recordBar(): Q {
  return $('#voiceRecordBar');
}

/** The bar's live wave bars, back to rest — every exit, success or not. */
function resetWaveBars(): void {
  recordBar()
    .get(0)
    ?.querySelectorAll<HTMLElement>('.voice-bar-wave i')
    .forEach((bar: HTMLElement) => {
      bar.style.removeProperty('height');
    });
}

function hideRecordBar(): void {
  if (clockTimer) {
    clearInterval(clockTimer);
    clockTimer = null;
  }
  resetWaveBars();
  activeSession = null;
  const bar = recordBar();
  bar.removeClass('is-paused');
  bar.attr('hidden', 'hidden');
  syncRecordPauseButton(false);
  $('#voiceRecordState').text('Recording');
}

function syncRecordPauseButton(paused: boolean): void {
  const btn = document.getElementById('voiceRecordPause');
  if (btn) {
    btn.textContent = paused ? 'Resume' : 'Pause';
    btn.setAttribute('aria-label', paused ? 'Resume recording' : 'Pause recording');
    btn.setAttribute('aria-pressed', String(paused));
  }
  $('#voiceRecordState').text(paused ? 'Paused' : 'Recording');
  recordBar().toggleClass('is-paused', paused);
}

/** The elapsed MM:SS and subtle limit bar on the recorder. */
function startClock(session: VoiceCaptureSession): void {
  const paint = (): void => {
    const elapsed = session.elapsedMs();
    $('#voiceRecordTime').text(formatVoiceClock(elapsed));
    const progress = Math.max(0, Math.min(100, (elapsed / MAX_RECORDING_MS) * 100));
    const fill = document.getElementById('voiceRecordProgress');
    if (fill) {
      fill.style.width = `${progress}%`;
    }
    if (!session.isPaused() && elapsed >= MAX_RECORDING_MS) {
      void finishVoiceRecording();
    }
  };
  paint();
  clockTimer = setInterval(paint, 250);
}

function startWave(session: VoiceCaptureSession): void {
  const bars = recordBar().get(0)?.querySelectorAll<HTMLElement>('.voice-bar-wave i') ?? [];
  if (bars.length === 0) {
    return;
  }
  const history = new Array<number>(bars.length).fill(0);
  session.onLevel((level) => {
    history.shift();
    history.push(Math.max(0, Math.min(1, level)));
    for (let i = 0; i < bars.length; i += 1) {
      const value = history[i] ?? 0;
      const center = 1 - Math.abs(i - (bars.length - 1) / 2) / (bars.length * 0.75);
      const shaped = value * (0.55 + 0.45 * center);
      const height = Math.max(14, Math.min(100, shaped * 100));
      bars[i]!.style.height = `${Math.round(height)}%`;
    }
  });
}

/**
 * Ends the session through the keep path: assemble → cap → store →
 * insert the card at the caret. The bar closes before the async tail so
 * the UI never waits on storage.
 */
async function finishVoiceRecording(): Promise<void> {
  const session = activeSession;
  if (!session || stoppingRecording) {
    return;
  }
  stoppingRecording = true;
  const gen = recordingGen;
  hideRecordBar();
  try {
    const result = await session.stop();
    if (gen !== recordingGen) {
      return;
    }
    if (!result.ok) {
      showToast(voiceFailureMessage(result.reason));
      return;
    }

    const port = getEditorPort();
    if (!port) {
      showToast(voiceFailureMessage('failed'));
      return;
    }
    port.focus();
    port.ensureCaretInside();
    if (!port.insertVoiceCard(padifyAttRef(result.id), result.durationMs)) {
      showToast('The recording could not be inserted into the note.');
      return;
    }

    // The recording is real user data and it just landed through the
    // model port — a path that announces nothing the autosave debounce
    // hears. The attachment blob is already in IndexedDB, but without
    // this the note's reference to it sat in the ~900ms save window and
    // a reload inside it booted to an EMPTY note (the audio orphaned in
    // the store) — the same pagehide truth the storage amputation's
    // tranche 2 taught the tasks surface. Capture and persist now.
    const manager = getTabManager();
    if (manager) {
      manager.saveActiveFromEditor();
      manager.flushPendingPersist();
    }
  } finally {
    stoppingRecording = false;
  }
}

/**
 * Starts a recording session for the ACTIVE rich note.
 */
async function startVoiceRecordingFromToolbar(): Promise<void> {
  if (activeSession || startingRecording || stoppingRecording) {
    return;
  }
  const active = getTabManager()?.getActive();
  if (active && !isRichNote(active)) {
    showToast('Voice recording works in rich text notes.');
    return;
  }
  if (!getEditorPort()) {
    showToast("The editor isn't ready yet — try again in a moment.");
    return;
  }

  startingRecording = true;
  const gen = ++recordingGen;
  document.dispatchEvent(new CustomEvent('padify:voice-recording-starting'));

  try {
    const start = await startVoiceCapture({
      onFatalError: (reason) => {
        if (gen !== recordingGen) {
          return;
        }
        hideRecordBar();
        showToast(voiceFailureMessage(reason));
      },
    });
    if (!start.started) {
      if (gen === recordingGen) {
        showToast(voiceFailureMessage(start.reason));
      }
      return;
    }
    const session = start.session;
    if (gen !== recordingGen) {
      session.cancel();
      return;
    }

    activeSession = session;
    $('#voiceRecordTime').text('0:00');
    const fill = document.getElementById('voiceRecordProgress');
    if (fill) {
      fill.style.width = '0%';
    }
    syncRecordPauseButton(false);
    recordBar().removeAttr('hidden');
    startWave(session);
    startClock(session);
  } finally {
    startingRecording = false;
  }
}

/** Toggled by the rich toolbar's mic button; Escape cancels while a session is open. */
export function toggleVoiceRecording(): void {
  if (activeSession) {
    void finishVoiceRecording();
  } else {
    void startVoiceRecordingFromToolbar();
  }
}

/** Pauses or resumes the active recording session. */
export function togglePauseVoiceRecording(): void {
  const session = activeSession;
  if (!session) {
    return;
  }
  if (session.isPaused()) {
    session.resume();
    syncRecordPauseButton(false);
  } else {
    session.pause();
    syncRecordPauseButton(true);
  }
}

/** Abandons the open take — the Cancel button and the Escape key. */
export function cancelVoiceRecording(saySo = false): void {
  recordingGen += 1;
  const session = activeSession;
  if (!session) {
    return;
  }
  hideRecordBar();
  session.cancel();
  if (saySo) {
    showToast('Recording cancelled — nothing was kept.');
  }
}

/**
 * The tab-switch hook: an open session or a playing recording must never
 * spill across notes.
 */
export function handleTabSwitchedWhileVoiceActive(): void {
  stopVoicePlayback();
  const wasActive = activeSession !== null || startingRecording;
  cancelVoiceRecording();
  if (wasActive) {
    showToast('Voice recording stopped — you switched notes.');
  }
}

/** Wires the bar's buttons and the Escape path. */
export function initVoiceRecording(): void {
  $('#voiceRecordStop').on('click', (event) => {
    event.preventDefault();
    void finishVoiceRecording();
  });
  $('#voiceRecordPause').on('click', (event) => {
    event.preventDefault();
    togglePauseVoiceRecording();
  });
  $('#voiceRecordCancel').on('click', (event) => {
    event.preventDefault();
    cancelVoiceRecording(true);
  });
  if (!recordingHooksBound) {
    recordingHooksBound = true;
    document.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape' && activeSession) {
          event.preventDefault();
          event.stopPropagation();
          cancelVoiceRecording(true);
        }
      },
      true,
    );
    document.addEventListener('padify:voice-typing-starting', () => {
      if (activeSession || startingRecording) {
        cancelVoiceRecording();
        showToast('Voice recording cancelled for voice typing.');
      }
    });
  }
}

/** The test seam — resets every module handle (sessions, caches, players). */
export function resetVoiceNotesForTests(deps: VoicePlaybackDeps = {}): void {
  stopVoicePlayback();
  cancelVoiceRecording();
  startingRecording = false;
  stoppingRecording = false;
  parkedPlayback = null;
  pausedPositions.clear();
  decodedPeaksCache.clear();
  decodedPeaksInflight.clear();
  playbackRate = 1;
  openPanelStates.clear();
  splicedAnchor = null;
  playbackDeps = deps;
  urlCache = null;
}
