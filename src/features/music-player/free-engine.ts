import { FreeMusicError, resolveTrackStream, type ResolvedStream } from './music/client';
import type { CatalogTrack } from './types';
import { trackArtistNames } from './helpers';
import { isAmbientTrack } from './ambient';
import {
  CROSSFADE_MS,
  MIN_OVERLAP_MS,
  crossfadeWindowOpen,
  fadeOutVolume,
  fadeInVolume,
} from './crossfade';

/**
 * The free engine — the `<audio>` element and the resolve/retry/fallback
 * machine that feeds it, extracted from the controller verbatim.
 *
 * The engine owns exactly one thing: turning "play this track" into sound
 * without a login, deciding between a resolved full stream, one fresh
 * retry, and the public 30-second preview. Everything the user sees —
 * the player bar, rows, queue, toasts — stays in the controller and is
 * reached through {@link FreeEngineEvent} notifications, so the engine
 * has no UI imports and is pinnable in tests with a fake element.
 *
 * Guarantees preserved from the controller era:
 * - A stale resolve never overwrites a newer track (the token guard).
 * - A failed resolve is retried exactly once, cache-busted.
 * - The preview is the last resort, and only when one exists.
 *
 * The hybrid audio cache hooks in here at exactly two seams: a cached
 * track is looked up before the resolve machinery ever wakes (so a
 * repeat play is instant, offline, and invisible to the API host), and
 * a blob that fails to play is dropped and re-resolved like any other
 * dead source (a cached copy is only ever a shortcut, never a trap).
 *
 * The crossfade adds the second element: in the current track's last
 * ~2.5s the engine asks the host what plays next, resolves that
 * track's source (the cache fast lane first — the midpoint prefetch
 * usually left the bytes), and starts it *underneath* at a sqrt ramp
 * while the outgoing element ramps out. When the outgoing element ends,
 * the advance that follows (`playTrack` of the same track) is an
 * *adoption* — the element that was already fading in simply becomes
 * the active one; nothing reloads, nothing re-resolves. Any manual act
 * (a seek, a pause, a switch to another track, a stop) dissolves the
 * fade instead of freezing it half-done.
 */

export type FreeEngineMode = 'resolve' | 'preview';

/** Everything the engine needs from its host (the controller). */
export interface FreeEngineHost {
  /** The persisted volume (0..1), applied when the audio element is created. */
  volume(): number;
  /**
   * Whether this deployment's API can resolve full streams. The host is
   * expected to check lazily (once) — the engine asks before every play.
   */
  canResolve(): Promise<boolean>;
  /**
   * The track the engine should consider current, or null when the free
   * engine is not the active source (the controller folded the old
   * `source !== 'free'` guards into this lookup). Null means: ignore
   * audio-element errors; there is nothing to recover.
   */
  activeFreeTrack(): CatalogTrack | null;
  /** The hybrid cache's fast lane: this device's own bytes for a track,
   *  or null when it holds none. Optional so cache-less hosts (and the
   *  engine's own tests) run exactly as before. */
  cachedAudio?(trackId: string): Promise<Blob | null>;
  /** Drops a cached track whose blob failed to play, so the recovery
   *  re-resolves instead of hitting the same corrupt entry forever. */
  dropCachedAudio?(trackId: string): void;
  /**
   * The crossfade's target: the track to fade in as the current one
   * runs out, or null when the host declines — a sleep timer's "this
   * was the last song", the queue's dry end with nothing to autoplay,
   * preview mode. Asked at most once per played source, a beat before
   * the overlap would begin. Optional: a host without it simply never
   * crossfades.
   */
  crossfadeTarget?(): CatalogTrack | null;
  /** The clock the fade ramps read. Optional; Date.now by default. */
  now?(): number;
  /**
   * Schedules one fade step, returning its cancel. Optional; the
   * engine falls back to requestAnimationFrame (setTimeout as a last
   * resort). Tests drive the queue by hand.
   */
  scheduleFadeStep?(step: () => void): () => void;
  /** Synchronous notification of engine state changes. */
  notify(event: FreeEngineEvent): void;
}

