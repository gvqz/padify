import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FreeEngine, type FreeEngineEvent, type FreeEngineHost } from './free-engine';
import { CROSSFADE_SETTING_MS } from './crossfade';
import type { CatalogTrack } from './types';

/**
 * Characterization of the free engine — the resolve/retry/fallback
 * machine, extracted verbatim from the controller. The audio element is
 * faked (jsdom cannot play), the resolve API is mocked, and the host is
 * a spy; what these tests pin is the decision sequence: which events
 * fire, in what order, and what ends up on the element.
 */

vi.mock('./music/client', () => ({
  FreeMusicError: class FreeMusicError extends Error {},
  resolveTrackStream: vi.fn(),
}));

import { resolveTrackStream } from './music/client';

const resolveMock = vi.mocked(resolveTrackStream);

// ---- the fake element ------------------------------------------------------

class FakeAudio {
  src = '';
  volume = 1;
  preload = '';
  paused = true;
  currentTime = 0;
  duration = NaN;
  loop = false;
  playCalls = 0;
  pauseCalls = 0;
  loadCalls = 0;
  removedAttr: string | null = null;
  playShouldReject = false;
  private readonly listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, fn: () => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  dispatch(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }

  play(): Promise<void> {
    this.playCalls++;
    if (this.playShouldReject) {
      return Promise.reject(new Error('Not allowed to call play()'));
    }
    this.paused = false;
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCalls++;
    this.paused = true;
  }

  removeAttribute(name: string): void {
    this.removedAttr = name;
    if (name === 'src') this.src = '';
  }

  load(): void {
    this.loadCalls++;
  }
}

// ---- the fake host ----------------------------------------------------------

class HostSpy implements FreeEngineHost {
  volumeValue = 0.7;
  canResolveValue = true;
  activeTrack: CatalogTrack | null = null;
  events: FreeEngineEvent[] = [];

  readonly volume = vi.fn((): number => this.volumeValue);
  readonly canResolve = vi.fn(async (): Promise<boolean> => this.canResolveValue);
  readonly activeFreeTrack = vi.fn((): CatalogTrack | null => this.activeTrack);
  readonly notify = vi.fn((event: FreeEngineEvent): void => {
    this.events.push(event);
  });
}

/** The cache-armed host — same spy, plus the hybrid cache's two seams.
 *  The default HostSpy deliberately leaves them off: these tests also
 *  pin that the engine runs exactly as before when no cache exists. */
class CacheHostSpy extends HostSpy {
  cachedAudioValue: Blob | null = null;
  droppedCacheKeys: string[] = [];

  readonly cachedAudio = vi.fn(async (): Promise<Blob | null> => this.cachedAudioValue);
  readonly dropCachedAudio = vi.fn((trackId: string): void => {
    this.droppedCacheKeys.push(trackId);
  });
}

/** The crossfade-armed host — same spy, plus the fade's seams: the
 *  target picker, the clock, a hand-driven step queue (no rAF in
 *  jsdom, and no timing flake in the suite), and the D9 duration. */
class FadeHostSpy extends HostSpy {
  crossfadeTargetValue: CatalogTrack | null = null;
  crossfadeMsValue = 2_500; // the legacy default; tests override per-case
  nowValue = 1_000;
  fadeSteps: Array<() => void> = [];

  readonly crossfadeMs = vi.fn((): number => this.crossfadeMsValue);
  readonly crossfadeTarget = vi.fn((): CatalogTrack | null => this.crossfadeTargetValue);
  readonly now = vi.fn((): number => this.nowValue);
  readonly scheduleFadeStep = vi.fn((step: () => void): (() => void) => {
    this.fadeSteps.push(step);
    return () => undefined; // the engine's own fade-state guard suffices
  });
}

function kinds(host: HostSpy): string[] {
  return host.events.map((e) => e.kind);
}

function track(overrides: Partial<CatalogTrack> = {}): CatalogTrack {
  return {
    id: 't-1',
    name: 'Song',
    uri: 'catalog:track:t-1',
    duration_ms: 200_000,
    preview_url: 'https:// previews.example/30s.mp3',
    album: { name: 'Album', images: [] },
    artists: [{ name: 'Artist' }],
    ...overrides,
  } as CatalogTrack;
}

