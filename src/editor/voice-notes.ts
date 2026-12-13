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
  getTranscribePhase,
  getTranscriptRecord,
  getTranscriptText,
  onTranscribePhaseChange,
  startTranscription,
  type TranscribePhase,
} from './voice-transcribe';
import {
  DEFAULT_TRANSCRIBE_MODEL,
  TRANSCRIBE_MODELS,
  formatTranscribeSizeHint,
  migrateTranscribeModelKey,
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
  /** Elapsed recording time in ms (the timer and the auto-stop read it). */
  elapsedMs(): number;
  /** Fires a few times a second with the mic's instantaneous level, 0..1.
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
  let levelCallback: ((level: number) => void) | null = null;
  let levelTimer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let levelRelease: (() => void) | null = null;

  recorder.onData((chunk) => {
    if (chunk && chunk.size > 0) {
      chunks.push(chunk);
    }
  });
  // A mid-take device error (the track ended — mic yanked by the OS or
  // another app): end the session honestly rather than sit on a dead mic.
  recorder.onError(() => {
    void endSession('failed');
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
      if (levelCallback && !stopped) {
        levelCallback(levelReader.read());
      }
    }, 100);
  }

  function releaseStream(live: MediaStream): void {
    for (const track of live.getTracks()) {
      track.stop();
    }
  }

  function cleanup(): void {
    stopped = true;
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
    const durationMs = now() - startedAt;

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
      elapsedMs: () => (stopped ? 0 : now() - startedAt),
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
    stop: () =>
      new Promise<void>((resolve) => {
        // The spec's order: stop() → dataavailable (the tail chunk) →
        // stop event. Resolving on the stop event means the chunk the
        // handler collected is already in.
        recorder.onstop = () => resolve();
        try {
          recorder.stop();
        } catch {
          resolve(); // already stopped — keep whatever arrived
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
    const source = context.createMediaStreamSource(stream);
    const node = context.createAnalyser();
    node.fftSize = 256;
    source.connect(node);
    const buffer = new Uint8Array(node.fftSize);
    return {
      read: () => {
        node.getByteTimeDomainData(buffer);
        let peak = 0;
        for (let i = 0; i < buffer.length; i += 1) {
          peak = Math.max(peak, Math.abs(buffer[i]! - 128));
        }
        return Math.min(1, (peak / 128) * 2.4);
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
  audio: HTMLAudioElement;
  durationMs: number;
  wave: HTMLElement | null;
  time: HTMLElement | null;
}

/** The DI seams and the caches they feed — module state by design: the
 *  rich surface is a single element that outlives every note. */
let playbackDeps: VoicePlaybackDeps = {};
let urlCache: VoiceUrlCache | null = null;
let activeVoicePlayer: ActiveVoicePlayer | null = null;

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

/** The card's stored duration (the capture wrote it; 0 when absent). */
function readCardDurationMs(element: HTMLElement): number {
  const raw = Number(element.getAttribute('data-duration'));
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/**
 * Playback parked for the next paint — the state a repaint interrupts.
 * The surface's paint replaces the whole note DOM on every model-made
 * edit (a toolbar format, an undo, a paste), and the OLD contract let
 * the recording fall silent under the reader's fingers for exactly that
 * reason. The new contract: a disconnected card PARKS its position and
 * the next decoration pass RESUMES it from there — the audio keeps
 * playing across repaints, because the card that painted in its place
 * is the same recording at the same spot. Null when nothing is parked.
 */
interface ParkedVoicePlayback {
  id: string;
  positionMs: number;
  durationMs: number;
}

let parkedPlayback: ParkedVoicePlayback | null = null;
let playbackAttemptToken = 0;

/**
 * Stops the playing recording, if any — and any parked one with it: this
 * is the user-intent exit (the pause click, a note switch, another card
 * starting), and resuming after it would replay a moment the user
 * silenced. The chrome's visual state resets only while it is still
 * connected (a repaint may have replaced it).
 */
export function stopVoicePlayback(): void {
  playbackAttemptToken += 1;
  parkedPlayback = null;
  if (!activeVoicePlayer) {
    return;
  }
  const { wrapper, audio, durationMs, wave, time } = activeVoicePlayer;
  activeVoicePlayer = null;
  const total =
    durationMs > 0
      ? durationMs
      : Number.isFinite(audio.duration) && audio.duration > 0
        ? Math.round(audio.duration * 1000)
        : 0;
  audio.pause();
  audio.src = '';
  if (wrapper.isConnected) {
    wrapper.classList.remove('voice-playing');
    paintWaveProgress(wave, 0);
    if (time) {
      time.textContent = total > 0 ? `0:00 / ${formatVoiceClock(total)}` : 'voice note';
    }
  }
}

/**
 * Parks the playing recording for the next paint: the card the player
 * drove was (or is about to be) replaced by a repaint of the same note
 * — the position survives, the element does not. The next decoration
 * pass that finds the recording's card picks the playhead back up.
 */
function parkVoicePlayback(): void {
  const player = activeVoicePlayer;
  if (!player) {
    return;
  }
  const card = player.wrapper.querySelector('audio[src^="padify-att:"]');
  const id = card ? transcriptIdOf(card as HTMLElement) : '';
  if (id) {
    parkedPlayback = {
      id,
      positionMs: Math.max(0, player.audio.currentTime * 1000),
      durationMs: player.durationMs,
    };
  }
  player.audio.pause();
  activeVoicePlayer = null;
  player.wrapper.classList.remove('voice-playing');
}

async function resolveVoiceUrl(id: string): Promise<string | null> {
  const cached = cache().get(id);
  if (cached !== undefined) {
    return cached;
  }
  const loadLocal = playbackDeps.loadLocal ?? getAttachmentBlob;
  const loadRemote = playbackDeps.loadRemote ?? fetchAttachment;
  const local = await loadLocal(id);
  const blob = local ?? (await loadRemote(id));
  if (!blob) {
    return null;
  }
  if (!local) {
    // Another device's bytes: cache them locally for offline, best-effort,
    // exactly like the image resolver's lazy pull.
    try {
      await putAttachment(
        {
          id,
          name: `${id}.audio`,
          mime: blob.type || 'application/octet-stream',
          size: blob.size,
        },
        blob,
      );
    } catch {
      // A degraded store still gets this session's playback.
    }
  }
  return cache().put(id, blob);
}

/**
 * Starts (or resumes) playback for one card. Only one recording plays at
 * a time — starting one stops the previous, like every music player.
 */
async function toggleVoiceCardPlayback(wrapper: HTMLElement): Promise<void> {
  const card = wrapper.querySelector('audio[src^="padify-att:"]');
  const ref = card?.getAttribute('src') ?? '';
  const id = ref.startsWith('padify-att:') ? ref.slice('padify-att:'.length) : '';
  if (!id) {
    return;
  }
  if (activeVoicePlayer?.wrapper === wrapper) {
    stopVoicePlayback();
    return;
  }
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

  await startVoicePlayer(wrapper, card as HTMLElement, url);
}

/**
 * Wires and starts the one active player for a card — the shared engine
 * of the toggle click and the post-repaint resume. `startAtMs` only ever
 * arrives from a parked position; setting currentTime on a fresh element
 * (HAVE_NOTHING) sets its default playback start position per the media
 * spec, so the seek is safe before any metadata lands.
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
  const playerAudio = new Audio(url);
  if (startAtMs > 0) {
    try {
      playerAudio.currentTime = startAtMs / 1000;
    } catch {
      // The default-start rule above should own it; a refusing element
      // simply plays from zero — a resume that skips back a beat beats
      // no resume at all.
    }
  }
  const wave = wrapper.querySelector<HTMLElement>('.padify-voice-wave');
  const time = wrapper.querySelector<HTMLElement>('.padify-voice-time');
  const player: ActiveVoicePlayer = {
    wrapper,
    audio: playerAudio,
    durationMs: readCardDurationMs(card),
    wave,
    time,
  };
  activeVoicePlayer = player;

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
    const played = rawTotal > 0 ? Math.min(rawTotal, rawPlayed) : rawPlayed;
    const fraction = rawTotal > 0 ? Math.min(1, played / rawTotal) : 0;
    paintWaveProgress(wave, fraction);
    if (time) {
      time.textContent = `${formatVoiceClock(played)} / ${rawTotal > 0 ? formatVoiceClock(rawTotal) : '…'}`;
    }
    if (!wrapper.isConnected) {
      // The card was repainted away mid-play — park the position for
      // the next paint instead of falling silent: the user was LISTENING,
      // and the edit that caused the repaint never asked them to stop.
      parkVoicePlayback();
    }
  };

  playerAudio.addEventListener('loadedmetadata', paint);
  playerAudio.addEventListener('timeupdate', paint);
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
    wrapper.classList.remove('voice-playing');
    paintWaveProgress(wave, 0);
    if (time) {
      time.textContent = total > 0 ? `0:00 / ${formatVoiceClock(total)}` : 'voice note';
    }
  });

  wrapper.classList.add('voice-playing');
  paint();
  try {
    await playerAudio.play();
  } catch {
    if (activeVoicePlayer !== player) {
      // Stopped or superseded while play() was resolving (AbortError) — never
      // complain to the user about their own pause or note switch.
      return;
    }
    stopVoicePlayback();
    showToast('The recording could not play. Try again.');
  }
}

// ---------------------------------------------------------------------------
// Decoration — the post-paint pass (math's renderMathIn pattern)
// ---------------------------------------------------------------------------

/** The decorative waveform's bar count — dense enough to read as audio,
 *  sparse enough that every bar keeps its own pixel at the card's width. */
const WAVE_BARS = 34;

/** A stable 32-bit hash of the attachment id — the card's waveform shape
 *  derives from it, so the same recording wears the same bars on every
 *  paint, reload and device. A random shape per paint would flicker on
 *  every absorb; an id-keyed one is as stable as the note it rides in. */
function hashAttachmentId(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** The waveform's bars — heights from a deterministic LCG walk shaped by
 *  a gentle envelope (shorter at the ends, full through the middle),
 * clamped to a 30-100% band so no bar vanishes. Purely decorative: no
 * bytes are decoded to draw it, which is why it may be painted fully
 * offline the moment the card exists. */
function buildWaveBars(wave: HTMLElement, id: string): void {
  let seed = hashAttachmentId(id) || 1;
  for (let i = 0; i < WAVE_BARS; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const jitter = (seed >>> 16) / 65535;
    const envelope = 0.6 + 0.4 * Math.sin(Math.PI * (i / (WAVE_BARS - 1)));
    const height = Math.round(30 + 70 * Math.min(1, (0.35 + 0.65 * jitter) * envelope));
    const bar = document.createElement('i');
    bar.style.setProperty('--h', `${height}%`);
    bar.style.setProperty('--i', String(i));
    wave.append(bar);
  }
}

/** Paints the waveform's progress: the CSS variable carries the played
 *  region's width, and the bars to the playhead's left flip to the played
 *  ink one by one (the flat repeating-gradient the wave used to be
 *  couldn't vary bar heights; the bars can't compute their own half —
 *  the paint pass owns the flip). */
function paintWaveProgress(wave: HTMLElement | null, fraction: number): void {
  wave?.style.setProperty('--p', String(fraction));
  const bars = wave?.querySelectorAll<HTMLElement>('i');
  if (!bars || bars.length === 0) {
    return;
  }
  const playedBars = Math.round(fraction * bars.length);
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
 * The live card. Chromium's UA stylesheet answers `audio:not([controls])`
 * with `display: none !important` — and under CSS's cascade, UA-important
 * beats author-important, so the bare element can never be shown. The
 * math-shell pattern solves it the same way it solves KaTeX: the paint
 * pass WRAPS the stored element in live-only chrome, and the sanitizer
 * dissolves the wrapper on every absorb — the wrapper is a FIGURE, a tag
 * OUTSIDE the subset, so the walk unwraps it to its children and the bare
 * audio is what the model keeps. The wrapper carries the visuals:
 *
 *   <figure class="padify-voice" contenteditable="false">
 *     <audio src="padify-att:…" data-duration="…"></audio>   ← the hook
 *     <span class="padify-voice-btn"></span>                 ← play/pause
 *     <span class="padify-voice-wave"></span>                ← the bars
 *     <span class="padify-voice-time">0:00 / 0:42</span>
 *   </figure>
 *
 * Idempotent: a card whose parent is already the wrapper is skipped.
 */
export function decorateVoiceNotes(root: HTMLElement): void {
  // Synchronous repaint park: ModelPort.paint() replaces root's children before
  // any async timeupdate runs, so park an active disconnected player now before
  // scanning the freshly painted cards below.
  if (activeVoicePlayer && !activeVoicePlayer.wrapper.isConnected) {
    parkVoicePlayback();
  }

  const cards = root.querySelectorAll<HTMLElement>('audio[src^="padify-att:"]');
  cards.forEach((card) => {
    // The preload gate (issue #173, closed): the browser probes a card's
    // src as it enters the DOM, and the src is the unresolvable
    // `padify-att:` ref by design — the probe was the console CSP-spam
    // every voice-note user saw. One attribute, set on every pass, keeps
    // the probe off (playback rides the blob: URL the player resolves;
    // the stored model strips the attribute on absorb and the model is
    // unchanged, so setting it never repaints).
    if (card.getAttribute('preload') !== 'none') {
      card.setAttribute('preload', 'none');
    }

    const parent = card.parentElement;
    if (parent?.classList.contains('padify-voice')) {
      return;
    }

    const durationMs = readCardDurationMs(card);
    const wrapper = document.createElement('figure');
    wrapper.className = 'padify-voice';
    wrapper.setAttribute('contenteditable', 'false');

    const button = document.createElement('span');
    button.className = 'padify-voice-btn';
    const wave = document.createElement('span');
    wave.className = 'padify-voice-wave';
    buildWaveBars(wave, transcriptIdOf(card));
    const time = document.createElement('span');
    time.className = 'padify-voice-time';
    // The stored duration paints before any bytes load — the card is
    // honest about its length even fully offline.
    time.textContent = durationMs > 0 ? `0:00 / ${formatVoiceClock(durationMs)}` : 'voice note';

    // The transcription affordance: the chip rides after the clock; the
    // panel is built lazily. Both live inside the wrapper — the
    // sanitizer's voice verdict admits ONLY the audio child, so neither
    // can ever walk into the stored note.
    const chip = buildTranscribeChip();
    const chipActivate = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
      void handleTranscribeChipClick(wrapper, card);
    };
    chip.addEventListener('click', chipActivate);
    chip.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        chipActivate(event);
      }
    });

    // The wrapper takes the card's place; the card rides inside as the
    // first child (the browser hides it — no controls attribute).
    parent?.insertBefore(wrapper, card);
    wrapper.append(card, button, wave, time, chip);

    wrapper.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void toggleVoiceCardPlayback(wrapper);
    });

    // The repaint contract: a card that painted IN PLACE of a card whose
    // panel was open re-opens that panel, and a card that painted in
    // place of one that was PLAYING picks the playhead back up. The
    // interruption an undo caused should read like a beat, not like the
    // feature falling over.
    restoreOpenPanel(wrapper, card);
    const parked = parkedPlayback;
    if (parked && parked.id === transcriptIdOf(card)) {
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
          return; // superseded or missing — silence is honest there
        }
        await startVoicePlayer(wrapper, card, url, parked.positionMs);
      })();
    }

    void hydrateTranscribeChrome(wrapper, card);
  });

  // If the playing card was removed (undo/delete/clear) rather than repainted,
  // clear the parked state so later restoration doesn't unexpectedly auto-play.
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