export type FreeEngineEvent =
  | { kind: 'resolving'; track: CatalogTrack }
  /** The first resolve failed; one cache-busted retry is in flight. */
  | { kind: 'retrying' }
  /** A full stream resolved and is about to load. */
  | { kind: 'stream'; track: CatalogTrack }
  /** The crossfade began: the next track is now audible underneath the
   *  outgoing one, and the bar may already tell the truth about it. */
  | { kind: 'crossfade'; track: CatalogTrack }
  /** Falling back to the public 30-second preview. */
  | { kind: 'preview'; track: CatalogTrack; message: string }
  /** Neither stream nor preview is available. */
  | { kind: 'unavailable'; message: string }
  /** The audio element started or stopped playing. */
  | { kind: 'playback'; playing: boolean }
  /** Remote stream is actively buffering / stalling mid-playback. */
  | { kind: 'buffering'; buffering: boolean }
  | { kind: 'time' }
  | { kind: 'metadata' }
  | { kind: 'ended' }
  /** The browser blocked autoplay; the user must tap play. */
  | { kind: 'autoplay-blocked' };

/** One running fade: the elements, the clock, and the cancel handle. */
interface FadeState {
  /** The outgoing element (the current active one at fade start). */
  from: HTMLAudioElement;
  /** Epoch ms when the overlap began. */
  startedAt: number;
  /** The overlap's length — the remaining tail, capped at CROSSFADE_MS. */
  durationMs: number;
  /** Cancels the scheduled step, when one is pending. */
  cancelStep?: () => void;
}

export class FreeEngine {
  private audio: HTMLAudioElement | null = null;
  private engineMode: FreeEngineMode = 'resolve';
  /** Guards against a stale resolve overwriting a newer track. */
  private resolveToken = 0;
  private activeTrackUri: string | null = null;
  private resolveRetryCount = 0;
  /** Latest stream resolution + whether silent proxy failover has already run. */
  private currentStream: ResolvedStream | null = null;
  private usedProxyForCurrentTrack = false;
  private failedVideoIds: string[] = [];
  private triedAlternateUrls = new Set<string>();
  /** Remote buffering / stall recovery timer. */
  private stallTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStallTime = -1;
  private bufferingState = false;
  /** The object URL of the blob currently feeding the element, if any —
   *  revoked the moment it stops being the source. Blob URLs are the one
   *  src this engine hands out that it can also afford to clean up. */
  private objectUrl: string | null = null;

  // ---- the crossfade's second element ----
  /** The incoming element — the track fading *under* the active one. */
  private incoming: HTMLAudioElement | null = null;
  /** What the incoming element is playing. */
  private incomingTrack: CatalogTrack | null = null;
  /** The object URL feeding the incoming element, when it is a blob. */
  private incomingObjectUrl: string | null = null;
  /** The running (or just-finished) fade; null once the ramp is done or
   *  when no fade is in flight. */
  private fade: FadeState | null = null;
  /** True once the incoming element is actually sounding — the handover
   *  is real and will be adopted at 'ended'. False while the crossfade
   *  is still resolving, which is when an 'ended' must dissolve it. */
  private incomingAudible = false;
  /** One fade attempt per played source (the trigger's once-guard). */
  private crossfadeIssuedForSource = false;
  /** The user's volume level as the engine knows it (setVolume keeps it
   *  in sync); the fade ramps are always relative to it. */
  private userVolume: number | null = null;

  constructor(private readonly host: FreeEngineHost) {}

  // ---- facts for the controller (the player bar reads these) ----

  get mode(): FreeEngineMode {
    return this.engineMode;
  }

  get isPlaying(): boolean {
    return this.audio !== null && !this.audio.paused;
  }

  get hasSource(): boolean {
    return this.audio !== null && this.audio.src !== '';
  }

  /** True once any resolve started this session (the prev-button guard). */
  get hasResolved(): boolean {
    return this.resolveToken > 0;
  }

  get positionMs(): number {
    const audio = this.audio;
    if (audio && audio.src) return audio.currentTime * 1000;
    return 0;
  }

  /** The element's own duration, or null when it has nothing useful. */
  get audioDurationMs(): number | null {
    const audio = this.audio;
    if (audio && audio.src && Number.isFinite(audio.duration) && audio.duration > 0) {
      return audio.duration * 1000;
    }
    return null;
  }

  // ---- transport ----