function stream(url: string): {
  url: string;
  videoId: string;
  durationSec: number;
  cached: boolean;
} {
  return { url, videoId: 'v1', durationSec: 200, cached: false };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('FreeEngine', () => {
  let host: HostSpy;
  let engine: FreeEngine;
  let instances: FakeAudio[];
  let rejectNextPlays: boolean;
  let blobSeq = 0;
  let createObjectURL: ReturnType<typeof vi.fn>;
  let revokeObjectURL: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resolveMock.mockReset();
    host = new HostSpy();
    engine = new FreeEngine(host);
    // The #196 probe defers error handling by this long; fast here so
    // every error-path test stays real-time-quick.
    FreeEngine.sinkProbeMs = 5;
    instances = [];
    rejectNextPlays = false;
    blobSeq = 0;
    // jsdom has no URL.createObjectURL — the blob-URL lifecycle is part of
    // what these tests pin now (the cache plays through object URLs).
    createObjectURL = vi.fn((): string => `blob:fake-${(blobSeq += 1)}`);
    revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });
    vi.stubGlobal(
      'Audio',
      class {
        constructor() {
          const a = new FakeAudio();
          a.playShouldReject = rejectNextPlays;
          instances.push(a);
          return a;
        }
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function element(): FakeAudio {
    if (instances.length === 0) throw new Error('no audio element created yet');
    return instances[instances.length - 1];
  }

  describe('the happy path', () => {
    it('resolves, notifies, and plays the stream', async () => {
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(track());

      expect(kinds(host)).toEqual(['resolving', 'stream']);
      const audio = element();
      expect(audio.src).toBe('https://cdn.example/full.mp3');
      expect(audio.preload).toBe('none');
      expect(audio.volume).toBe(0.7);
      expect(audio.playCalls).toBe(1);
      expect(audio.paused).toBe(false);
      expect(engine.hasResolved).toBe(true);
      expect(engine.isPlaying).toBe(true);
    });

    it('emits stream before assigning the source (the subtitle leads)', async () => {
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(track());
      const order: string[] = [];
      host.events.forEach((e, i) => order.push(`${i}:${e.kind}`));
      expect(order[0]).toBe('0:resolving');
      expect(order[1]).toBe('1:stream');
    });
  });

  describe('the token guard', () => {
    it('ignores a stale resolve when a newer track took over', async () => {
      const first = deferred<{
        url: string;
        videoId: string;
        durationSec: number;
        cached: boolean;
      }>();
      resolveMock.mockReturnValueOnce(first.promise);
      resolveMock.mockResolvedValue(stream('https://cdn.example/second.mp3'));

      const p1 = engine.playTrack(track({ id: 'a' }));
      // Let p1 finish canResolve() and enter resolveTrackStream so the stale resolve is genuinely in flight.
      await vi.waitFor(() => expect(resolveMock).toHaveBeenCalledTimes(1));
      const p2 = engine.playTrack(track({ id: 'b' }));
      first.resolve(stream('https://cdn.example/first.mp3'));
      await Promise.all([p1, p2]);

      expect(element().src).toBe('https://cdn.example/second.mp3');
      // No 'stream' event for the stale first track — only resolving×2 + stream(b).
      expect(kinds(host)).toEqual(['resolving', 'resolving', 'stream']);
    });

    it('skips resolveTrackStream when superseded during canResolve()', async () => {
      resolveMock.mockResolvedValue(stream('https://cdn.example/second.mp3'));
      const p1 = engine.playTrack(track({ id: 'a' }));
      const p2 = engine.playTrack(track({ id: 'b' }));
      await Promise.all([p1, p2]);

      expect(resolveMock).toHaveBeenCalledTimes(1);
      expect(resolveMock.mock.calls[0]![0].trackId).toBe('b');
      expect(element().src).toBe('https://cdn.example/second.mp3');
    });

    it('stop() invalidates in-flight resolves and drops the source', async () => {
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(track());
      engine.stop();
      const audio = element();
      expect(audio.removedAttr).toBe('src');
      expect(audio.src).toBe('');
      expect(audio.loadCalls).toBe(1);
      expect(engine.hasSource).toBe(false);
    });
  });

  describe('the retry policy', () => {
    it('retries exactly once, cache-busted, and plays the fresh stream', async () => {
      resolveMock.mockRejectedValueOnce(new Error('502'));
      resolveMock.mockResolvedValueOnce(stream('https://cdn.example/fresh.mp3'));

      await engine.playTrack(track());
      await vi.waitFor(() => expect(element().src).toBe('https://cdn.example/fresh.mp3'));

      expect(resolveMock).toHaveBeenCalledTimes(2);
      const second = resolveMock.mock.calls[1]!;
      expect(second[1]).toBe(true); // cache-busted
      expect(kinds(host)).toEqual(['resolving', 'retrying', 'stream']);
      expect(element().playCalls).toBe(1);
    });

    it('says the honest no when both resolves fail (D1: no preview stand-in)', async () => {
      resolveMock.mockRejectedValue(new Error('gone'));
      await engine.playTrack(track({ preview_url: 'https://p.example/30s.mp3' }));
      await vi.waitFor(() => expect(kinds(host)).toContain('unavailable'));

      // The preview URL exists in the catalog but is never played.
      expect(instances.length).toBe(0);
      expect(host.events.find((e) => e.kind === 'unavailable')).toMatchObject({
        message: 'gone',
      });
    });

    it('gives up with the error message when the ladder is exhausted', async () => {
      resolveMock.mockRejectedValue(new Error('gone'));
      await engine.playTrack(track({ preview_url: null }));
      await vi.waitFor(() => expect(kinds(host)).toContain('unavailable'));
      expect(host.events.find((e) => e.kind === 'unavailable')).toMatchObject({
        message: 'gone',
      });
      // No element was ever created — nothing to play.
      expect(instances.length).toBe(0);
    });

    it('maps a non-Error rejection to the honest no-full-version message', async () => {
      resolveMock.mockRejectedValue('just a string');
      await engine.playTrack(track({ preview_url: null }));
      await vi.waitFor(() => expect(kinds(host)).toContain('unavailable'));
      expect(host.events.find((e) => e.kind === 'unavailable')).toMatchObject({
        message: 'No full version of this song was found — try again in a little while.',
      });
    });
  });

  describe('the capabilities gate', () => {
    it('skips resolving entirely and says the deployment fact (D1)', async () => {
      host.canResolveValue = false;
      await engine.playTrack(track({ preview_url: 'https://p.example/30s.mp3' }));

      expect(resolveMock).not.toHaveBeenCalled();
      // No preview stand-in — the honest no, nothing ever played.
      expect(instances.length).toBe(0);
      expect(kinds(host)).toEqual(['resolving', 'unavailable']);
      expect(host.events.find((e) => e.kind === 'unavailable')).toMatchObject({
        message: 'Free playback is not available on this deployment.',
      });
    });
  });

  describe('autoplay blocking', () => {
    it('notifies and does not cascade into failure handling', async () => {
      rejectNextPlays = true;
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(track());

      expect(kinds(host)).toEqual(['resolving', 'stream', 'autoplay-blocked']);
      // No retry was started — the stream itself is fine.
      expect(resolveMock).toHaveBeenCalledTimes(1);
      expect(element().playCalls).toBe(1);
    });
  });

  describe('track transition reset', () => {
    it('clears previous src and resets position before emitting resolving for the next track', async () => {
      resolveMock.mockResolvedValue(stream('https://cdn.example/first.mp3'));
      await engine.playTrack(track({ id: 'first' }));
      const audio = element();
      audio.currentTime = 42;
      audio.duration = 210;

      let posDuringResolving = -1;
      host.notify.mockImplementation((event: FreeEngineEvent) => {
        host.events.push(event);
        if (event.kind === 'resolving') {
          posDuringResolving = engine.positionMs;
        }
      });

      const pending = deferred<{
        url: string;
        videoId: string;
        durationSec: number;
        cached: boolean;
      }>();
      resolveMock.mockReturnValueOnce(pending.promise);
      const nextPromise = engine.playTrack(track({ id: 'second' }));

      expect(posDuringResolving).toBe(0);
      expect(engine.audioDurationMs).toBeNull();
      expect(audio.paused).toBe(true);

      pending.resolve(stream('https://cdn.example/second.mp3'));
      await nextPromise;
    });
  });

  describe('audio element events', () => {
    it('forwards playback, time, metadata and ended to the host', async () => {
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(track());
      const audio = element();
      host.events.length = 0;

      audio.dispatch('play');
      audio.dispatch('timeupdate');
      audio.dispatch('loadedmetadata');
      audio.dispatch('ended');
      audio.dispatch('pause');

      expect(kinds(host)).toEqual(['playback', 'time', 'metadata', 'ended', 'playback']);
      expect(host.events[0]).toMatchObject({ kind: 'playback', playing: true });
      expect(host.events[4]).toMatchObject({ kind: 'playback', playing: false });
    });

    it('re-resolves on an element error when a free track is active', async () => {
      host.activeTrack = track();
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(host.activeTrack);
      host.events.length = 0;
      resolveMock.mockClear();
      resolveMock.mockRejectedValue(new Error('502'));

      element().dispatch('error');
      await vi.waitFor(() => expect(kinds(host)).toContain('retrying'));
      expect(resolveMock).toHaveBeenCalledTimes(1);
      // The recovery uses the expired-stream message.
      expect(host.events.find((e) => e.kind === 'retrying')).toBeDefined();
    });

    it('ignores element errors when the free engine is not the source', () => {
      host.activeTrack = null; // the controller's folded source guard
      const before = host.events.length;
      // No element yet — create one via toggle, then error it.
      engine.toggle();
      element().dispatch('error');
      expect(host.events.length).toBe(before); // unchanged, no crash
    });
  });

  describe('the #196 sink-hiccup probe', () => {
    it('a one-shot error with an advancing clock is a hiccup, not a dead stream', async () => {
      host.activeTrack = track();
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(host.activeTrack);
      const audio = element();
      host.events.length = 0;
      resolveMock.mockClear();

      audio.currentTime = 4; // mid-flight…
      audio.dispatch('error'); // Firefox's OnMediaSinkAudioError: non-fatal
      audio.currentTime = 4.8; // …and the clock keeps running through it
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(kinds(host)).toEqual([]); // nothing torn down, no retry spin
      expect(resolveMock).not.toHaveBeenCalled();
      expect(audio.src).toBe('https://cdn.example/full.mp3'); // source intact
    });

    it('a probe whose clock freezes still walks the fatal ladder', async () => {
      host.activeTrack = track();
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(host.activeTrack);
      host.events.length = 0;
      resolveMock.mockClear();
      resolveMock.mockRejectedValue(new Error('502'));

      element().dispatch('error'); // clock frozen at 0 — a genuinely dead source
      await vi.waitFor(() => expect(kinds(host)).toContain('retrying'));
      expect(resolveMock).toHaveBeenCalledTimes(1);
    });

    it('a pause during the probe window drops it — no ladder, no resolve', async () => {
      host.activeTrack = track();
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(host.activeTrack);
      const audio = element();
      host.events.length = 0;
      resolveMock.mockClear();

      audio.dispatch('error');
      audio.pause(); // the user paused mid-probe
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(kinds(host)).toEqual([]);
      expect(resolveMock).not.toHaveBeenCalled();
    });

    it('a source switch cancels the probe — the new track starts clean', async () => {
      host.activeTrack = track();
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(host.activeTrack);
      const audio = element();
      audio.dispatch('error'); // probe armed against the old source
      resolveMock.mockClear();
      resolveMock.mockResolvedValue(stream('https://cdn.example/full2.mp3'));

      await engine.playTrack(track({ id: 't-2', uri: 'catalog:track:t-2' }));
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(audio.src).toBe('https://cdn.example/full2.mp3'); // not torn down
      expect(resolveMock).toHaveBeenCalledTimes(1); // only the new track's resolve
    });
  });

  describe('the D2-lite duration honesty check', () => {
    it('rejects a preview-length file standing in for a full song, before it is audible', async () => {
      host.activeTrack = track(); // duration_ms: 200_000
      resolveMock.mockResolvedValueOnce(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(host.activeTrack);
      const audio = element();
      host.events.length = 0;
      resolveMock.mockClear();
      resolveMock.mockResolvedValueOnce(stream('https://cdn.example/full2.mp3'));

      audio.duration = 31; // a 30-second preview's tells
      audio.dispatch('loadedmetadata');

      // No metadata notify for a dishonest source — the ladder runs instead.
      expect(kinds(host)).not.toContain('metadata');
      await vi.waitFor(() => expect(kinds(host)).toContain('retrying'));
      await vi.waitFor(() => expect(audio.src).toBe('https://cdn.example/full2.mp3'));
      expect(resolveMock).toHaveBeenCalledWith(expect.objectContaining({}), true);
    });

    it('lets an honest duration through untouched', async () => {
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(track());
      const audio = element();
      host.events.length = 0;
      resolveMock.mockClear();

      audio.duration = 195; // the catalog says 200 — close enough
      audio.dispatch('loadedmetadata');

      expect(kinds(host)).toEqual(['metadata']);
      expect(resolveMock).not.toHaveBeenCalled();
    });

    it('a catalog without a duration is never judged (streams pass)', async () => {
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(track({ duration_ms: 0 }));
      const audio = element();
      host.events.length = 0;

      audio.duration = 31;
      audio.dispatch('loadedmetadata');

      expect(kinds(host)).toEqual(['metadata']);
    });

    it('dissolves a fade-in whose source is dishonest — the cut it always was', async () => {
      const fadeHost = new FadeHostSpy();
      const fadeEngine = new FreeEngine(fadeHost);
      resolveMock.mockResolvedValue(stream('https://cdn.example/a.mp3'));
      await fadeEngine.playTrack(track({ id: 'a' }));
      const out = instances[0]!;
      out.duration = 200;
      out.currentTime = 198;
      fadeHost.crossfadeTargetValue = track({ id: 'b' });
      resolveMock.mockResolvedValue(stream('https://cdn.example/b.mp3'));
      out.dispatch('timeupdate');
      await vi.waitFor(() => expect(instances.length).toBe(2));
      const inc = instances[1]!;
      await vi.waitFor(() =>
        expect(fadeHost.events.find((e) => e.kind === 'crossfade')).toBeDefined(),
      );

      inc.duration = 31; // 'b' is a 200s song; this file is not it
      inc.dispatch('loadedmetadata');

      // The fade dissolved: the incoming was paused and stripped, the
      // outgoing keeps its volume whole.
      expect(inc.pauseCalls).toBe(1);
      expect(inc.src).toBe('');
      expect(out.volume).toBeCloseTo(0.7);
    });
  });

  describe('transport facts', () => {
    it('restarts a track more than three seconds in instead of skipping', async () => {
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(track());
      const audio = element();
      audio.paused = false;
      audio.currentTime = 12;
      expect(engine.restartIfActive()).toBe(true);
      expect(audio.currentTime).toBe(0);

      audio.currentTime = 2;
      expect(engine.restartIfActive()).toBe(false);
      expect(audio.currentTime).toBe(2);
    });

    it('seeks a full stream anywhere the caller asks (the preview cap died with D1)', async () => {
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(track());
      engine.seekToMs(600_000);
      expect(element().currentTime).toBe(600);
    });

    it('pauseIfPlaying only pauses a playing element', async () => {
      expect(engine.isPlaying).toBe(false);
      engine.pauseIfPlaying(); // no element — a no-op
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(track());
      expect(engine.isPlaying).toBe(true); // the fake's play() started it
      element().paused = true; // simulate an existing pause
      engine.pauseIfPlaying(); // already paused — nothing to do
      expect(element().pauseCalls).toBe(0);
      element().paused = false;
      engine.pauseIfPlaying();
      expect(element().pauseCalls).toBe(1);
      expect(element().paused).toBe(true);
      expect(engine.isPlaying).toBe(false);
    });

    it('exposes position and duration from the element only with a source', async () => {
      expect(engine.positionMs).toBe(0);
      expect(engine.audioDurationMs).toBeNull();
      expect(engine.hasSource).toBe(false);

      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(track());
      const audio = element();
      audio.currentTime = 5;
      audio.duration = 200;
      expect(engine.positionMs).toBe(5000);
      expect(engine.audioDurationMs).toBe(200_000);
      expect(engine.hasSource).toBe(true);
    });
  });

  describe('bundled ambience tracks (local_url)', () => {
    const rain = (): CatalogTrack =>
      track({
        id: 'ambient:rain',
        uri: 'padify:ambient:rain',
        name: 'Rain',
        preview_url: null,
        local_url: 'sounds/rain.mp3',
      });

    it('plays the bundled file directly, looping, without resolving', async () => {
      await engine.playTrack(rain());

      expect(resolveMock).not.toHaveBeenCalled();
      expect(host.canResolve).not.toHaveBeenCalled();
      expect(kinds(host)).toEqual(['resolving', 'stream']);
      const audio = element();
      expect(audio.src).toBe('sounds/rain.mp3');
      expect(audio.loop).toBe(true);
      expect(audio.playCalls).toBe(1);
    });

    it('an ambience error is unavailable, never a resolve retry', async () => {
      host.activeTrack = rain();
      await engine.playTrack(rain());
      host.events.length = 0;

      element().dispatch('error');
      // The #196 probe answers first (clock frozen on a dead local file
      // — the ladder runs one beat later, not synchronously).
      await vi.waitFor(() => expect(kinds(host)).toEqual(['unavailable']));
      expect(resolveMock).not.toHaveBeenCalled();
    });

    it('a normal track after ambience clears the loop flag', async () => {
      await engine.playTrack(rain());
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await engine.playTrack(track({ id: 't-2' }));

      expect(element().src).toBe('https://cdn.example/full.mp3');
      expect(element().loop).toBe(false);
    });
  });

  describe('the hybrid audio cache fast lane', () => {
    let cacheHost: CacheHostSpy;
    let cacheEngine: FreeEngine;
    const blob = (): Blob => new Blob(['whole-song-bytes'], { type: 'audio/mp4' });

    beforeEach(() => {
      cacheHost = new CacheHostSpy();
      cacheEngine = new FreeEngine(cacheHost);
    });

    it('plays a cached track through an object URL without resolving', async () => {
      cacheHost.cachedAudioValue = blob();
      await cacheEngine.playTrack(track());

      expect(cacheHost.cachedAudio).toHaveBeenCalledWith('t-1');
      expect(resolveMock).not.toHaveBeenCalled();
      expect(cacheHost.canResolve).not.toHaveBeenCalled(); // no gate before the cache
      expect(kinds(cacheHost)).toEqual(['resolving', 'stream']);
      expect(element().src).toBe('blob:fake-1');
      expect(element().playCalls).toBe(1);
    });

    it('a cache miss resolves exactly as before', async () => {
      cacheHost.cachedAudioValue = null;
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await cacheEngine.playTrack(track());

      expect(cacheHost.cachedAudio).toHaveBeenCalledWith('t-1');
      expect(resolveMock).toHaveBeenCalledTimes(1);
      expect(element().src).toBe('https://cdn.example/full.mp3');
    });

    it('a later remote source releases the previous blob URL', async () => {
      cacheHost.cachedAudioValue = blob();
      await cacheEngine.playTrack(track({ id: 't-9' }));
      const firstUrl = element().src;

      cacheHost.cachedAudioValue = null;
      resolveMock.mockResolvedValue(stream('https://cdn.example/full.mp3'));
      await cacheEngine.playTrack(track({ id: 't-10' }));

      expect(element().src).toBe('https://cdn.example/full.mp3');
      expect(revokeObjectURL).toHaveBeenCalledWith(firstUrl);
    });

    it('stop() releases the blob URL', async () => {
      cacheHost.cachedAudioValue = blob();
      await cacheEngine.playTrack(track());
      const firstUrl = element().src;

      cacheEngine.stop();

      expect(revokeObjectURL).toHaveBeenCalledWith(firstUrl);
    });

    it('a corrupt cached blob is dropped and re-resolved fresh', async () => {
      cacheHost.cachedAudioValue = blob();
      await cacheEngine.playTrack(track());
      cacheHost.activeTrack = track();
      cacheHost.events.length = 0;
      resolveMock.mockResolvedValue(stream('https://cdn.example/full2.mp3'));

      element().dispatch('error');

      // (#196: the probe answers first, then the ladder drops + resolves.)
      await vi.waitFor(() => expect(cacheHost.droppedCacheKeys).toEqual(['t-1']));
      // The recovery is the normal fresh retry — no second cache lookup.
      await vi.waitFor(() =>
        expect(resolveMock).toHaveBeenCalledWith(expect.objectContaining({}), true),
      );
      expect(cacheHost.cachedAudio).toHaveBeenCalledTimes(1); // only the play's lookup
    });
  });

  describe('the crossfade (the second element)', () => {
    /** Plays 'a', opens the fade window, and fades toward 'b'. */
    async function beginFade(): Promise<{
      fadeHost: FadeHostSpy;
      fadeEngine: FreeEngine;
      out: FakeAudio;
      inc: FakeAudio;
    }> {
      const fadeHost = new FadeHostSpy();
      const fadeEngine = new FreeEngine(fadeHost);
      resolveMock.mockResolvedValue(stream('https://cdn.example/a.mp3'));
      await fadeEngine.playTrack(track({ id: 'a' }));
      const out = instances[0]!;
      out.duration = 200;
      out.currentTime = 198; // a 2s tail — inside the 2.5s window
      fadeHost.crossfadeTargetValue = track({ id: 'b' });
      resolveMock.mockResolvedValue(stream('https://cdn.example/b.mp3'));
      out.dispatch('timeupdate');
      await vi.waitFor(() => expect(instances.length).toBe(2));
      const inc = instances[1]!;
      await vi.waitFor(() =>
        expect(fadeHost.events.find((e) => e.kind === 'crossfade')).toBeDefined(),
      );
      return { fadeHost, fadeEngine, out, inc };
    }

    /** Runs one hand-driven fade step at the clock the host shows. */
    function stepFade(fadeHost: FadeHostSpy): void {
      const step = fadeHost.fadeSteps.pop();
      if (step) step();
    }

    it('fades the next track in over the outgoing one, equal-power', async () => {
      const { fadeHost, out, inc } = await beginFade();
      expect(inc.src).toBe('https://cdn.example/b.mp3');
      expect(inc.volume).toBe(0); // starts under the outgoing track
      expect(inc.playCalls).toBe(1);
      expect(fadeHost.crossfadeTarget).toHaveBeenCalledTimes(1);
      const crossfadeEvent = fadeHost.events.find((e) => e.kind === 'crossfade');
      expect(crossfadeEvent).toMatchObject({
        kind: 'crossfade',
        track: expect.objectContaining({ id: 'b' }),
      });

      // halfway: both elements at sqrt(0.5) of the user's 0.7
      fadeHost.nowValue = 1_000 + 1_000; // the overlap is the 2s tail
      stepFade(fadeHost);
      expect(out.volume).toBeCloseTo(0.7 * Math.sqrt(0.5));
      expect(inc.volume).toBeCloseTo(0.7 * Math.sqrt(0.5));

      // done: the outgoing track rests at silence, the incoming at full
      fadeHost.nowValue = 1_000 + 2_000;
      stepFade(fadeHost);
      expect(out.volume).toBeCloseTo(0);
      expect(inc.volume).toBeCloseTo(0.7);
    });

    it('adopts the faded-in track at ended without reloading', async () => {
      const { fadeHost, fadeEngine, out, inc } = await beginFade();
      fadeHost.nowValue = 1_000 + 2_000;
      stepFade(fadeHost); // fade complete

      out.dispatch('ended');
      expect(fadeHost.events.map((e) => e.kind)).toContain('ended');

      const resolveCalls = resolveMock.mock.calls.length;
      const elements = instances.length;
      await fadeEngine.playTrack(track({ id: 'b' })); // what the ended-advance asks

      expect(instances.length).toBe(elements); // no new element — an adoption
      expect(resolveMock.mock.calls.length).toBe(resolveCalls); // no re-resolve
      expect(inc.paused).toBe(false); // still sounding
      expect(inc.volume).toBeCloseTo(0.7); // handed over at full volume
      expect(out.paused).toBe(true); // the retired one
      expect(out.src).toBe('');
      const kinds = fadeHost.events.map((e) => e.kind);
      expect(kinds.slice(-2)).toEqual(['stream', 'playback']); // honest receipts
      expect(fadeHost.events.at(-1)).toMatchObject({ kind: 'playback', playing: true });
      expect(fadeEngine.isPlaying).toBe(true);
      expect(fadeEngine.positionMs).toBe(0);
    });

    it('a fade that never became audible dissolves when the track ends', async () => {
      const fadeHost = new FadeHostSpy();
      const fadeEngine = new FreeEngine(fadeHost);
      resolveMock.mockResolvedValue(stream('https://cdn.example/a.mp3'));
      await fadeEngine.playTrack(track({ id: 'a' }));
      const out = instances[0]!;
      out.duration = 200;
      out.currentTime = 198;
      fadeHost.crossfadeTargetValue = track({ id: 'b' });
      const pending = deferred<{
        url: string;
        videoId: string;
        durationSec: number;
        cached: boolean;
      }>();
      resolveMock.mockReturnValueOnce(pending.promise);

      out.dispatch('timeupdate');
      await vi.waitFor(() => expect(instances.length).toBe(2));
      out.dispatch('ended'); // ends before the resolve lands
      pending.resolve(stream('https://cdn.example/b.mp3'));
      await new Promise((resolve) => setTimeout(resolve, 0));

      const inc = instances[1]!;
      expect(inc.src).toBe(''); // released — never sounded
      expect(inc.playCalls).toBe(0);
      const kinds = fadeHost.events.map((e) => e.kind);
      expect(kinds).toContain('ended'); // the normal advance is the story
      expect(kinds).not.toContain('crossfade');
    });

    it('a manual switch dissolves the fade and restores the outgoing volume', async () => {
      const { fadeHost, fadeEngine, out, inc } = await beginFade();
      fadeHost.nowValue = 1_000 + 1_000;
      stepFade(fadeHost); // halfway down

      resolveMock.mockResolvedValue(stream('https://cdn.example/c.mp3'));
      await fadeEngine.playTrack(track({ id: 'c' }));

      expect(inc.src).toBe(''); // the incoming element is released
      expect(inc.paused).toBe(true);
      expect(out.volume).toBeCloseTo(0.7); // whole again, in one step
      expect(out.src).toBe('https://cdn.example/c.mp3'); // the same element plays c
    });

    it('a volume change during the fade scales both ramps', async () => {
      const { fadeHost, fadeEngine, out, inc } = await beginFade();
      fadeHost.nowValue = 1_000 + 500;
      stepFade(fadeHost); // t = 0.25

      fadeEngine.setVolume(1);

      expect(out.volume).toBeCloseTo(Math.sqrt(0.75), 5);
      expect(inc.volume).toBeCloseTo(0.5, 5);
    });

    it('stop() dissolves the fade and releases the incoming element', async () => {
      const { fadeHost, fadeEngine, out, inc } = await beginFade();
      fadeHost.nowValue = 1_000 + 1_000;
      stepFade(fadeHost); // halfway

      fadeEngine.stop();

      expect(inc.src).toBe('');
      expect(out.volume).toBeCloseTo(0.7); // un-faded whole
      expect(fadeEngine.hasSource).toBe(false);
    });

    it('an error on the incoming element cancels the fade silently', async () => {
      const { fadeHost, out, inc } = await beginFade();
      fadeHost.nowValue = 1_000 + 1_000;
      stepFade(fadeHost);

      inc.dispatch('error');

      expect(inc.src).toBe('');
      expect(out.volume).toBeCloseTo(0.7);
      const kinds = fadeHost.events.map((e) => e.kind);
      expect(kinds).not.toContain('unavailable'); // a bad fade-in is not an error
      expect(kinds).not.toContain('retrying');
    });

    it('declines without a target, and never re-asks for the same source', async () => {
      const fadeHost = new FadeHostSpy();
      const fadeEngine = new FreeEngine(fadeHost);
      resolveMock.mockResolvedValue(stream('https://cdn.example/a.mp3'));
      await fadeEngine.playTrack(track({ id: 'a' }));
      const out = instances[0]!;
      out.duration = 200;
      out.currentTime = 198;
      fadeHost.crossfadeTargetValue = null; // the host declines

      out.dispatch('timeupdate');
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(instances.length).toBe(1); // no second element
      expect(fadeHost.crossfadeTarget).toHaveBeenCalledTimes(1);
      out.currentTime = 199.5;
      out.dispatch('timeupdate'); // the window is still open
      expect(fadeHost.crossfadeTarget).toHaveBeenCalledTimes(1); // once per source
      expect(instances.length).toBe(1);
    });

    it('D9: a host crossfadeMs of 0 (Off) never begins a fade', async () => {
      const fadeHost = new FadeHostSpy();
      const fadeEngine = new FreeEngine(fadeHost);
      fadeHost.crossfadeMsValue = 0;
      resolveMock.mockResolvedValue(stream('https://cdn.example/a.mp3'));
      await fadeEngine.playTrack(track({ id: 'a' }));
      const out = instances[0]!;
      out.duration = 200;
      out.currentTime = 199.9; // deep inside any window
      fadeHost.crossfadeTargetValue = track({ id: 'b' });
      resolveMock.mockResolvedValue(stream('https://cdn.example/b.mp3'));

      out.dispatch('timeupdate');
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(instances.length).toBe(1); // no second element ever
      expect(fadeHost.events.find((e) => e.kind === 'crossfade')).toBeUndefined();
    });

    it('D9: the setting drives which tail the fade answers to', async () => {
      const fadeHost = new FadeHostSpy();
      const fadeEngine = new FreeEngine(fadeHost);
      fadeHost.crossfadeMsValue = CROSSFADE_SETTING_MS.normal;
      resolveMock.mockResolvedValue(stream('https://cdn.example/a.mp3'));
      await fadeEngine.playTrack(track({ id: 'a' }));
      const out = instances[0]!;
      out.duration = 200;
      out.currentTime = 197.5; // 2.5s tail: inside normal (3s), outside short (1.5s)
      fadeHost.crossfadeTargetValue = track({ id: 'b' });
      resolveMock.mockResolvedValue(stream('https://cdn.example/b.mp3'));

      out.dispatch('timeupdate');
      await vi.waitFor(() =>
        expect(fadeHost.events.find((e) => e.kind === 'crossfade')).toBeDefined(),
      );
    });
  });

  describe('silent proxy failover, buffering, and stall recovery', () => {
    it('swaps silently to proxyUrl on direct CDN error without triggering retrying or re-resolve', async () => {
      resolveMock.mockResolvedValueOnce({
        url: 'https://cdn.example/blocked.mp4',
        proxyUrl: '/api/music/stream?s=signed',
        videoId: 'vBlocked123',
        durationSec: 200,
        cached: false,
      });

      const active = track({ id: 'p-1' });
      host.activeTrack = active;
      await engine.playTrack(active);
      const audio = element();
      expect(audio.src).toBe('https://cdn.example/blocked.mp4');

      audio.dispatch('error');
      // #196: the probe answers first (clock frozen — a real CDN block),
      // then the silent proxy swap runs.
      await vi.waitFor(() => expect(audio.src).toBe('/api/music/stream?s=signed'));

      expect(resolveMock).toHaveBeenCalledTimes(1);
      expect(kinds(host)).not.toContain('retrying');
    });

    it('passes failed videoId in exclude when both direct CDN and proxy fail', async () => {
      resolveMock.mockResolvedValueOnce({
        url: 'https://cdn.example/bad.mp4',
        proxyUrl: '/api/music/stream?s=signedBad',
        videoId: 'badVid12345',
        durationSec: 200,
        cached: false,
      });
      resolveMock.mockResolvedValueOnce({
        url: 'https://cdn.example/good.mp4',
        videoId: 'goodVid6789',
        durationSec: 200,
        cached: false,
      });

      const active = track({ id: 'p-2' });
      host.activeTrack = active;
      await engine.playTrack(active);
      const audio = element();

      // First error switches to proxy silently; second error escalates to excluded re-resolve.
      // (#196: each dispatch now waits a beat for the probe's answer.)
      audio.dispatch('error');
      await vi.waitFor(() => expect(audio.src).toBe('/api/music/stream?s=signedBad'));
      audio.dispatch('error');

      await vi.waitFor(() => expect(audio.src).toBe('https://cdn.example/good.mp4'));
      expect(resolveMock).toHaveBeenCalledTimes(2);
      expect(resolveMock.mock.calls[1]?.[0]).toMatchObject({ exclude: ['badVid12345'] });
      expect(resolveMock.mock.calls[1]?.[1]).toBe(true);
    });

    it('refreshes a broken cached stream before banning its videoId', async () => {
      resolveMock.mockResolvedValueOnce({
        url: '/api/music/stream?s=staleProxy',
        proxyUrl: '/api/music/stream?s=staleProxy',
        videoId: 'onlyTopicVid',
        durationSec: 200,
        cached: true,
      });
      resolveMock.mockResolvedValueOnce({
        url: '/api/music/stream?s=freshProxy',
        proxyUrl: '/api/music/stream?s=freshProxy',
        videoId: 'onlyTopicVid',
        durationSec: 200,
        cached: false,
      });

      const active = track({ id: 'p-cached' });
      host.activeTrack = active;
      await engine.playTrack(active);
      const audio = element();
      expect(audio.src).toBe('/api/music/stream?s=staleProxy');

      audio.dispatch('error');

      await vi.waitFor(() => expect(audio.src).toBe('/api/music/stream?s=freshProxy'));
      expect(resolveMock).toHaveBeenCalledTimes(2);
      expect(resolveMock.mock.calls[1]?.[0]).not.toHaveProperty('exclude');
      expect(resolveMock.mock.calls[1]?.[1]).toBe(true);
    });

    it('emits buffering true/false cleanly and recovers after 9s unmoving stall', async () => {
      vi.useFakeTimers();
      try {
        resolveMock.mockResolvedValueOnce({
          url: 'https://cdn.example/stalls.mp4',
          proxyUrl: '/api/music/stream?s=proxyStall',
          videoId: 'stallVid123',
          durationSec: 200,
          cached: false,
        });

        const active = track({ id: 'p-3' });
        host.activeTrack = active;
        await engine.playTrack(active);
        const audio = element();

        audio.dispatch('waiting');
        expect(host.events.at(-1)).toEqual({ kind: 'buffering', buffering: true });

        await vi.advanceTimersByTimeAsync(9_100);
        expect(audio.src).toBe('/api/music/stream?s=proxyStall');

        audio.dispatch('playing');
        expect(host.events.some((e) => e.kind === 'buffering' && !e.buffering)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