function buildTranscribeChip(): HTMLElement {
  const chip = document.createElement('span');
  chip.className = 'padify-voice-transcribe';
  chip.setAttribute('role', 'button');
  chip.setAttribute('tabindex', '0');
  chip.textContent = 'Transcribe';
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
 * decoration (the cache read is async — a repaint mid-read simply
 * re-hydrates) and on every phase event and ticker tick.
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
  paintChipFromPhase(chip, phase);

  if (phase.state === 'idle') {
    const cached = await getTranscriptText(id);
    if (!wrapper.isConnected || !chip.isConnected) {
      return;
    }
    if (cached !== null && chip.dataset.phase !== 'busy') {
      chip.textContent = 'Transcript';
      chip.classList.add('voice-chip-done');
      chip.setAttribute(
        'aria-label',
        cached === '' ? 'View transcript — nothing was heard' : 'View transcript',
      );
    }
  }
}

function paintChipFromPhase(chip: HTMLElement, phase: TranscribePhase): void {
  chip.classList.toggle('voice-chip-done', false);
  chip.dataset.phase =
    phase.state === 'loading' || phase.state === 'transcribing' ? 'busy' : phase.state;
  switch (phase.state) {
    case 'loading':
      chip.textContent =
        phase.progress === null || !Number.isFinite(phase.progress)
          ? 'Loading model…'
          : `Loading model ${Math.round(phase.progress)}%`;
      chip.setAttribute('aria-label', 'The transcription model is loading — click to cancel');
      break;
    case 'transcribing':
      chip.textContent = `Transcribing… ${formatVoiceClock(Date.now() - phase.startedAt)}`;
      chip.setAttribute('aria-label', 'Transcription is running — click to cancel');
      break;
    case 'error':
      chip.textContent = 'Retry';
      chip.setAttribute('aria-label', 'Transcription failed — open for details');
      break;
    default:
      chip.textContent = 'Transcribe';
      chip.setAttribute('aria-label', 'Transcribe this recording');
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

/** The tier the chooser remembered (the settings choke point owns the
 *  write). Legacy keys migrate; unknown values degrade to the default. */
function rememberedTranscribeModel(): TranscribeModelKey {
  return migrateTranscribeModelKey(getSetting(TRANSCRIBE_MODEL_SETTING));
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
  {
    const card = wrapper.querySelector<HTMLElement>('audio[src^="padify-att:"]');
    if (card) {
      rememberOpenPanel(transcriptIdOf(card), 'panel');
    }
  }

  const header = document.createElement('div');
  header.className = 'padify-voice-transcript-head';
  const title = document.createElement('span');
  title.textContent = 'Transcript';
  header.append(
    title,
    panelActionButton('Close', () => closePanel(wrapper)),
  );

  const body = document.createElement('div');
  body.className = 'padify-voice-transcript-text';
  body.textContent = record.text === '' ? '(nothing was heard)' : record.text;

  const actions = document.createElement('div');
  actions.className = 'padify-voice-transcript-actions';
  const rerun = (): void => {
    // Re-running pays the CURRENT setting's engine — the words get
    // overwritten by whichever engine Settings names, and the tag below
    // reports it honestly. Changing engines is a Settings act now: the
    // panel's re-run is never a re-choose.
    closePanel(wrapper);
    const current = wrapper.querySelector<HTMLElement>('audio[src^="padify-att:"]');
    if (current) {
      startRunWithRememberedModel(wrapper, transcriptIdOf(current));
    }
  };
  actions.append(
    panelActionButton('Copy', () => {
      void navigator.clipboard
        .writeText(body.textContent ?? '')
        .then(() => showToast('Transcript copied.'))
        .catch(() => showToast('The transcript could not be copied.'));
    }),
    panelActionButton('Insert into note', () => {
      if (insertTranscriptIntoNote(body.textContent ?? '', wrapper)) {
        closePanel(wrapper);
      } else {
        showToast('The transcript could not be inserted into the note.');
      }
    }),
    panelActionButton('Re-transcribe', rerun),
  );

  const hint = document.createElement('div');
  hint.className = 'padify-voice-transcript-hint';
  hint.textContent = 'Machine transcript — check it before you keep it.';

  // The engine tag: the words always say which engine produced them —
  // the cache-invalidation answer (a tier change re-runs instead of
  // serving stale base-tier words under a small-tier claim).
  const tag = document.createElement('div');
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

  panel.append(header, body, actions, hint, tag);
}

// ---------------------------------------------------------------------------
// The tier chooser — the accuracy upgrade's one door
// ---------------------------------------------------------------------------

const TRANSCRIBE_MODEL_SETTING = 'userChosenTranscribeModel';

/**
 * The model chooser: the panel the FIRST transcription opens — the one
 * time the user picks an engine. Radio rows for every registry rung
 * (labels and HONEST sizes — the real count streams during the
 * download; the WebGPU rung sits disabled with its reason where the
 * browser cannot run it), one privacy line, one Start. The choice rides
 * the settings choke point and stays there — afterwards every click just
 * runs, and changing the engine is a Settings act.
 */
function openModelChooser(wrapper: HTMLElement, id: string): void {
  const panel = ensurePanel(wrapper);
  wrapper.classList.add(TRANSCRIPT_PANEL_OPEN_CLASS);
  rememberOpenPanel(id, 'chooser');
  panel.textContent = '';

  const head = document.createElement('div');
  head.className = 'padify-voice-transcript-head';
  const title = document.createElement('span');
  title.textContent = 'Pick a transcription engine';
  head.append(
    title,
    panelActionButton('Dismiss', () => closePanel(wrapper)),
  );

  const privacy = document.createElement('div');
  privacy.className = 'padify-voice-transcript-hint';
  privacy.textContent =
    'Whisper models run on this device — the audio never leaves your browser. Browser uses your browser’s built-in speech service.';

  // The remembered rung pre-selects — but never one this browser cannot
  // run (a setting carried from a WebGPU browser degrades to the default
  // HERE, in the one panel built to change it).
  const remembered = rememberedTranscribeModel();
  let chosen = transcribeModelAvailable(remembered) ? remembered : DEFAULT_TRANSCRIBE_MODEL;
  const picker = document.createElement('div');
  picker.className = 'padify-voice-model-picker';
  picker.setAttribute('role', 'radiogroup');
  picker.setAttribute('aria-label', 'Transcription engine');
  const rows = new Map<TranscribeModelKey, HTMLElement>();
  const startLabel = (): string =>
    `Transcribe · ${formatTranscribeSizeHint(TRANSCRIBE_MODELS[chosen].sizeHintMb)}`;
  const startAction = panelActionButton(startLabel(), () => startRun());
  const select = (model: TranscribeModelKey): void => {
    if (!transcribeModelAvailable(model)) {
      return;
    }
    chosen = model;
    for (const [key, element] of rows) {
      element.setAttribute('aria-checked', String(key === model));
      element.classList.toggle('is-chosen', key === model);
    }
    // The start button names the download it is about to ask for — the
    // label moves with the choice, never behind it.
    startAction.textContent = startLabel();
  };
  for (const model of Object.values(TRANSCRIBE_MODELS)) {
    const available = transcribeModelAvailable(model.key);
    const row = document.createElement('span');
    row.className = 'padify-voice-model-option';
    row.setAttribute('role', 'radio');
    row.setAttribute('tabindex', available ? '0' : '-1');
    row.setAttribute('aria-checked', String(available && chosen === model.key));
    if (!available) {
      row.classList.add('is-unavailable');
      row.setAttribute('aria-disabled', 'true');
    } else if (chosen === model.key) {
      row.classList.add('is-chosen');
    }
    const name = document.createElement('strong');
    name.textContent = `${model.label} · ${formatTranscribeSizeHint(model.sizeHintMb)}`;
    const blurb = document.createElement('small');
    blurb.textContent = available
      ? model.blurb
      : `${model.blurb} Unavailable here — ${transcribeModelUnavailableReason(model.key)}.`;
    row.append(name, blurb);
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
      }
    });
    rows.set(model.key, row);
    picker.append(row);
  }

  // Probe the real WebGPU adapter asynchronously so browsers that expose
  // `navigator.gpu` without any GPU adapter disable Max before downloading 1.6 GB.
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
      blurb.textContent = `${TRANSCRIBE_MODELS.max.blurb} Unavailable here — ${transcribeModelUnavailableReason('max')}.`;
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
  const actions = document.createElement('div');
  actions.className = 'padify-voice-transcript-actions';
  actions.append(startAction);

  const changeAnytime = document.createElement('div');
  changeAnytime.className = 'padify-voice-transcript-hint';
  changeAnytime.textContent = 'You pick this once — change it anytime in Settings.';

  panel.append(head, privacy, picker, actions, changeAnytime);
}