  /** Starts the play flow for a track (the free source's play path). */
  async playTrack(track: CatalogTrack): Promise<void> {
    this.resolveRetryCount = 0;
    this.currentStream = null;
    this.usedProxyForCurrentTrack = false;
    this.failedVideoIds = [];
    this.triedAlternateUrls.clear();
    this.clearStallWatchdog();
    this.setBuffering(false);
    this.engineMode = 'resolve';
    this.activeTrackUri = track.uri;
    const token = ++this.resolveToken;

    // The crossfade's landing: when the engine is already sounding
    // exactly this track on the incoming element, the switch is an
    // adoption — the active slot moves over without a reload, and the
    // resolve machinery never wakes.
    if (this.adoptIncoming(track)) return;

    this.cancelCrossfade();
    if (this.audio) {
      this.revokeBlobSource();
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
      this.crossfadeIssuedForSource = false;
    }

    this.host.notify({ kind: 'resolving', track });

    // Bundled ambience: play the local file directly and loop it — a
    // 15-second ceiling-fan clip must not "end" and go quiet. Looping also
    // keeps 'ended' (and thus auto-advance) from firing, by design.
    if (isAmbientTrack(track)) {
      const audio = this.ensureAudio();
      this.host.notify({ kind: 'stream', track });
      audio.loop = true;
      this.setRemoteSource(track.local_url ?? '');
      await audio.play().catch(() => {
        if (token === this.resolveToken) this.host.notify({ kind: 'autoplay-blocked' });
      });
      return;
    }

    // The hybrid cache's fast lane, before the capabilities gate on
    // purpose: a song this device already holds plays even while the
    // API is unreachable — the cache is also the player's offline story.
    if (track.id && this.host.cachedAudio) {
      const cached = await this.host.cachedAudio(track.id);
      if (token !== this.resolveToken) return; // a newer track took over
      if (cached) {
        const audio = this.linearAudio();
        this.host.notify({ kind: 'stream', track });
        this.setBlobSource(cached);
        await audio.play().catch(() => {
          if (token === this.resolveToken) this.host.notify({ kind: 'autoplay-blocked' });
        });
        return;
      }
    }

    const canResolve = await this.host.canResolve();
    if (token !== this.resolveToken) return;
    if (!canResolve) {
      this.tryPreviewFallback(track, 'Free playback is not available on this deployment.');
      return;
    }

    try {
      const stream = await resolveTrackStream(this.resolveInput(track));
      if (token !== this.resolveToken) return; // a newer track took over
      this.rememberResolvedStream(stream);
      const audio = this.linearAudio();
      this.host.notify({ kind: 'stream', track });
      this.setRemoteSource(stream.url);
      await audio.play().catch(() => {
        if (token === this.resolveToken) this.host.notify({ kind: 'autoplay-blocked' });
      });
    } catch (err) {
      if (token !== this.resolveToken) return;
      this.handleResolveFailure(track, token, err);
    }
  }

  /** Play/pause toggle for the audio element (the bar's play button). */
  toggle(): void {
    const audio = this.ensureAudio();
    if (audio.paused) void audio.play().catch(() => undefined);
    else {
      // Pausing a half-faded handover would freeze it — dissolve the
      // crossfade instead: the outgoing track returns whole, the
      // incoming one goes away.
      this.cancelCrossfade();
      audio.pause();
    }
  }

  /** Pauses only when actually playing (the SDK takeover path). A pause
   *  of the outgoing track dissolves the crossfade; an already-ended
   *  element (the 'ended' advance, where the adoption is about to
   *  land) is left strictly alone. */
  pauseIfPlaying(): void {
    if (this.audio && !this.audio.paused) {
      this.cancelCrossfade();
      this.audio.pause();
    }
  }

  /** Full stop: invalidate in-flight resolves, drop the source, reset. */
  stop(): void {
    this.cancelCrossfade();
    this.clearStallWatchdog();
    this.setBuffering(false);
    this.currentStream = null;
    this.usedProxyForCurrentTrack = false;
    this.failedVideoIds = [];
    this.triedAlternateUrls.clear();
    this.activeTrackUri = null;
    this.resolveToken++;
    const audio = this.audio;
    if (audio) {
      this.revokeBlobSource();
      audio.removeAttribute('src');
      audio.load();
      this.crossfadeIssuedForSource = false;
    }
  }

  /** Arrow-key seeking: a relative nudge in seconds, uncapped. */
  nudgeSeconds(delta: number): void {
    this.cancelCrossfade(); // a seek invalidates the overlap window
    const audio = this.audio;
    if (audio && audio.src) audio.currentTime = Math.max(0, audio.currentTime + delta);
  }

  setVolume(volume: number): void {
    this.userVolume = volume;
    if (!this.audio) return;
    if (this.fade) {
      this.applyFadeVolumes(this.fadeT());
      return;
    }
    // The fade may already be done while the outgoing element has not
    // ended yet — then the incoming one is the one that is sounding.
    if (this.incomingAudible && this.incoming) {
      this.incoming.volume = volume;
      return;
    }
    this.audio.volume = volume;
  }

  /** Seeks, capping preview playback to its 30-second window. */
  seekToMs(posMs: number): void {
    this.cancelCrossfade(); // a seek invalidates the overlap window
    const audio = this.audio;
    if (audio && audio.src) {
      const max = this.engineMode === 'preview' ? 29.5 : Number.MAX_SAFE_INTEGER;
      audio.currentTime = Math.min(posMs / 1000, max);
    }
  }

  /**
   * The prev-button rule: a track more than 3 seconds in restarts instead
   * of skipping back. Returns whether it restarted.
   */
  restartIfActive(): boolean {
    this.cancelCrossfade(); // the prev button is a manual act
    const audio = this.audio;
    if (audio && audio.src && !audio.paused && audio.currentTime > 3 && this.resolveToken > 0) {
      audio.currentTime = 0;
      return true;
    }
    return false;
  }

  /** Restores the display mode after a reload (paused, no audio created). */
  resetMode(): void {
    this.engineMode = 'resolve';
  }

  /** Dissolves any in-flight crossfade: the outgoing track returns to
   *  full volume, the incoming element and its source are released.
   *  A pause, a seek, a manual switch, a stop — each cancels rather
   *  than freezing a half-faded state. Emits nothing: the fade was
   *  silent housekeeping. */
  cancelCrossfade(): void {
    if (this.audio && this.fade !== null) {
      // Un-fade the surviving track in one step: its volume returns
      // whole (a ramp back is a luxury a cancel does not need).
      this.audio.volume = this.userVolumeValue();
    }
    const fade = this.fade;
    if (fade?.cancelStep) fade.cancelStep();
    this.releaseIncoming();
  }

  // ---- internals -----------------------------------------------------------

  /** Feeds the element a remote URL, releasing any blob URL it replaced. */
  private setRemoteSource(url: string): void {
    this.revokeBlobSource();
    this.ensureAudio().src = url;
    this.crossfadeIssuedForSource = false;
  }

  /** Feeds the element from this device's own copy of the track. */
  private setBlobSource(blob: Blob): void {
    this.revokeBlobSource();
    this.objectUrl = URL.createObjectURL(blob);
    this.ensureAudio().src = this.objectUrl;
    this.crossfadeIssuedForSource = false;
  }