function openErrorPanel(wrapper: HTMLElement, message: string): void {
  const panel = ensurePanel(wrapper);
  wrapper.classList.add(TRANSCRIPT_PANEL_OPEN_CLASS);
  {
    const card = wrapper.querySelector<HTMLElement>('audio[src^="padify-att:"]');
    if (card) {
      rememberOpenPanel(transcriptIdOf(card), 'error');
    }
  }
  panel.textContent = '';

  // The failure has a face now, not a wall of red: a mark, a one-line
  // headline, and the engine's raw detail as the quiet second line (the
  // exact text the phase reported — kept verbatim under
  // .padify-voice-transcript-text, the class the error path has always
  // owned, so the detail stays selectable and copyable).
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
      // The retry pays the SAME engine the failed run asked for — the
      // remembered setting. (The old path dropped the model argument,
      // silently downgrading every retry after an accurate-engine
      // failure back to the default.)
      startRunWithRememberedModel(wrapper, transcriptIdOf(current));
    }
  };
  actions.append(
    panelActionButton('Try again', retry),
    panelActionButton('Dismiss', () => closePanel(wrapper)),
  );

  panel.append(frame, actions);
}

function panelActionButton(label: string, onClick: () => void): HTMLElement {
  const action = document.createElement('span');
  action.className = 'padify-voice-action';
  action.setAttribute('role', 'button');
  action.setAttribute('tabindex', '0');
  action.textContent = label;
  const activate = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  };
  action.addEventListener('click', activate);
  action.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      activate(event);
    }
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
  recordBar().attr('hidden', 'hidden');
}