  private revokeBlobSource(): void {
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  private ensureAudio(): HTMLAudioElement {
    if (this.audio) return this.audio;
    const audio = new Audio();
    audio.preload = 'none';
    audio.volume = this.userVolumeValue();
    this.wireAudio(audio);
    this.audio = audio;
    return audio;
  }

  /** The crossfade's second element, created lazily and reused across
   *  advances (each adoption retires the other element to this role). */
  private ensureIncoming(): HTMLAudioElement {
    if (this.incoming) return this.incoming;
    const audio = new Audio();
    audio.preload = 'none';
    audio.volume = 0; // it starts under the outgoing track, silent
    this.wireAudio(audio);
    this.incoming = audio;
    return audio;
  }

  /** The element as a normal (non-looping) track wants it. */
  private linearAudio(): HTMLAudioElement {
    const audio = this.ensureAudio();
    audio.loop = false; // a previous ambience track may have left it on
    return audio;
  }

  /**
   * The one wiring for both elements. The gate is the active check:
   * events from the element that *is* `this.audio` flow exactly as
   * before; events from the incoming element are silent until adoption
   * (its error is the one exception — a failing fade-in is cancelled,
   * never surfaced, so a bad second source degrades to a cut).
   */
  private wireAudio(el: HTMLAudioElement): void {
    const active = (): boolean => el === this.audio;
    el.addEventListener('timeupdate', () => {
      if (!active()) return;
      if (el.currentTime !== this.lastStallTime) {
        this.clearStallWatchdog();
        this.setBuffering(false);
      }
      this.host.notify({ kind: 'time' });
      this.maybeBeginCrossfade(el);
    });
    el.addEventListener('loadedmetadata', () => {
      if (active()) this.host.notify({ kind: 'metadata' });
    });
    el.addEventListener('canplay', () => {
      if (!active()) return;
      this.clearStallWatchdog();
      this.setBuffering(false);
    });
    el.addEventListener('play', () => {
      if (active()) this.host.notify({ kind: 'playback', playing: true });
    });
    el.addEventListener('playing', () => {
      if (!active()) return;
      this.clearStallWatchdog();
      this.setBuffering(false);
      this.host.notify({ kind: 'playback', playing: true });
    });
    el.addEventListener('waiting', () => {
      if (!active() || el.paused || el.loop || !el.src) return;
      this.setBuffering(true);
      this.armStallWatchdog(el);
    });
    el.addEventListener('stalled', () => {
      if (!active() || el.paused || el.loop || !el.src) return;
      this.setBuffering(true);
      this.armStallWatchdog(el);
    });
    el.addEventListener('pause', () => {
      if (!active()) return;
      this.clearStallWatchdog();
      this.setBuffering(false);
      this.host.notify({ kind: 'playback', playing: false });
    });
    el.addEventListener('ended', () => {
      if (!active()) return;
      this.clearStallWatchdog();
      this.setBuffering(false);
      // A crossfade that never became audible must not survive into the
      // advance: the resolve it was waiting on would leave a stray
      // second source. The normal 'ended' path re-resolves from scratch.
      if (this.incoming !== null && !this.incomingAudible) this.cancelCrossfade();
      this.host.notify({ kind: 'ended' });
    });
    el.addEventListener('error', () => {
      if (active()) {
        this.clearStallWatchdog();
        this.setBuffering(false);
        this.handleAudioError();
      } else if (el === this.incoming) {
        this.cancelCrossfade(); // silent decline
      }
    });
  }

  // ---- the crossfade ---------------------------------------------------------

  /**
   * The trigger, riding the active element's own clock: once per played
   * source, when the tail is within the overlap window, ask the host for
   * the target and hand it to the fade. Everything that can decline —
   * no target, ambience, a stalled clock — declines silently; the
   * 'ended' advance is unchanged as the fallback.
   */
  private maybeBeginCrossfade(el: HTMLAudioElement): void {
    if (el !== this.audio) return;
    if (this.engineMode !== 'resolve' || this.crossfadeIssuedForSource) return;
    if (this.incoming !== null || this.fade !== null) return;
    if (!el.src || el.paused || el.loop) return;
    if (!crossfadeWindowOpen(this.positionMs, this.audioDurationMs ?? 0)) return;
    this.crossfadeIssuedForSource = true;
    const target = this.host.crossfadeTarget?.() ?? null;
    if (!target) return;
    void this.crossfadeTo(target);
  }

  /**
   * Fades `track` in under the outgoing one: the cache fast lane first
   * (the midpoint prefetch usually left the bytes), else the resolve —
   * no retry, no preview fallback; a fade that cannot be ready in time
   * simply does not happen. Resolves false when declined or failed; the
   * normal 'ended' advance is then the story, exactly as before.
   */
  private async crossfadeTo(track: CatalogTrack): Promise<boolean> {
    if (this.engineMode !== 'resolve') return false;
    if (isAmbientTrack(track)) return false; // ambience is a hard cut
    const from = this.audio;
    if (!from || !from.src || from.paused) return false;
    const totalMs = this.audioDurationMs;
    if (totalMs === null) return false;
    const tailMs = Math.max(0, totalMs - this.positionMs);
    const fadeMs = Math.min(CROSSFADE_MS, tailMs);
    if (fadeMs < MIN_OVERLAP_MS) return false;

    // Whatever staged an element here must stand down on failure — but
    // never touch whatever took the slot after the world moved on.
    const declined = (): boolean => {
      if (this.incomingTrack === track) this.releaseIncoming();
      return false;
    };

    const to = this.ensureIncoming();
    this.incomingTrack = track;

    let source: { blob: Blob } | { url: string } | null = null;
    if (track.id && this.host.cachedAudio) {
      try {
        const cached = await this.host.cachedAudio(track.id);
        if (cached) source = { blob: cached };
      } catch {
        /* a flaky cache reads as a miss */
      }
    }
    if (!source) {
      try {
        if (!(await this.host.canResolve())) return declined();
        const stream = await resolveTrackStream(this.resolveInput(track));
        source = { url: stream.url };
      } catch {
        return declined();
      }
    }
    if (this.incomingTrack !== track) return false; // superseded mid-resolve

    to.loop = false;
    to.volume = 0;
    if ('url' in source) this.setIncomingRemoteSource(source.url);
    else this.setIncomingBlobSource(source.blob);
    try {
      await to.play();
    } catch {
      return declined();
    }
    if (this.incomingTrack !== track) return false; // superseded mid-play

    this.incomingAudible = true;
    this.fade = {
      from,
      startedAt: this.host.now?.() ?? Date.now(),
      // the overlap is whatever tail remains, floored so the ramp is
      // never a click, capped at the window
      durationMs: Math.max(
        MIN_OVERLAP_MS,
        Math.min(fadeMs, Math.max(0, totalMs - this.positionMs)),
      ),
    };
    this.host.notify({ kind: 'crossfade', track });
    this.runFadeLoop();
    return true;
  }

  /** The ramp: equal-power curves applied on each tick until t = 1,
   *  where the outgoing element rests at silence until it ends and the
   *  incoming one is at full volume — the audible handover is done. */
  private runFadeLoop(): void {
    const fade = this.fade;
    if (!fade) return;
    const step = (): void => {
      if (this.fade !== fade) return; // cancelled, adopted, dissolved
      const t = this.fadeT();
      this.applyFadeVolumes(t);
      if (t >= 1) {
        this.fade = null; // the loop ends; the handover awaits 'ended'
        return;
      }
      fade.cancelStep = this.scheduleStep(step);
    };
    fade.cancelStep = this.scheduleStep(step);
  }

  /** The fade's progress 0..1, read off the injected clock. */
  private fadeT(): number {
    const fade = this.fade;
    if (!fade) return 1;
    const now = this.host.now?.() ?? Date.now();
    return Math.min(1, Math.max(0, (now - fade.startedAt) / fade.durationMs));
  }

  /** Both elements' volumes at fade progress t (equal-power pair). */
  private applyFadeVolumes(t: number): void {
    const fade = this.fade;
    if (!fade || !this.incoming) return;
    fade.from.volume = fadeOutVolume(this.userVolumeValue(), t);
    this.incoming.volume = fadeInVolume(this.userVolumeValue(), t);
  }

  private scheduleStep(step: () => void): () => void {
    const scheduler = this.host.scheduleFadeStep;
    if (scheduler) return scheduler(step);
    if (typeof requestAnimationFrame === 'function') {
      const raf = requestAnimationFrame(step);
      return () => cancelAnimationFrame(raf);
    }
    const timer = setTimeout(step, 100);
    return () => clearTimeout(timer);
  }

  /**
   * The crossfade's landing: the track the fade already brought in
   * becomes the active source — the element swap, the cleanup of the
   * one it replaces, and the state events that keep the controller's
   * receipts (play records, taste rows) honest without a reload.
   */
  private adoptIncoming(track: CatalogTrack): boolean {
    if (!this.incomingAudible || !this.incoming || !this.incomingTrack) return false;
    if (this.incomingTrack.id !== track.id) return false;

    const adopted = this.incoming;
    const adoptedObjectUrl = this.incomingObjectUrl;
    const retired = this.audio;
    const retiredObjectUrl = this.objectUrl;

    this.incoming = null;
    this.incomingTrack = null;
    this.incomingObjectUrl = null;
    this.incomingAudible = false;
    const fade = this.fade;
    if (fade?.cancelStep) fade.cancelStep();
    this.fade = null;

    if (retired && retired !== adopted) {
      retired.pause();
      retired.removeAttribute('src');
      retired.currentTime = 0;
    }
    if (retiredObjectUrl && retiredObjectUrl !== adoptedObjectUrl) {
      URL.revokeObjectURL(retiredObjectUrl);
    }
    this.audio = adopted;
    this.objectUrl = adoptedObjectUrl;
    adopted.volume = this.userVolumeValue(); // the handover is complete
    this.crossfadeIssuedForSource = false; // a fresh source may fade again
    this.activeTrackUri = track.uri;
    this.host.notify({ kind: 'stream', track });
    this.host.notify({ kind: 'playback', playing: !adopted.paused });
    return true;
  }

  /** Feeds the incoming element a remote URL (no blob URL to release). */
  private setIncomingRemoteSource(url: string): void {
    this.incomingObjectUrl = null;
    this.ensureIncoming().src = url;
  }

  /** Feeds the incoming element from this device's own copy of a track. */
  private setIncomingBlobSource(blob: Blob): void {
    this.incomingObjectUrl = URL.createObjectURL(blob);
    this.ensureIncoming().src = this.incomingObjectUrl;
  }

  /** Releases the incoming element entirely: stop, drop the source,
   *  revoke its blob URL, clear the fade state. */
  private releaseIncoming(): void {
    const to = this.incoming;
    this.incoming = null;
    this.incomingTrack = null;
    this.incomingAudible = false;
    const fade = this.fade;
    if (fade?.cancelStep) fade.cancelStep();
    this.fade = null;
    if (this.incomingObjectUrl) {
      URL.revokeObjectURL(this.incomingObjectUrl);
      this.incomingObjectUrl = null;
    }
    if (to) {
      to.pause();
      to.removeAttribute('src');
      to.currentTime = 0;
    }
  }

  private userVolumeValue(): number {
    if (this.userVolume === null) this.userVolume = this.host.volume();
    return this.userVolume;
  }

  private resolveInput(
    track: CatalogTrack,
    exclude?: string[],
  ): {
    trackId: string;
    title: string;
    artist: string;
    durationMs: number | null;
    exclude?: string[];
  } {
    return {
      trackId: track.id,
      title: track.name,
      artist: trackArtistNames(track),
      durationMs: track.duration_ms > 0 ? track.duration_ms : null,
      ...(exclude && exclude.length > 0 ? { exclude } : {}),
    };
  }

  private rememberResolvedStream(stream: ResolvedStream): void {
    this.currentStream = stream;
    this.usedProxyForCurrentTrack = stream.proxyUrl === stream.url;
    this.triedAlternateUrls.add(stream.url);
    if (stream.proxyUrl) this.triedAlternateUrls.add(stream.proxyUrl);
    if (stream.videoId && !stream.cached && !this.failedVideoIds.includes(stream.videoId)) {
      this.failedVideoIds.push(stream.videoId);
    }
  }

  private setBuffering(next: boolean): void {
    if (next === this.bufferingState) return;
    this.bufferingState = next;
    this.host.notify({ kind: 'buffering', buffering: next });
  }

  private clearStallWatchdog(): void {
    if (this.stallTimer !== null) {
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }

  private armStallWatchdog(el: HTMLAudioElement): void {
    this.clearStallWatchdog();
    this.lastStallTime = el.currentTime;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      if (el !== this.audio || el.paused || el.loop || !el.src) return;
      if (el.currentTime !== this.lastStallTime) return;
      this.setBuffering(false);
      this.handleAudioError();
    }, 9_000);
  }

  private handleResolveFailure(track: CatalogTrack, token: number, err: unknown): void {
    // Bundled ambience never resolves through the API — a local file that
    // fails to play is simply unavailable (missing/corrupt file).
    if (isAmbientTrack(track)) {
      this.host.notify({ kind: 'unavailable', message: 'This ambience sound could not play.' });
      return;
    }
    // Instant zero-round-trip failover to alternate full-track backends
    // returned alongside the primary URL before ever re-resolving or falling back.
    if (this.currentStream?.alternates?.length) {
      for (const alt of this.currentStream.alternates) {
        if (this.triedAlternateUrls.has(alt.url)) continue;
        if (alt.proxyUrl && this.triedAlternateUrls.has(alt.proxyUrl)) continue;
        if (alt.videoId && this.failedVideoIds.includes(alt.videoId)) continue;
        this.triedAlternateUrls.add(alt.url);
        if (alt.proxyUrl) this.triedAlternateUrls.add(alt.proxyUrl);
        this.currentStream = {
          ...alt,
          cached: false,
          alternates: this.currentStream.alternates,
        };
        this.usedProxyForCurrentTrack = alt.proxyUrl === alt.url;
        if (alt.videoId && !this.failedVideoIds.includes(alt.videoId)) {
          this.failedVideoIds.push(alt.videoId);
        }
        const audio = this.linearAudio();
        this.host.notify({ kind: 'stream', track });
        this.setRemoteSource(alt.url);
        void audio.play().catch(() => {
          if (token === this.resolveToken) this.host.notify({ kind: 'autoplay-blocked' });
        });
        return;
      }
    }
    if (this.resolveRetryCount >= 2) {
      this.tryPreviewFallback(track, this.describeError(err));
      return;
    }
    this.resolveRetryCount += 1;
    this.host.notify({ kind: 'retrying' });
    this.host
      .canResolve()
      .then((can) => {
        if (!can || token !== this.resolveToken) {
          if (token === this.resolveToken) {
            this.tryPreviewFallback(track, this.describeError(err));
          }
          return;
        }
        resolveTrackStream(this.resolveInput(track, [...this.failedVideoIds]), true)
          .then((stream) => {
            if (token !== this.resolveToken) return;
            this.rememberResolvedStream(stream);
            const audio = this.linearAudio();
            this.host.notify({ kind: 'stream', track });
            this.setRemoteSource(stream.url);
            void audio.play().catch(() => {
              this.host.notify({ kind: 'autoplay-blocked' });
            });
          })
          .catch((retryErr: unknown) => {
            if (token !== this.resolveToken) return;
            this.tryPreviewFallback(track, this.describeError(retryErr));
          });
      })
      .catch(() => {
        if (token === this.resolveToken) {
          this.tryPreviewFallback(track, this.describeError(err));
        }
      });
  }