/** The elapsed MM:SS on the bar, refreshed twice a second. */
function startClock(session: VoiceCaptureSession): void {
  const paint = (): void => {
    const elapsed = session.elapsedMs();
    $('#voiceRecordTime').text(formatVoiceClock(elapsed));
    // The seatbelt: past the guard the take is in discard territory —
    // stop through the normal path (it stores what arrived; the cap
    // check still rules).
    if (elapsed >= MAX_RECORDING_MS) {
      void finishVoiceRecording();
    }
  };
  paint();
  clockTimer = setInterval(paint, 500);
}

function startWave(session: VoiceCaptureSession): void {
  const bars = recordBar().get(0)?.querySelectorAll<HTMLElement>('.voice-bar-wave i') ?? [];
  if (bars.length === 0) {
    return;
  }
  session.onLevel((level) => {
    // Staggered peaks: the live bar breathes like the dictation wave,
    // driven by the actual mic level instead of a CSS loop.
    for (let i = 0; i < bars.length; i += 1) {
      const falloff = 1 - Math.abs(i - (bars.length - 1) / 2) / bars.length;
      const height = Math.max(12, Math.min(100, level * 100 * (0.6 + 0.8 * falloff)));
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
      // An empty take is a user shrug (clicked stop twice, said nothing) —
      // the other reasons deserve their honest copy.
      if (result.reason !== 'empty') {
        showToast(voiceFailureMessage(result.reason));
      }
      return;
    }

    const port = getEditorPort();
    if (!port) {
      showToast(voiceFailureMessage('failed'));
      return;
    }
    // The caret may have drifted (or never entered #note if the user clicked
    // the toolbar mic before clicking the surface) — park it inside first.
    port.focus();
    port.ensureCaretInside();
    if (!port.insertVoiceCard(padifyAttRef(result.id), result.durationMs)) {
      showToast('The recording could not be inserted into the note.');
      return;
    }
    // The typed op repaints the model — and paint runs the decoration pass,
    // so the card is wired the moment it lands.
  } finally {
    stoppingRecording = false;
  }
}

/**
 * Starts a recording session for the ACTIVE rich note. Every guard says
 * no in a toast instead of failing silently — the same contract voice
 * typing keeps.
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
  // Release any live voice-typing session before opening the recorder mic.
  document.dispatchEvent(new CustomEvent('padify:voice-recording-starting'));

  try {
    const start = await startVoiceCapture();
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
    recordBar().removeAttr('hidden');
    startWave(session);
    startClock(session);
  } finally {
    startingRecording = false;
  }
}

/**
 * Toggled by the rich toolbar's mic button; Escape cancels while a
 * session is open.
 */
export function toggleVoiceRecording(): void {
  if (activeSession) {
    void finishVoiceRecording();
  } else {
    void startVoiceRecordingFromToolbar();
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
 * spill across notes. Cancels quietly (the take was for the note the
 * user just left) and silences playback.
 */
export function handleTabSwitchedWhileVoiceActive(): void {
  stopVoicePlayback();
  const wasActive = activeSession !== null || startingRecording;
  cancelVoiceRecording();
  if (wasActive) {
    showToast('Voice recording stopped — you switched notes.');
  }
}

/**
 * Wires the bar's buttons and the Escape path (the session starts from
 * the rich toolbar's mic; the card lands through the engine's typed op).
 */
export function initVoiceRecording(): void {
  $('#voiceRecordStop').on('click', (event) => {
    event.preventDefault();
    void finishVoiceRecording();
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
  openPanelStates.clear();
  splicedAnchor = null;
  playbackDeps = deps;
  urlCache = null;
}