  /** Last resort: the public 30-second preview, when one exists. */
  private tryPreviewFallback(track: CatalogTrack, message: string): void {
    // A preview that itself fails lands back here via handleAudioError —
    // without the mode guard the same failing src was reassigned in a
    // loop, firing an error → fallback → toast cycle forever.
    if (this.engineMode === 'preview') {
      this.host.notify({ kind: 'unavailable', message: 'That preview could not play.' });
      return;
    }
    if (track.preview_url) {
      this.engineMode = 'preview';
      this.host.notify({ kind: 'preview', track, message });
      const audio = this.linearAudio();
      this.setRemoteSource(track.preview_url);
      void audio.play().catch(() => {
        this.host.notify({ kind: 'autoplay-blocked' });
      });
      return;
    }
    this.host.notify({ kind: 'unavailable', message });
  }

  private describeError(err: unknown): string {
    if (err instanceof FreeMusicError) return err.message;
    if (err instanceof Error && err.message) return err.message;
    return 'Could not play this song.';
  }

  private handleAudioError(): void {
    const track = this.host.activeFreeTrack();
    if (!track) return;
    if (this.activeTrackUri && track.uri !== this.activeTrackUri) return;
    // The active source died mid-fade — the fade against its tail is
    // moot; dissolve it before any recovery runs.
    this.cancelCrossfade();
    // Silent same-origin proxy failover: when a direct CDN URL (e.g.
    // googlevideo) rejects the browser's TLS/IP/CORS Range request, swap
    // straight to the signed /api/music/stream proxy with zero retry flicker
    // or extra /resolve latency.
    if (
      this.engineMode === 'resolve' &&
      !this.usedProxyForCurrentTrack &&
      this.currentStream?.proxyUrl &&
      this.currentStream.proxyUrl !== this.audio?.src &&
      !this.objectUrl
    ) {
      this.usedProxyForCurrentTrack = true;
      this.triedAlternateUrls.add(this.currentStream.proxyUrl);
      const token = this.resolveToken;
      this.setRemoteSource(this.currentStream.proxyUrl);
      void this.linearAudio()
        .play()
        .catch(() => {
          if (token === this.resolveToken) this.host.notify({ kind: 'autoplay-blocked' });
        });
      return;
    }
    // A blob URL that failed is a corrupt cached entry, not a dead
    // remote: drop it from the cache so the recovery below (and every
    // later play of the song) re-resolves fresh instead of re-hitting
    // the same broken bytes.
    if (this.objectUrl && track.id && this.host.dropCachedAudio) {
      this.host.dropCachedAudio(track.id);
    }
    const token = this.resolveToken;
    // The audio element failed on a URL we handed it — re-resolve (fresh
    // with previously broken candidates excluded) or fall back to preview.
    this.handleResolveFailure(track, token, new Error('That stream expired — refreshing.'));
  }
}
