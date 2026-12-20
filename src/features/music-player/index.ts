/**
 * Padify music player — v4.
 *
 * Free search (zero login) — search a music catalog through the Padify
 * API (metadata only), then play full tracks in a plain HTML5 <audio>
 * element using stream URLs the API resolves with yt-dlp. Users keep
 * local favorites, a local queue and as many local playlists as the cap
 * allows, all on-device.
 *
 *   • Ambience is tracks now (./ambient.ts): the twelve bundled loops play
 *     through the same queue/engine/mini player as songs — no mixer tab.
 *
 * The layout: a sidebar switches destinations (home / search / favorites /
 * playlists / ambience / queue), the content pane lists the rows, and the
 * player bar rides the bottom of the modal. The controller owns the queue
 * math and reacts to engine events; markup lives in markup.ts.
 *
 * Persistence (storage layer → IndexedDB + localStorage mirror):
 *   padify-music-state   volume / shuffle / repeat / view / free queue
 *   padify-music-library local favorites + local playlists
 *   padify-music-taste   per-song play/finish/skip stats — the taste log
 *                        that drives autoplay and the weighted shuffle
 *   padify-music-cache   the hybrid audio cache's disk tier — this
 *                        device's own bytes for the songs it has played
 *                        (RAM double buffer + IndexedDB, see
 *                        music/audio-cache.ts; repeats play instantly,
 *                        offline, with no second yt-dlp pass)
 */

import { $ } from '../../lib/q';
import { openModal, closeModal } from '../../ui/behavior/modal';
import { registerLayer, dynamicLayerRegion } from '../../ui/behavior/layers';
import { promptDialog } from '../../ui/dialog';
import { showToast } from '../../ui/toast';
import { LocalMusicLibrary, MAX_PLAYLISTS } from './music/library';
import {
  directSearchTracks,
  fetchMusicCapabilities,
  fetchPopularMusic,
  freeSearchTracks,
  FreeMusicError,
  POPULAR_EXPECTED_CHARTS,
  resolveTrackStream,
  type MusicCapabilities,
  type PopularPlaylist,
} from './music/client';
import type { CatalogTrack } from './types';

import { ICONS, sleepMenuItems } from './markup';
import {
  byId,
  dedupeSearchTracks,
  escapeHtml,
  formatMs,
  formatTotalDuration,
  pickImage,
  trackArtistNames,
} from './helpers';
import {
  homeAmbienceTile,
  queueRow,
  playlistCard,
  playlistTile,
  playlistPickerItems,
  rowMenuItems,
  trackRow,
} from './rows';
import {
  ambientIconFor,
  ambientTracks,
  AMBIENCE_QUEUE_ID,
  AMBIENT_SOUNDS,
  isAmbientTrack,
} from './ambient';
import {
  FREE_QUEUE_CAP,
  REPEAT_MODES,
  loadPlayerState,
  savePlayerState,
  type MusicPlayerState,
  type RepeatMode,
  type ViewId,
} from './state';
import {
  endedAction,
  endedNextStep,
  enqueueTrack,
  freeQueueRemaining,
  nextPlayIndex,
  normalizePlayIndex,
  pickShuffleCycleIndex,
  prevPlayIndex,
  removeQueueAt,
  shiftIndicesOnRemove,
} from './queue';
import { FreeEngine, type FreeEngineEvent, type FreeEngineHost } from './free-engine';
import { nextPrefetchTrack, prefetchDue, urlWarmDue } from './prefetch';
import { AudioCache } from './music/audio-cache';
import {
  armSleepTimer,
  formatSleepCountdown,
  sleepFireAction,
  sleepPresetLabel,
  sleepRemainingMs,
  sleepTimerExpired,
} from './sleep-timer';
import {
  buildAutoplayPool,
  pickAutoplayTrack,
  weightedShuffleIndex,
  type AutoplayContext,
} from './autoplay';
import { TasteLog, songKey, trackArtistsNormalized } from './music/taste';

export { mountMusicPlayer } from './markup';

// ---------------------------------------------------------------------------
// Types & constants
// ---------------------------------------------------------------------------

type PlayerSource = 'none' | 'free';

const PROGRESS_INTERVAL_MS = 250;
const SEARCH_DEBOUNCE_MS = 350;
const PREVIEW_LABEL = '30s preview';
const FREE_SEARCH_LIMIT = 24;
/** The partial-Home heal's floor interval — comfortably above the server's
 *  60s partial-response window (server/music.ts) so every attempt that
 *  fires actually reaches the charts upstream instead of replaying the same
 *  cached partial. */
const HOME_HEAL_MIN_INTERVAL_MS = 65_000;

const VIEW_IDS: ViewId[] = ['home', 'search', 'favorites', 'playlist', 'ambience', 'queue'];

// ---------------------------------------------------------------------------
// The application controller
// ---------------------------------------------------------------------------

class MusicPlayerApp {
  // ---- shared player state ----
  private state: MusicPlayerState;
  private source: PlayerSource = 'none';
  private seekDragging = false;
  private seekDebounce: ReturnType<typeof setTimeout> | null = null;
  private progressTimer: ReturnType<typeof setInterval> | null = null;
  private lastVolumeBeforeMute: number | null = null;
  /** The volume actually driving the engine — tracks mutes too, unlike
   *  state.volume (which remembers the user's chosen level). */
  private appliedVolume = 1;

  // ---- free engine (no login): <audio> + resolved stream URLs ----
  /** Lazy closures over the app — nothing runs before the first play. */
  private readonly engineHost: FreeEngineHost = {
    volume: () => this.state.volume,
    canResolve: () => this.canResolveNow(),
    activeFreeTrack: () => (this.source === 'free' ? this.currentFreeTrack() : null),
    cachedAudio: (trackId) => this.audioCache.lookup(trackId),
    dropCachedAudio: (trackId) => this.audioCache.drop(trackId),
    crossfadeTarget: () => this.engineCrossfadeTarget(),
    notify: (event) => this.handleEngineEvent(event),
  };
  private readonly engine = new FreeEngine(this.engineHost);

  // ---- the hybrid audio cache (on-device) — repeats stay local ----
  /** This device's own bytes for the songs it has played: the RAM double
   *  buffer the midpoint prefetch fills, plus the IndexedDB tier that
   * makes every repeat listen instant, offline, and free of another
   * yt-dlp pass on the API host. Never throws, never blocks playback. */
  private readonly audioCache = new AudioCache();

  // ---- the sleep timer ----
  /** Wall-clock deadline (epoch ms) or null. The 1 Hz tick runs only
   *  while armed; on expiry a playing track is allowed to finish first
   *  (`sleepStopAfterTrack`), ambience stops at once, and a silent player
   *  disarms quietly. Session-only by design — see sleep-timer.ts. */
  private sleepEndsAt: number | null = null;
  private sleepStopAfterTrack = false;
  private sleepTick: ReturnType<typeof setInterval> | null = null;
  private readonly sleepBtn: HTMLButtonElement;
  private readonly sleepCount: HTMLElement;
  private readonly sleepMenu: HTMLElement;

  // ---- local (on-device) library ----
  private library = new LocalMusicLibrary();

  // ---- the taste log (on-device) — autoplay's fuel ----
  /** Per-song plays/finishes/skips, persisted locally. The "what plays
   *  next" engine reads it; nothing here ever leaves the browser. */
  private readonly taste = new TasteLog();
  /** One "autoplay is on" toast per session — announce it, then stay quiet. */
  private autoplayNotified = false;

  // ---- capabilities of this deployment's API ----
  private caps: MusicCapabilities = { search: false, resolve: false };
  private capsChecked = false;

  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  /** Monotonic search token — stale responses must never clobber fresh ones. */
  private searchSeq = 0;

  // ---- rendered lists (queueId → tracks) ----
  private queues = new Map<string, CatalogTrack[]>();

  // ---- DOM refs ----
  private readonly root: HTMLElement;
  private readonly playerBar: HTMLElement;
  private readonly pbImg: HTMLImageElement;
  private readonly pbPlaceholder: HTMLElement;
  private readonly pbTitle: HTMLElement;
  private readonly pbSub: HTMLElement;
  private readonly pbSource: HTMLElement;
  private readonly pbEq: HTMLElement;
  private readonly seek: HTMLInputElement;
  private readonly timeCurrent: HTMLElement;
  private readonly timeTotal: HTMLElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly shuffleBtn: HTMLButtonElement;
  private readonly repeatBtn: HTMLButtonElement;
  private readonly volumeInput: HTMLInputElement;
  private readonly volIconHigh: HTMLElement;
  private readonly volIconLow: HTMLElement;
  private readonly volIconMute: HTMLElement;

  private readonly navItems: HTMLButtonElement[];
  private readonly views: Record<ViewId, HTMLElement>;

  private readonly searchInput: HTMLInputElement;
  private readonly searchNotice: HTMLElement;
  private readonly searchIdle: HTMLElement;
  private readonly searchIdleSub: HTMLElement;
  private readonly searchSuggest: HTMLElement;
  private readonly resultsView: HTMLElement;
  private readonly resultsList: HTMLElement;
  private readonly resultsEmpty: HTMLElement;
  private readonly resultsEmptyText: HTMLElement;
  private readonly resultsSkip: HTMLButtonElement;
  private readonly resultsCount: HTMLElement;

  private readonly homeSpotlight: HTMLElement;
  private readonly homeSpotlightBackdrop: HTMLElement;
  private readonly homeSpotlightArt: HTMLElement;
  private readonly homeDuration: HTMLElement;
  private readonly homeDurationSep: HTMLElement;
  private readonly homeTopArtists: HTMLElement;
  private readonly homePlayAll: HTMLButtonElement;
  private readonly homeShuffle: HTMLButtonElement;
  private readonly homePin: HTMLButtonElement;
  private readonly homePinLabel: HTMLElement;
  private readonly homeChartsSection: HTMLElement;
  private readonly homeChartsCount: HTMLElement;
  private readonly homeTracksSection: HTMLElement;
  private readonly homeListHeading: HTMLElement;
  private readonly homeListMeta: HTMLElement;
  private readonly homeQueueAll: HTMLButtonElement;
  private readonly homeLoading: HTMLElement;
  private readonly homeAmbienceGrid: HTMLElement;
  private readonly homeAmbienceMore: HTMLButtonElement;
  private readonly homeTryAmbience: HTMLButtonElement;
  private readonly homeTryFavorites: HTMLButtonElement;
  private readonly homeCards: HTMLElement;
  private readonly homeList: HTMLElement;
  private readonly homeEmpty: HTMLElement;
  private readonly homeEmptyText: HTMLElement;
  private readonly homeTitle: HTMLElement;
  private readonly homeCount: HTMLElement;
  private readonly homeRecentSection: HTMLElement;
  private readonly homeRecentCount: HTMLElement;
  private readonly homeRecentList: HTMLElement;
  private readonly homeRecentPlayAll: HTMLButtonElement;
  private readonly homeRecentToggle: HTMLButtonElement;
  private readonly homeRecentClear: HTMLButtonElement;
  private recentExpanded = false;
  private lastRecordedPlayUri: string | null = null;
  /** Once-per-track guards for early URL warming (15%) and full byte prefetch (50%). */
  private urlWarmIssuedForIndex: number | null = null;
  private prefetchIssuedForIndex: number | null = null;
  /** Session shuffle-deck bookkeeping: prevents immediate repeats, keeps Prev truthful,
   *  and guarantees prefetch + crossfade + ended + Next pick the same next track. */
  private shufflePlayed = new Set<number>();
  private shuffleHistory: number[] = [];
  private plannedNextShuffle: {
    forIndex: number;
    queueLen: number;
    repeat: RepeatMode;
    nextIndex: number;
    resetCycle: boolean;
  } | null = null;
  /** Tracks whether audio is actively buffering after play started. */
  private buffering = false;
  /** Related tracks fetched lazily during playback so autoplay stretches beyond initial charts. */
  private discoveryPool: CatalogTrack[] = [];
  private seededArtists = new Set<string>();

  private readonly favoritesList: HTMLElement;
  private readonly favoritesEmpty: HTMLElement;
  private readonly favCount: HTMLElement;
  private readonly favPlayAll: HTMLButtonElement;

  private readonly playlistHub: HTMLElement;
  private readonly playlistDetail: HTMLElement;
  private readonly playlistGrid: HTMLElement;
  private readonly playlistsEmpty: HTMLElement;
  private readonly playlistsCount: HTMLElement;
  private readonly playlistNew: HTMLButtonElement;
  private readonly playlistBack: HTMLButtonElement;
  private readonly localPlaylistList: HTMLElement;
  private readonly localPlaylistEmpty: HTMLElement;
  private readonly playlistName: HTMLElement;
  private readonly playlistCount: HTMLElement;
  private readonly playlistPlayAll: HTMLButtonElement;
  private readonly playlistRename: HTMLButtonElement;
  private readonly playlistClear: HTMLButtonElement;
  private readonly playlistUnpin: HTMLButtonElement;
  private readonly playlistDelete: HTMLButtonElement;

  private readonly ambienceList: HTMLElement;

  private readonly queueCount: HTMLElement;
  private readonly queueHeaderCount: HTMLElement;
  private readonly queueList: HTMLElement;
  private readonly queueEmpty: HTMLElement;
  private readonly queueClear: HTMLButtonElement;
  private readonly queueSave: HTMLButtonElement;

  private readonly rowMenu: HTMLElement;

  private readonly mini: HTMLElement;
  private readonly miniPlaceholder: HTMLElement;
  private readonly miniImg: HTMLImageElement;
  private readonly miniTitle: HTMLElement;
  private readonly miniSub: HTMLElement;
  private readonly miniPlay: HTMLButtonElement;
  private readonly miniProgressBar: HTMLElement;
  private readonly prevBtn: HTMLButtonElement;
  private readonly nextBtn: HTMLButtonElement;

  constructor() {
    this.state = this.loadState();

    this.root = byId('musicPlayerModal');
    this.playerBar = byId('mpPlayerBar');
    this.pbImg = byId('mpPbImg');
    this.pbPlaceholder = byId('mpPbPlaceholder');
    this.pbTitle = byId('mpPbTitle');
    this.pbSub = byId('mpPbSub');
    this.pbSource = byId('mpPbSource');
    this.pbEq = this.playerBar.querySelector('.mp-pb-eq') as HTMLElement;
    this.seek = byId('mpSeek');
    this.timeCurrent = byId('mpTimeCurrent');
    this.timeTotal = byId('mpTimeTotal');
    this.playBtn = byId('mpPlay');
    this.prevBtn = byId('mpPrev');
    this.nextBtn = byId('mpNext');
    this.shuffleBtn = byId('mpShuffle');
    this.repeatBtn = byId('mpRepeat');
    this.volumeInput = byId('mpVolume');
    this.volIconHigh = byId('mpVolIconHigh');
    this.volIconLow = byId('mpVolIconLow');
    this.volIconMute = byId('mpVolIconMute');
    this.sleepBtn = byId('mpSleepBtn');
    this.sleepCount = byId('mpSleepCount');
    this.sleepMenu = byId('mpSleepMenu');

    this.navItems = Array.from(this.root.querySelectorAll<HTMLButtonElement>('.mp-nav-item'));
    this.views = {
      home: byId('mpView-home'),
      search: byId('mpView-search'),
      favorites: byId('mpView-favorites'),
      playlist: byId('mpView-playlist'),
      ambience: byId('mpView-ambience'),
      queue: byId('mpView-queue'),
    };

    this.searchInput = byId('mpSearchInput');
    this.searchNotice = byId('mpSearchNotice');
    this.searchIdle = byId('mpSearchIdle');
    this.searchIdleSub = this.searchIdle.querySelector('.mp-search-idle-sub') as HTMLElement;
    this.searchSuggest = byId('mpSearchSuggest');
    this.resultsView = byId('mpResults');
    this.resultsList = byId('mpResultsList');
    this.resultsEmpty = byId('mpResultsEmpty');
    this.resultsEmptyText = byId('mpResultsEmptyText');
    this.resultsSkip = byId('mpResultsSkip');
    this.resultsCount = byId('mpResultsCount');

    this.homeSpotlight = byId('mpHomeSpotlight');
    this.homeSpotlightBackdrop = byId('mpSpotlightBackdrop');
    this.homeSpotlightArt = byId('mpSpotlightArt');
    this.homeDuration = byId('mpHomeDuration');
    this.homeDurationSep = byId('mpHomeDurationSep');
    this.homeTopArtists = byId('mpHomeTopArtists');
    this.homePlayAll = byId('mpHomePlayAll');
    this.homeShuffle = byId('mpHomeShuffle');
    this.homePin = byId('mpHomePin');
    this.homePinLabel = byId('mpHomePinLabel');
    this.homeChartsSection = byId('mpHomeChartsSection');
    this.homeChartsCount = byId('mpHomeChartsCount');
    this.homeTracksSection = byId('mpHomeTracksSection');
    this.homeListHeading = byId('mpHomeListHeading');
    this.homeListMeta = byId('mpHomeListMeta');
    this.homeQueueAll = byId('mpHomeQueueAll');
    this.homeLoading = byId('mpHomeLoading');
    this.homeAmbienceGrid = byId('mpHomeAmbienceGrid');
    this.homeAmbienceMore = byId('mpHomeAmbienceMore');
    this.homeTryAmbience = byId('mpHomeTryAmbience');
    this.homeTryFavorites = byId('mpHomeTryFavorites');
    this.homeCards = byId('mpPopularCards');
    this.homeList = byId('mpHomeList');
    this.homeEmpty = byId('mpHomeEmpty');
    this.homeEmptyText = byId('mpHomeEmptyText');
    this.homeTitle = byId('mpHomeTitle');
    this.homeCount = byId('mpHomeCount');
    this.homeRecentSection = byId('mpHomeRecentSection');
    this.homeRecentCount = byId('mpHomeRecentCount');
    this.homeRecentList = byId('mpHomeRecentList');
    this.homeRecentPlayAll = byId('mpHomeRecentPlayAll');
    this.homeRecentToggle = byId('mpHomeRecentToggle');
    this.homeRecentClear = byId('mpHomeRecentClear');

    this.favoritesList = byId('mpFavoritesList');
    this.favoritesEmpty = byId('mpFavoritesEmpty');
    this.favCount = byId('mpFavCount');
    this.favPlayAll = byId('mpFavPlayAll');

    this.playlistHub = byId('mpPlaylistHub');
    this.playlistDetail = byId('mpPlaylistDetail');
    this.playlistGrid = byId('mpPlaylistGrid');
    this.playlistsEmpty = byId('mpPlaylistsEmpty');
    this.playlistsCount = byId('mpPlaylistsCount');
    this.playlistNew = byId('mpPlaylistNew');
    this.playlistBack = byId('mpPlaylistBack');
    this.localPlaylistList = byId('mpLocalPlaylistList');
    this.localPlaylistEmpty = byId('mpLocalPlaylistEmpty');
    this.playlistName = byId('mpPlaylistName');
    this.playlistCount = byId('mpPlaylistCount');
    this.playlistPlayAll = byId('mpPlaylistPlayAll');
    this.playlistRename = byId('mpPlaylistRename');
    this.playlistClear = byId('mpPlaylistClear');
    this.playlistUnpin = byId('mpPlaylistUnpin');
    this.playlistDelete = byId('mpPlaylistDelete');

    this.ambienceList = byId('mpAmbienceList');

    this.queueCount = byId('mpQueueCount');
    this.queueHeaderCount = byId('mpQueueHeaderCount');
    this.queueList = byId('mpQueueList');
    this.queueEmpty = byId('mpQueueEmpty');
    this.queueClear = byId('mpQueueClear');
    this.queueSave = byId('mpQueueSave');

    this.rowMenu = byId('mpRowMenu');

    this.mini = byId('mpMiniPlayer');
    this.miniPlaceholder = byId('mpMiniPlaceholder');
    this.miniImg = byId('mpMiniImg');
    this.miniTitle = byId('mpMiniTitle');
    this.miniSub = byId('mpMiniSub');
    this.miniPlay = byId('mpMiniPlay');
    this.miniProgressBar = byId('mpMiniProgressBar');

    // Restore persisted UI state. A persisted volume of 0 is a legitimate
    // muted-by-slider state: the engine reads state.volume (silent), so
    // appliedVolume must match it or the icon shows an unmuted speaker
    // over silence, the first mute-click no-ops, and the second blasts
    // 100%. toggleMute's restore path already has the 0.7 fallback for
    // unmute-from-0.
    this.appliedVolume = this.state.volume;
    this.volumeInput.value = String(Math.round(this.state.volume * 100));
    this.shuffleBtn.classList.toggle('is-on', this.state.shuffle);
    this.shuffleBtn.setAttribute('aria-pressed', String(this.state.shuffle));
    this.applyRepeatVisuals();
    this.updateVolumeIcon();

    this.bindEvents();
    this.setupMediaSession();
    this.switchView(this.state.view || 'home');

    // Initial slider fills.
    this.setRangeFill(this.seek);
    this.setRangeFill(this.volumeInput);

    this.renderLibrary();
    this.renderAmbience();
    this.renderHomeAmbienceStrip();
    this.restoreFreeQueue();
    this.syncTransportState();
    void this.bootstrap();

    // Re-check capabilities and retry Home charts if an earlier boot was
    // offline so recovering API health heals the UI on next modal open.
    this.root.addEventListener('show.bs.modal', () => {
      void this.bootstrap();
    });
  }

  // ---- persistence ---------------------------------------------------------

  private loadState(): MusicPlayerState {
    return loadPlayerState();
  }

  private persist(): void {
    savePlayerState(this.state);
  }

  // ========================================================================
  // Free engine — HTML5 <audio> fed by resolved stream URLs (no login).
  // The engine (free-engine.ts) owns the element and the resolve/retry/
  // fallback machine; the controller keeps the queue math and reacts to
  // engine events.
  // ========================================================================

  private currentFreeTrack(): CatalogTrack | null {
    return this.state.freeQueue[this.state.freeIndex] ?? null;
  }

  /** The engine's lazy capabilities check (once per session). */
  private async canResolveNow(): Promise<boolean> {
    if (!this.capsChecked) await this.checkCapabilities();
    return this.caps.resolve;
  }

  private invalidateNextPlan(): void {
    this.plannedNextShuffle = null;
  }

  private resetShuffleTracking(): void {
    this.shufflePlayed.clear();
    this.shuffleHistory = [];
    this.plannedNextShuffle = null;
  }

  /** Resolves and memoizes the upcoming shuffle index so Next, Ended, Prefetch, and Crossfade agree. */
  private peekPlannedShuffleTarget(): { index: number | null; resetCycle: boolean } {
    const queue = this.state.freeQueue;
    const idx = this.state.freeIndex;
    if (!this.state.shuffle || queue.length <= 1 || idx < 0 || idx >= queue.length) {
      return { index: null, resetCycle: false };
    }
    const cached = this.plannedNextShuffle;
    if (
      cached &&
      cached.forIndex === idx &&
      cached.queueLen === queue.length &&
      cached.repeat === this.state.repeat &&
      cached.nextIndex !== idx &&
      cached.nextIndex >= 0 &&
      cached.nextIndex < queue.length
    ) {
      return { index: cached.nextIndex, resetCycle: cached.resetCycle };
    }
    const pick = pickShuffleCycleIndex(queue.length, idx, this.shufflePlayed, (eligible) =>
      weightedShuffleIndex(queue, idx, this.autoplayContext(), Math.random, new Set(eligible)),
    );
    if (pick.index !== null) {
      this.plannedNextShuffle = {
        forIndex: idx,
        queueLen: queue.length,
        repeat: this.state.repeat,
        nextIndex: pick.index,
        resetCycle: pick.resetCycle,
      };
    }
    return pick;
  }

  /** Starts playing the queue at `index` through the free engine. */
  private async playFreeAt(index: number, auto = false, pushHistory = true): Promise<void> {
    // The single funnel every track switch flows through — so it is also
    // where the just-left track's outcome lands in the taste log (the
    // position ratio at the moment of the switch IS the outcome: ~1 a
    // natural finish, < 0.25 an early skip, between a partial).
    this.noteFreeTrackOutcome();
    const queue = this.state.freeQueue;
    const prevIndex = this.state.freeIndex;
    const idx = normalizePlayIndex(
      queue.length,
      index,
      { shuffle: this.state.shuffle, repeat: this.state.repeat },
      auto,
    );
    if (idx === null) return;

    const track = queue[idx];
    if (!track) return;

    if (this.state.shuffle) {
      if (pushHistory && prevIndex >= 0 && prevIndex < queue.length && prevIndex !== idx) {
        this.shuffleHistory.push(prevIndex);
        if (this.shuffleHistory.length > 50) this.shuffleHistory.shift();
      }
      if (this.plannedNextShuffle?.forIndex === prevIndex && this.plannedNextShuffle.resetCycle) {
        this.shufflePlayed.clear();
      }
      this.shufflePlayed.add(idx);
    }

    this.urlWarmIssuedForIndex = null;
    this.prefetchIssuedForIndex = null;
    this.invalidateNextPlan();
    this.buffering = false;

    this.state.freeIndex = idx;
    this.persist();

    this.lastRecordedPlayUri = null;
    this.engine.pauseIfPlaying();
    this.miniDismissed = false;
    this.source = 'free';
    await this.engine.playTrack(track);
  }

  /** Reflects <audio> play/pause in the bar, rows, mini player and navbar. */
  private handleFreePlaybackState(playing: boolean): void {
    if (this.source !== 'free') return;
    if (playing) {
      this.buffering = false;
      const track = this.currentFreeTrack();
      if (
        track &&
        (this.pbSub.textContent === 'Finding a stream…' ||
          this.pbSub.textContent === 'Trying another stream…')
      ) {
        this.pbSub.textContent = trackArtistNames(track);
      }
      if (track && track.uri && this.lastRecordedPlayUri !== track.uri) {
        this.lastRecordedPlayUri = track.uri;
        this.library.recordPlay(track);
        // The taste log's "started" only counts real streams — a preview
        // play means the resolve failed, and that is an infra fact, not a
        // taste signal. Ambience is a tool, not a taste.
        if (this.engine.mode === 'resolve' && !isAmbientTrack(track)) {
          this.taste.noteStarted(track);
          this.maybeSeedDiscoveryForTrack(track);
        }
        this.renderHomeRecent();
      }
    }
    this.playerBar.classList.toggle('is-playing', playing);
    this.playerBar.classList.toggle('is-buffering', this.buffering);
    this.updatePlayIcon();
    this.updateMini();
    this.updateRowStates();
    this.syncNavbarIcon();
    // The timer only ticks meaningfully while playing — leaving it
    // running through a pause was silent battery/CPU churn.
    if (playing) {
      this.startProgressTimer();
    } else {
      this.stopProgressTimer();
    }
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
      } catch {
        /* playbackState unsupported — non-fatal */
      }
    }
  }

  private handleFreeBuffering(active: boolean): void {
    if (this.source !== 'free') return;
    this.buffering = active;
    this.playerBar.classList.toggle('is-buffering', active);
    this.mini.classList.toggle('is-buffering', active);
  }

  /** Everything the engine tells the UI, in one dispatcher. */
  private handleEngineEvent(event: FreeEngineEvent): void {
    switch (event.kind) {
      case 'resolving':
        this.buffering = true;
        this.syncPlayerBarFree(event.track, false, 'resolve');
        this.playerBar.classList.add('is-buffering');
        this.mini.classList.add('is-buffering');
        this.updateRowStates();
        this.updateQueueView();
        this.syncNavbarIcon();
        this.startProgressTimer();
        return;
      case 'retrying':
        this.buffering = true;
        this.playerBar.classList.add('is-buffering');
        this.pbSub.textContent = 'Trying another stream…';
        return;
      case 'buffering':
        this.handleFreeBuffering(event.buffering);
        return;
      case 'stream':
        this.pbSub.textContent = trackArtistNames(event.track);
        return;
      case 'crossfade':
        // The next track is already audible underneath the outgoing one;
        // the bar tells the truth the ears hear while the queue's
        // current row (and every index) waits for the ended-advance,
        // seconds later, which nobody is watching by then.
        this.syncPlayerBarCrossfade(event.track);
        return;
      case 'preview':
        this.buffering = false;
        showToast(
          this.caps.resolve
            ? `${event.message} Playing a 30-second preview instead.`
            : 'Playing a 30-second preview.',
        );
        this.syncPlayerBarFree(event.track, false, 'preview');
        return;
      case 'unavailable':
        this.buffering = false;
        showToast(event.message);
        this.noteFreeTrackOutcome(); // the listen died — record what was heard
        this.source = 'none';
        this.updatePlayerBarEmpty();
        this.updateRowStates();
        this.updateQueueView();
        this.syncNavbarIcon();
        return;
      case 'playback':
        this.handleFreePlaybackState(event.playing);
        return;
      case 'time':
        if (this.source === 'free') {
          this.updateProgress();
          this.maybePrefetchNextTrack();
        }
        return;
      case 'metadata':
        if (this.source === 'free') {
          const total = this.currentDurationMs();
          this.timeTotal.textContent = formatMs(total);
          this.seek.setAttribute('aria-valuetext', formatMs(this.currentPositionMs()));
        }
        return;
      case 'ended':
        this.buffering = false;
        this.handleFreeEnded();
        return;
      case 'autoplay-blocked':
        this.buffering = false;
        showToast('Tap play to start the audio.');
        return;
    }
  }

  private handleFreeEnded(): void {
    if (this.source !== 'free') return;
    // The sleep timer's word beats the queue's: a fired timer promised
    // "this was the last song", so neither repeat-one, the queue's next
    // row, nor autoplay gets to keep the player going — and a crossfade
    // already fading the next song in is stopped before it lands. The
    // listen still lands in the taste log — the last song counts like
    // any other.
    if (this.sleepStopAfterTrack) {
      this.noteFreeTrackOutcome();
      this.disarmSleepTimer(false);
      this.engine.stop(); // dissolves any in-flight fade, both elements
      this.source = 'none';
      this.lastRecordedPlayUri = null;
      this.updatePlayerBarEmpty();
      this.updateRowStates();
      this.updateQueueView();
      this.syncNavbarIcon();
      showToast('Sleep timer ended.');
      return;
    }
    const planned = this.state.shuffle ? this.peekPlannedShuffleTarget().index : null;
    const action = endedNextStep(
      this.state.freeQueue.length,
      this.state.freeIndex,
      { shuffle: this.state.shuffle, repeat: this.state.repeat },
      planned,
    );
    if (action.kind === 'replay') {
      void this.playFreeAt(this.state.freeIndex, true, false);
      return;
    }
    if (action.kind === 'play') {
      void this.playFreeAt(action.index, true);
      return;
    }
    // The queue's natural end — where a player either goes quiet or keeps
    // going. This one keeps going: the taste engine picks the next track
    // (see continueWithAutoplay). If it cannot (no pool, previews), the
    // player rests exactly as before.
    this.noteFreeTrackOutcome();
    if (this.continueWithAutoplay()) return;
    // Nothing next: a crossfade that had already faded something in
    // (the queue moved under it) is dissolved, never left sounding.
    this.engine.stop();
    this.source = 'none';
    this.lastRecordedPlayUri = null;
    this.updatePlayerBarEmpty();
    this.updateRowStates();
    this.updateQueueView();
    this.syncNavbarIcon();
  }

  /**
   * Records how the current listen ended, in the taste log. Guards say
   * "not an outcome": the engine is not on a real stream (preview mode =
   * resolve failure; no source = a dead restart), the track never actually
   * played this session (lastRecordedPlayUri is the "it started" receipt),
   * or it is ambience (no taste rows for bundled loops).
   */
  private noteFreeTrackOutcome(): void {
    if (this.source !== 'free') return;
    if (this.engine.mode !== 'resolve') return;
    if (!this.engine.hasSource) return;
    const track = this.currentFreeTrack();
    if (!track || isAmbientTrack(track)) return;
    if (!track.uri || this.lastRecordedPlayUri !== track.uri) return;
    const total = this.currentDurationMs();
    const pos = this.currentPositionMs();
    const completion = total > 0 ? Math.min(1, Math.max(0, pos / total)) : 0;
    this.taste.noteOutcome(track, completion);
    // The receipt is consumed: the same finished track flows through
    // playFreeAt's funnel right after (the autoplay append), and a second
    // look at the same position must not count the same listen twice.
    // A genuine restart re-earns the receipt when playback resumes.
    this.lastRecordedPlayUri = null;
  }

  /**
   * Spotify-shaped autoplay: the queue ran dry (natural end, or Next
   * pressed past the last row) — the taste engine picks one more track
   * from the listener's own library and charts, appends it as the new last
   * row and plays it, so the session continues instead of the bar going
   * quiet. The pick respects finishes, hearts, session artists, cooldowns
   * and a discovery budget (autoplay.ts). False = no pool to draw from
   * (or resolves are failing — warming more is pointless); the caller
   * rests the player exactly as before.
   */
  private continueWithAutoplay(): boolean {
    if (this.source !== 'free') return false;
    if (this.engine.mode !== 'resolve') return false;
    const pick = this.appendAutoplayPick();
    if (!pick) return false;
    void this.playFreeAt(this.state.freeQueue.length - 1, true);
    return true;
  }

  /**
   * The autoplay append, shared by the ended-advance and the crossfade:
   * the queue is dry, the taste engine picks one more track from the
   * listener's own library and charts, and it lands as the new last row
   * (the current index untouched — the current song is still "now"
   * until it ends). The pick respects finishes, hearts, session
   * artists, cooldowns and a discovery budget (autoplay.ts). Null when
   * there is no pool to draw from, the queue is at its cap, or the
   * player is not on real streams (resolves failing — warming more is
   * pointless).
   */
  private appendAutoplayPick(): CatalogTrack | null {
    if (this.state.freeQueue.length >= FREE_QUEUE_CAP) return null;
    const pool = this.autoplayPool();
    const pick = pickAutoplayTrack(pool, this.autoplayContext());
    if (!pick) return null;
    const result = enqueueTrack(this.state.freeQueue, this.state.freeIndex, pick, true);
    this.state.freeQueue = result.queue as CatalogTrack[];
    this.state.freeIndex = result.index;
    this.persist();
    this.updateQueueView();
    if (!this.autoplayNotified) {
      this.autoplayNotified = true;
      showToast('Autoplay is on — picking from the songs you play, finish, and heart.');
    }
    return pick;
  }

  /**
   * The engine's crossfade seam: the track to fade in as the current
   * one runs out — the queue's deterministic next row (never ambience,
   * never a self-wrap, never repeat-one), or, at the queue's dry end,
   * the autoplay pick appended *now* so the fade has somewhere to land;
   * the 'ended' advance then plays it exactly as if it had been appended
   * after the end. Null when this host declines: a sleep timer promised
   * "this was the last song", preview mode, or nothing next at all —
   * the advance is then the same cut it always was.
   */
  private engineCrossfadeTarget(): CatalogTrack | null {
    if (this.source !== 'free' || this.engine.mode !== 'resolve') return null;
    // The sleep timer's word beats the queue's: "this was the last song"
    if (this.sleepStopAfterTrack) return null;
    const planned = this.state.shuffle ? this.peekPlannedShuffleTarget().index : null;
    const next = nextPrefetchTrack(
      this.state.freeQueue,
      this.state.freeIndex,
      this.state.repeat,
      planned,
    );
    if (next) return next;
    // Only a truly dry queue (repeat off, no next row — not repeat-one,
    // whose "next" is the same track) hands the fade to autoplay.
    const action = endedAction(
      this.state.freeQueue.length,
      this.state.freeIndex,
      this.state.repeat,
    );
    if (action.kind !== 'stop') return null;
    // The pick misses only the current listen's last few seconds of
    // outcome (recorded at the ended-funnel as always) — a rounding
    // error against a seamless handover.
    return this.appendAutoplayPick();
  }

  /** The bar's crossfade truth: once the next track is audible under the
   *  fading one, what the listener reads matches what the listener hears
   *  — title, art, mini player — while position and timers stay on the
   *  outgoing element until the ended-advance swaps everything for real. */
  private syncPlayerBarCrossfade(track: CatalogTrack): void {
    if (this.source !== 'free') return;
    this.syncPlayerBarFree(track, this.isPlaying(), 'resolve');
  }

  /**
   * The autoplay candidate pool: the whole on-device library (favorites
   * first, then history, playlists, pinned charts), session popular charts,
   * plus lazy artist-discovery tracks — deduped by song with upcoming queue
   * tracks excluded.
   */
  private autoplayPool(): CatalogTrack[] {
    const exclude = new Set<string>();
    const current = this.currentFreeTrack();
    if (current) exclude.add(songKey(current));
    for (let i = this.state.freeIndex + 1; i < this.state.freeQueue.length; i += 1) {
      exclude.add(songKey(this.state.freeQueue[i]!));
    }
    const tracks: CatalogTrack[] = [
      ...this.library.favorites,
      ...this.library.recent,
      ...this.library.playlists.flatMap((playlist) => playlist.tracks),
      ...this.popularPlaylists.flatMap((playlist) => playlist.tracks),
      ...this.discoveryPool,
    ];
    return buildAutoplayPool(tracks, exclude);
  }

  /** The scorer's read of this listener, at this moment. */
  private autoplayContext(): AutoplayContext {
    const recentArtists: string[] = [];
    const current = this.currentFreeTrack();
    if (current) {
      const a0 = trackArtistsNormalized(current)[0];
      if (a0) recentArtists.push(a0);
    }
    for (const item of this.library.recent) {
      const artist = trackArtistsNormalized(item)[0];
      if (artist && !recentArtists.includes(artist)) {
        recentArtists.push(artist);
        if (recentArtists.length >= 2) break;
      }
    }
    return {
      now: Date.now(),
      stats: this.taste.stats,
      session: this.taste.session,
      favoriteKeys: new Set(this.library.favorites.map((track) => songKey(track))),
      recentArtists,
    };
  }

  /** Quietly seeds `discoveryPool` once per artist when local/chart variety is thin. */
  private maybeSeedDiscoveryForTrack(track: CatalogTrack): void {
    if (!this.caps.search || this.discoveryPool.length >= 48) return;
    const primary = track.artists[0]?.name?.trim();
    const norm = trackArtistsNormalized(track)[0];
    if (!primary || !norm || this.seededArtists.has(norm)) return;
    this.seededArtists.add(norm);
    void freeSearchTracks(primary, 6)
      .then((tracks) => {
        if (tracks.length === 0) return;
        const existing = new Set(this.discoveryPool.map((t) => songKey(t)));
        for (const candidate of tracks) {
          const k = songKey(candidate);
          if (!existing.has(k)) {
            existing.add(k);
            this.discoveryPool.push(candidate);
            if (this.discoveryPool.length >= 48) break;
          }
        }
      })
      .catch(() => undefined);
  }

  /**
   * Two-stage prefetch for zero-stall Next / ended transitions:
   *   1) Early (~15%): warm server stream resolution so fast Next clicks hit warm cache.
   *   2) Midpoint (50%): fetch audio bytes into hybrid RAM/IndexedDB cache (audioCache.warm).
   */
  private maybePrefetchNextTrack(): void {
    if (this.source !== 'free' || this.engine.mode !== 'resolve') return;
    const planned = this.state.shuffle ? this.peekPlannedShuffleTarget().index : null;
    const track = nextPrefetchTrack(
      this.state.freeQueue,
      this.state.freeIndex,
      this.state.repeat,
      planned,
    );
    if (!track) return;
    const posMs = this.currentPositionMs();
    const totalMs = this.currentDurationMs();

    if (this.urlWarmIssuedForIndex !== this.state.freeIndex && urlWarmDue(posMs, totalMs)) {
      this.urlWarmIssuedForIndex = this.state.freeIndex;
      void this.canResolveNow()
        .then((can) => {
          if (!can || this.source !== 'free') return;
          void resolveTrackStream({
            trackId: track.id,
            title: track.name,
            artist: trackArtistNames(track),
            durationMs: track.duration_ms > 0 ? track.duration_ms : null,
          }).catch(() => undefined);
        })
        .catch(() => undefined);
    }

    if (this.prefetchIssuedForIndex === this.state.freeIndex) return;
    if (!prefetchDue(posMs, totalMs)) return;
    this.prefetchIssuedForIndex = this.state.freeIndex;
    void this.canResolveNow()
      .then((can) => {
        if (!can || this.source !== 'free') return;
        void this.audioCache
          .warm({
            trackId: track.id,
            title: track.name,
            artist: trackArtistNames(track),
            durationMs: track.duration_ms > 0 ? track.duration_ms : null,
          })
          .catch(() => undefined);
      })
      .catch(() => undefined);
  }

  // ========================================================================
  // Sleep timer — wall-clock wind-down; the semantics live in
  // sleep-timer.ts, the ticking and stopping live here.
  // ========================================================================

  /** Arms a preset countdown; the badge beside the moon starts running. */
  private armSleep(minutes: number): void {
    this.sleepEndsAt = armSleepTimer(Date.now(), minutes);
    this.sleepStopAfterTrack = false;
    this.startSleepTick();
    this.updateSleepVisuals();
    showToast(`Sleep timer set for ${sleepPresetLabel(minutes)}.`);
  }

  /** The no-countdown arm: whatever is playing now is the last song. */
  private armSleepEndOfTrack(): void {
    this.stopSleepTick();
    this.sleepEndsAt = null;
    this.sleepStopAfterTrack = true;
    this.updateSleepVisuals();
    showToast('The player stops after this track.');
  }

  /** Clears any armed state; a real cancel announces itself, internal
   *  clears (the timer doing its job) do not. */
  private disarmSleepTimer(announce: boolean): void {
    const wasActive = this.sleepEndsAt !== null || this.sleepStopAfterTrack;
    this.stopSleepTick();
    this.sleepEndsAt = null;
    this.sleepStopAfterTrack = false;
    this.updateSleepVisuals();
    if (announce && wasActive) showToast('Sleep timer cancelled.');
  }

  private sleepArmed(): boolean {
    return this.sleepEndsAt !== null || this.sleepStopAfterTrack;
  }

  private startSleepTick(): void {
    this.stopSleepTick();
    this.sleepTick = setInterval(() => this.tickSleepTimer(), 1000);
  }

  private stopSleepTick(): void {
    if (this.sleepTick) {
      clearInterval(this.sleepTick);
      this.sleepTick = null;
    }
  }

  /** 1 Hz while a countdown runs: badge refresh, and the one-time
   *  expiry decision. The tick stops itself the moment the deadline is
   *  handled — an armed-but-expired timer must never keep waking up. */
  private tickSleepTimer(): void {
    if (this.sleepEndsAt === null) {
      this.stopSleepTick();
      return;
    }
    if (sleepTimerExpired(this.sleepEndsAt, Date.now())) {
      this.fireSleepTimer();
      return;
    }
    this.updateSleepVisuals();
  }

  /** The deadline's decision: finish the current song first (the normal
   *  case), stop ambience at once (a loop's "end" never comes), or just
   *  disarm (nothing was playing). */
  private fireSleepTimer(): void {
    const track = this.currentFreeTrack();
    const looping = track !== null && isAmbientTrack(track);
    const playing = this.source === 'free' && this.engine.isPlaying;
    switch (sleepFireAction(playing, looping)) {
      case 'stop-after-track':
        this.stopSleepTick();
        this.sleepEndsAt = null;
        this.sleepStopAfterTrack = true;
        this.updateSleepVisuals();
        showToast('Sleep timer ended — the player stops after this track.');
        return;
      case 'stop-now':
        this.engine.pauseIfPlaying();
        this.disarmSleepTimer(false);
        showToast('Sleep timer ended.');
        return;
      case 'disarm':
        this.disarmSleepTimer(false);
        return;
    }
  }

  /** The moon's state: accent + live countdown, or a quiet "end" note. */
  private updateSleepVisuals(): void {
    const armed = this.sleepArmed();
    this.sleepBtn.classList.toggle('is-on', armed);
    this.sleepBtn.setAttribute('aria-pressed', String(armed));
    this.sleepBtn.title = armed ? 'Sleep timer on' : 'Sleep timer';
    const remaining = sleepRemainingMs(this.sleepEndsAt, Date.now());
    if (remaining !== null) {
      this.sleepCount.hidden = false;
      this.sleepCount.textContent = formatSleepCountdown(remaining);
    } else if (this.sleepStopAfterTrack) {
      this.sleepCount.hidden = false;
      this.sleepCount.textContent = 'end';
    } else {
      this.sleepCount.hidden = true;
      this.sleepCount.textContent = '';
    }
  }

  // ---- the sleep menu (the moon's popover) ----

  private openSleepMenu(): void {
    this.closeSleepMenu();
    this.sleepMenu.innerHTML = sleepMenuItems(this.sleepStopAfterTrack, this.sleepEndsAt !== null);
    this.sleepMenu.hidden = false;
    this.sleepBtn.setAttribute('aria-expanded', 'true');
    this.sleepMenu.querySelector<HTMLElement>('.mp-row-menu-item')?.focus();
  }

  private closeSleepMenu(): void {
    if (this.sleepMenu.hidden) return;
    this.sleepMenu.hidden = true;
    this.sleepMenu.innerHTML = '';
    this.sleepBtn.setAttribute('aria-expanded', 'false');
  }

  private sleepMenuOpen(): boolean {
    return !this.sleepMenu.hidden && this.sleepMenu.isConnected;
  }

  private freeNext(auto = false): void {
    const queue = this.state.freeQueue;
    if (this.state.shuffle && queue.length > 1) {
      const { index: planned } = this.peekPlannedShuffleTarget();
      if (planned !== null) {
        void this.playFreeAt(planned, true);
        return;
      }
    }
    const next = nextPlayIndex(
      queue.length,
      this.state.freeIndex,
      { shuffle: this.state.shuffle, repeat: this.state.repeat },
      auto,
    );
    if (next === null) return;
    if (next === 'stop') {
      // Next pressed past the last row — the same "keep going" intent as a
      // natural queue end: autoplay one more, rest only if there is no pool.
      this.noteFreeTrackOutcome();
      if (this.continueWithAutoplay()) return;
      // End of queue: the bar says "Nothing playing" — the source must
      // agree or the mini player keeps showing the finished track
      // underneath (bar and mini disagreeing about the same state).
      this.source = 'none';
      this.lastRecordedPlayUri = null;
      this.updatePlayerBarEmpty();
      this.updateRowStates();
      this.updateQueueView();
      this.syncNavbarIcon();
      return;
    }
    void this.playFreeAt(next, true);
  }

  private freePrev(): void {
    const track = this.currentFreeTrack();
    if (track && this.engine.restartIfActive()) return;
    const queue = this.state.freeQueue;
    if (this.state.shuffle && this.shuffleHistory.length > 0) {
      while (this.shuffleHistory.length > 0) {
        const prevFromHistory = this.shuffleHistory.pop()!;
        if (
          prevFromHistory >= 0 &&
          prevFromHistory < queue.length &&
          prevFromHistory !== this.state.freeIndex
        ) {
          void this.playFreeAt(prevFromHistory, true, false);
          return;
        }
      }
    }
    const prevIdx = prevPlayIndex(queue.length, this.state.freeIndex);
    if (prevIdx === null) return;
    void this.playFreeAt(prevIdx, true, false);
  }

  /** Appends a track to the free queue (the "+" button). */
  private enqueueFree(track: CatalogTrack): void {
    const result = enqueueTrack(
      this.state.freeQueue,
      this.state.freeIndex,
      track,
      this.source === 'free',
    );
    this.state.freeQueue = result.queue as CatalogTrack[];
    this.state.freeIndex = result.index;
    this.invalidateNextPlan();
    this.persist();
    if (result.kind === 'appended') {
      this.updateQueueView();
      showToast('Added to queue.');
      return;
    }
    // Nothing playing yet — this became the track up next (and now).
    void this.playFreeAt(0, true, false);
  }

  /** Restores the persisted free queue display (paused) after a reload. */
  private restoreFreeQueue(): void {
    const track = this.currentFreeTrack();
    if (!track) return;
    this.source = 'free';
    this.engine.resetMode();
    this.syncPlayerBarFree(track, false, 'resolve');
  }

  // ========================================================================
  // Player bar (all sources)
  // ========================================================================

  private isPlaying(): boolean {
    return this.source === 'free' && this.engine.isPlaying;
  }

  private currentDurationMs(): number {
    if (this.source === 'free') {
      if (this.engine.mode === 'preview') return 30_000;
      const audioMs = this.engine.audioDurationMs;
      if (audioMs !== null) return audioMs;
      const track = this.currentFreeTrack();
      return track ? track.duration_ms : 0;
    }
    return 0;
  }

  private currentPositionMs(): number {
    if (this.source === 'free') {
      return this.engine.positionMs;
    }
    return 0;
  }

  /** Updates a cover `<img>` + placeholder smoothly without flashing stale art or grey placeholders on warm covers. */
  private setCoverImage(
    img: HTMLImageElement,
    placeholder: HTMLElement,
    artUrl: string | null,
    alt: string,
    fallbackHtml: string,
  ): void {
    const target = artUrl?.trim() ?? '';
    img.dataset.targetSrc = target;
    placeholder.innerHTML = fallbackHtml;

    if (!target) {
      delete img.dataset.loadedSrc;
      img.removeAttribute('src');
      img.alt = '';
      img.hidden = true;
      placeholder.hidden = false;
      return;
    }

    img.alt = alt;
    if (img.dataset.loadedSrc === target && img.complete && img.naturalWidth > 0) {
      img.hidden = false;
      placeholder.hidden = true;
      return;
    }

    const hadLoaded = Boolean(img.dataset.loadedSrc) && !img.hidden;
    const preloader = new Image();
    let placeholderTimer: ReturnType<typeof setTimeout> | null = null;
    if (hadLoaded) {
      // Briefly hold the current artwork while the new cover decodes so warm/cached
      // switches cross cleanly with zero grey placeholder flash; drop after 140ms
      // on slow networks so mismatched art never lingers.
      placeholderTimer = setTimeout(() => {
        if (img.dataset.targetSrc === target && img.dataset.loadedSrc !== target) {
          img.hidden = true;
          placeholder.hidden = false;
        }
      }, 140);
    } else {
      delete img.dataset.loadedSrc;
      img.hidden = true;
      placeholder.hidden = false;
    }

    const applyLoaded = (): void => {
      if (placeholderTimer !== null) clearTimeout(placeholderTimer);
      if (img.dataset.targetSrc !== target) return;
      img.dataset.loadedSrc = target;
      if (img.src !== target) img.src = target;
      img.hidden = false;
      placeholder.hidden = true;
    };

    preloader.onload = () => {
      if (preloader.naturalWidth > 0) applyLoaded();
    };
    preloader.onerror = () => {
      if (placeholderTimer !== null) clearTimeout(placeholderTimer);
      if (img.dataset.targetSrc !== target) return;
      delete img.dataset.loadedSrc;
      img.removeAttribute('src');
      img.hidden = true;
      placeholder.hidden = false;
    };
    preloader.src = target;
    if (preloader.complete && preloader.naturalWidth > 0) {
      applyLoaded();
    }
  }

  private syncPlayerBarFree(
    track: CatalogTrack,
    playing: boolean,
    mode: 'resolve' | 'preview',
    loadingText?: string,
  ): void {
    const art = pickImage(track.album?.images, 1) ?? pickImage(track.album?.images, 0);
    this.setCoverImage(
      this.pbImg,
      this.pbPlaceholder,
      art,
      `${track.album?.name ?? 'Album'} art`,
      ambientIconFor(track) ?? ICONS.note,
    );
    this.pbTitle.textContent = track.name;
    this.pbSub.textContent = loadingText ?? trackArtistNames(track);
    if (mode === 'preview') {
      this.pbSource.hidden = false;
      this.pbSource.textContent = PREVIEW_LABEL;
    } else {
      this.pbSource.hidden = true;
    }
    this.timeTotal.textContent = formatMs(mode === 'preview' ? 30_000 : track.duration_ms || 0);
    this.playerBar.classList.toggle('is-playing', playing);
    this.syncTransportState();
    this.updatePlayIcon();
    this.updateProgress();
    this.updateMediaSessionTrack(track);
    this.updateMini();
  }

  /** Enables or disables transport controls when nothing is queued/loaded. */
  private syncTransportState(): void {
    const hasTrack = this.source === 'free' && this.currentFreeTrack() !== null;
    this.playerBar.classList.toggle('is-idle', !hasTrack);
    for (const btn of [this.prevBtn, this.playBtn, this.nextBtn]) {
      btn.classList.toggle('is-disabled', !hasTrack);
      btn.setAttribute('aria-disabled', String(!hasTrack));
    }
    this.seek.classList.toggle('is-disabled', !hasTrack);
    this.seek.disabled = !hasTrack;
    this.seek.setAttribute('aria-disabled', String(!hasTrack));
  }

  private updatePlayIcon(): void {
    const playing = this.isPlaying();
    this.playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    this.playBtn.setAttribute('title', playing ? 'Pause' : 'Play');
    const playIcon = this.playBtn.querySelector<HTMLElement>('#mpPlayIcon');
    const pauseIcon = this.playBtn.querySelector<HTMLElement>('#mpPauseIcon');
    if (playIcon) playIcon.style.display = playing ? 'none' : 'block';
    if (pauseIcon) pauseIcon.style.display = playing ? 'block' : 'none';

    const miniPlayIcon = this.miniPlay.querySelector<HTMLElement>('#mpMiniPlayIcon');
    const miniPauseIcon = this.miniPlay.querySelector<HTMLElement>('#mpMiniPauseIcon');
    if (miniPlayIcon) miniPlayIcon.style.display = playing ? 'none' : 'block';
    if (miniPauseIcon) miniPauseIcon.style.display = playing ? 'block' : 'none';
    this.miniPlay.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  }

  private updateProgress(): void {
    const posMs = this.currentPositionMs();
    const totalMs = this.currentDurationMs();
    this.timeCurrent.textContent = formatMs(posMs);
    const ratio = totalMs > 0 ? Math.min(1, posMs / totalMs) : 0;
    if (!this.seekDragging) {
      this.seek.value = String(Math.round(ratio * 1000));
      this.seek.setAttribute('aria-valuetext', formatMs(posMs));
    }
    this.setRangeFill(this.seek);
    this.miniProgressBar.style.width = `${(ratio * 100).toFixed(1)}%`;
  }

  private updatePlayerBarEmpty(): void {
    this.pbTitle.textContent = 'Nothing playing';
    this.pbSub.textContent = 'Pick a song above or try Ambience';
    this.pbSource.hidden = true;
    this.setCoverImage(this.pbImg, this.pbPlaceholder, null, '', ICONS.note);
    this.timeCurrent.textContent = '0:00';
    this.timeTotal.textContent = '0:00';
    this.seek.value = '0';
    this.seek.setAttribute('aria-valuetext', '0:00');
    this.setRangeFill(this.seek);
    this.miniProgressBar.style.width = '0%';
    this.buffering = false;
    this.playerBar.classList.remove('is-playing', 'is-buffering');
    this.syncTransportState();
    this.updatePlayIcon();
    this.stopProgressTimer();
    this.updateMini();
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.metadata = null;
      } catch {
        /* unsupported — non-fatal */
      }
    }
  }

  private startProgressTimer(): void {
    if (this.progressTimer !== null) return;
    this.progressTimer = setInterval(() => this.updateProgress(), PROGRESS_INTERVAL_MS);
  }

  private stopProgressTimer(): void {
    if (this.progressTimer !== null) {
      clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
  }

  // ---- transport ---------------------------------------------------------

  togglePlay(): void {
    if (this.source === 'free') {
      if (!this.engine.hasSource) {
        const track = this.currentFreeTrack();
        if (track) void this.playFreeAt(Math.max(0, this.state.freeIndex), true, false);
        return;
      }
      this.engine.toggle();
    }
  }

  next(): void {
    if (this.source === 'free') {
      this.freeNext();
    }
  }

  prev(): void {
    if (this.source === 'free') {
      this.freePrev();
    }
  }

  // ---- volume ------------------------------------------------------------

  private setVolume(value: number, fromUser: boolean): void {
    const vol = Math.max(0, Math.min(1, value));
    this.engine.setVolume(vol);
    // The APPLIED volume drives the icon and the mute toggle; state.volume
    // keeps the user's chosen level so a mute does not forget it.
    this.appliedVolume = vol;
    if (fromUser) {
      this.state.volume = vol;
      this.persist();
      if (vol > 0) this.lastVolumeBeforeMute = vol;
    }
    this.volumeInput.value = String(Math.round(vol * 100));
    this.setRangeFill(this.volumeInput);
    this.updateVolumeIcon();
  }

  private toggleMute(): void {
    // Decide on the APPLIED volume: state.volume keeps the pre-mute level,
    // so the old check always re-muted (a no-op) and only dragging the
    // slider could bring sound back.
    const current = this.appliedVolume;
    if (current > 0) {
      this.lastVolumeBeforeMute = current;
      this.setVolume(0, false);
    } else {
      const restore =
        this.lastVolumeBeforeMute ?? (this.state.volume > 0 ? this.state.volume : 0.7);
      this.setVolume(restore, true);
    }
  }

  private updateVolumeIcon(): void {
    const vol = this.appliedVolume;
    this.volIconHigh.style.display = vol >= 0.5 ? 'inline' : 'none';
    this.volIconLow.style.display = vol > 0 && vol < 0.5 ? 'inline' : 'none';
    this.volIconMute.style.display = vol <= 0 ? 'inline' : 'none';
    const muted = vol <= 0;
    this.volIconHigh.parentElement?.setAttribute('title', muted ? 'Unmute' : 'Mute');
    this.volIconHigh.parentElement?.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
  }

  // ---- repeat / shuffle ----------------------------------------------------

  private applyRepeatVisuals(): void {
    const mode = this.state.repeat;
    this.repeatBtn.classList.toggle('is-on', mode !== 'off');
    this.repeatBtn.classList.toggle('is-one', mode === 'one');
    this.repeatBtn.setAttribute('aria-pressed', String(mode !== 'off'));
    this.repeatBtn.setAttribute('aria-label', `Repeat: ${mode}`);
    this.repeatBtn.title = `Repeat: ${mode}`;
  }

  private cycleRepeat(): void {
    const idx = REPEAT_MODES.indexOf(this.state.repeat);
    this.state.repeat = REPEAT_MODES[(idx + 1) % REPEAT_MODES.length];
    this.invalidateNextPlan();
    this.persist();
    this.applyRepeatVisuals();
  }

  private toggleShuffle(): void {
    this.state.shuffle = !this.state.shuffle;
    this.resetShuffleTracking();
    if (this.state.shuffle && this.state.freeIndex >= 0) {
      this.shufflePlayed.add(this.state.freeIndex);
    }
    this.persist();
    this.shuffleBtn.classList.toggle('is-on', this.state.shuffle);
    this.shuffleBtn.setAttribute('aria-pressed', String(this.state.shuffle));
    this.shuffleBtn.setAttribute('aria-label', this.state.shuffle ? 'Shuffle on' : 'Shuffle off');
  }

  // ---- seek ----------------------------------------------------------------

  private previewSeek(): void {
    const totalMs = this.currentDurationMs();
    const ratio = Number(this.seek.value) / 1000;
    const posMs = ratio * totalMs;
    this.timeCurrent.textContent = formatMs(posMs);
    this.seek.setAttribute('aria-valuetext', formatMs(posMs));
    this.setRangeFill(this.seek);
    if (!this.seekDragging) {
      if (this.seekDebounce !== null) clearTimeout(this.seekDebounce);
      this.seekDebounce = setTimeout(() => {
        this.seekDebounce = null;
        this.commitSeekTo(posMs);
      }, 180);
    }
  }

  private commitSeek(): void {
    if (this.seekDebounce !== null) {
      clearTimeout(this.seekDebounce);
      this.seekDebounce = null;
    }
    const totalMs = this.currentDurationMs();
    const posMs = (Number(this.seek.value) / 1000) * totalMs;
    this.commitSeekTo(posMs);
    this.seekDragging = false;
    this.updateProgress();
  }

  private commitSeekTo(posMs: number): void {
    if (this.source === 'free') {
      this.engine.seekToMs(posMs);
    }
  }

  // ========================================================================
  // Bootstrap
  // ========================================================================

  private async bootstrap(): Promise<void> {
    // Fire capabilities and popular charts in parallel so Home does not wait
    // behind the capabilities round-trip before painting charts.
    await Promise.all([this.checkCapabilities(), this.loadHome()]);
  }

  private async checkCapabilities(): Promise<void> {
    this.caps = await fetchMusicCapabilities();
    this.capsChecked = true;
    if (!this.caps.search) {
      this.announceSearchOffline();
      this.renderHomeUnavailable(
        'The music service is off here — favorites and ambience still work.',
      );
    } else {
      this.clearSearchNotice();
      this.searchIdleSub.textContent = 'Songs, artists, or albums — results play right here.';
      this.searchSuggest.hidden = false;
      if (!this.homeLoaded) {
        void this.loadHome();
      }
    }
  }

  /** The one offline voice: the server's own diagnosis beats the
   *  generic "looks offline" copy ("yt-dlp is unavailable" tells the
   *  owner what to fix), and the idle hero must not
   *  keep promising what the notice just denied. Say what still works
   *  instead: favorites and the local playlist never touch the API.
   *  The example chips hide too — every one of them would just fail. */
  private announceSearchOffline(): void {
    this.showSearchNotice(
      this.caps.reason ?? 'Search needs the Padify music API — it looks offline here.',
    );
    this.searchIdleSub.textContent =
      'Search is offline here — favorites and your playlists still work.';
    this.searchSuggest.hidden = true;
  }

  /** Plays a list of tracks starting at `index` through the free engine. */
  private async playTrackList(tracks: CatalogTrack[], index: number): Promise<void> {
    if (tracks.length === 0) return;
    const startIndex = Math.max(0, Math.min(index, tracks.length - 1));
    this.resetShuffleTracking();
    this.state.freeQueue = [...tracks];
    await this.playFreeAt(startIndex, true, false);
  }

  private showSearchNotice(message: string): void {
    this.searchNotice.textContent = message;
    this.searchNotice.hidden = false;
  }

  private clearSearchNotice(): void {
    this.searchNotice.hidden = true;
  }

  // ========================================================================
  // Library views (favorites + the playlists hub & detail)
  // ========================================================================

  /** The playlist the detail pane is showing (null = the hub grid). */
  private playlistSelection: string | null = null;

  /** Rows inside one playlist render under a queue id that names the
   *  playlist — play-list clicks resume that playlist's queue. */
  private playlistQueueId(id: string): string {
    return `local-playlist:${id}`;
  }

  /** Re-renders every library-backed view. Call sites that only touch one
   *  slice could call the finer renderers, but favorites + playlists
   *  interact often enough (hearts live inside playlists too) that one
   *  entry point keeps the views honest. */
  private renderLibrary(): void {
    if (this.playlistSelection && !this.library.getPlaylist(this.playlistSelection)) {
      this.playlistSelection = null; // deleted underneath — back to the hub
    }
    this.renderHomeRecent();
    this.renderFavorites();
    this.renderPlaylists();
    this.renderPlaylistDetail();
    this.updateQueueView();
  }

  private renderHomeRecent(): void {
    const recent = this.library.recent;
    this.homeRecentSection.hidden = recent.length === 0;
    if (recent.length === 0) {
      this.queues.delete('recent');
      this.homeRecentList.innerHTML = '';
      this.homeRecentCount.textContent = '';
      this.homeRecentToggle.hidden = true;
      return;
    }
    const COLLAPSED_COUNT = 5;
    const expanded = this.recentExpanded && recent.length > COLLAPSED_COUNT;
    const visible = expanded ? recent : recent.slice(0, COLLAPSED_COUNT);
    const total = formatTotalDuration(recent);
    this.homeRecentCount.textContent = `${recent.length === 1 ? '1 song' : `${recent.length} songs`}${total ? ` · ${total}` : ''}`;
    this.homeRecentToggle.hidden = recent.length <= COLLAPSED_COUNT;
    this.homeRecentToggle.textContent = expanded ? 'Show less' : `Show all (${recent.length})`;
    this.renderTrackRows(this.homeRecentList, visible, 'recent', true);
    // Keep the full history in the queue map so playing any visible row plays from all recent plays.
    this.queues.set('recent', recent);
  }

  private renderFavorites(): void {
    const favorites = this.library.favorites;
    this.queues.set('favorites', favorites);
    this.favoritesList.innerHTML = favorites
      .map((track, idx) => trackRow(track, 'favorites', { index: idx + 1 }))
      .join('');
    this.favoritesEmpty.hidden = favorites.length > 0;
    this.favPlayAll.hidden = favorites.length === 0;
    const total = formatTotalDuration(favorites);
    this.favCount.textContent =
      favorites.length > 0
        ? `${favorites.length === 1 ? '1 song' : `${favorites.length} songs`}${total ? ` · ${total}` : ''}`
        : '';
    this.refreshRowHearts(this.favoritesList);
    this.updateRowStates();
  }

  /** The hub grid — every playlist, user-made and pinned alike. */
  private renderPlaylists(): void {
    const playlists = this.library.playlists;
    this.playlistsCount.textContent = playlists.length > 0 ? `${playlists.length}` : '';
    this.playlistGrid.innerHTML = playlists.map(playlistTile).join('');
    this.playlistsEmpty.hidden = playlists.length > 0;
    this.playlistNew.hidden = playlists.length >= MAX_PLAYLISTS;
  }

  /** The opened playlist — its tracks, and the actions its kind allows:
   *  user playlists rename / empty / delete, pinned ones unpin. */
  private renderPlaylistDetail(): void {
    const id = this.playlistSelection;
    this.playlistHub.hidden = id !== null;
    this.playlistDetail.hidden = id === null;
    if (!id) return;

    const playlist = this.library.getPlaylist(id);
    if (!playlist) return; // renderLibrary already reset the selection

    const tracks = playlist.tracks;
    this.playlistName.textContent = playlist.name;
    const queueId = this.playlistQueueId(id);
    if (tracks.length > 0) {
      this.queues.set(queueId, tracks);
      this.localPlaylistList.innerHTML = tracks
        .map((track, idx) => trackRow(track, queueId, { index: idx + 1 }))
        .join('');
    } else {
      this.queues.delete(queueId);
      this.localPlaylistList.innerHTML = '';
    }
    this.localPlaylistEmpty.hidden = tracks.length > 0;
    this.playlistPlayAll.hidden = tracks.length === 0;
    const total = formatTotalDuration(tracks);
    this.playlistCount.textContent =
      tracks.length > 0
        ? `${tracks.length === 1 ? '1 song' : `${tracks.length} songs`}${total ? ` · ${total}` : ''}`
        : '';

    const pinned = Boolean(playlist.source);
    this.playlistRename.hidden = pinned;
    this.playlistClear.hidden = pinned || tracks.length === 0;
    this.playlistDelete.hidden = pinned;
    this.playlistUnpin.hidden = !pinned;
    this.refreshRowHearts(this.localPlaylistList);
    this.updateRowStates();
  }

  /** The ambience list — the same twelve tracks every session. */
  private renderAmbience(): void {
    const tracks = ambientTracks();
    this.queues.set(AMBIENCE_QUEUE_ID, tracks);
    this.ambienceList.innerHTML = tracks
      .map((track) => trackRow(track, AMBIENCE_QUEUE_ID))
      .join('');
    this.refreshRowHearts(this.ambienceList);
    this.updateRowStates();
  }

  /** Compact Focus Ambience quick-launch strip on the redesigned Home view. */
  private renderHomeAmbienceStrip(): void {
    const featured = AMBIENT_SOUNDS.slice(0, 6);
    this.homeAmbienceGrid.innerHTML = featured.map(homeAmbienceTile).join('');
    this.updateHomeAmbienceStates();
  }

  private updateHomeAmbienceStates(): void {
    const currentUri = this.currentTrackUri();
    const playing = this.isPlaying();
    this.homeAmbienceGrid.querySelectorAll<HTMLElement>('.mp-ambience-tile').forEach((tile) => {
      const isCurrent = tile.dataset.trackUri === currentUri;
      tile.classList.toggle('is-current', isCurrent);
      tile.classList.toggle('is-playing', isCurrent && playing);
      tile.setAttribute('aria-pressed', String(isCurrent && playing));
    });
  }

  /** The hub's New playlist: create, then open it. */
  private async createNewPlaylist(): Promise<void> {
    const name = await promptDialog({
      title: 'New playlist',
      value: '',
      placeholder: 'Playlist name',
      confirm: 'Create',
    });
    if (name === null || !name.trim()) return;
    const created = this.library.createPlaylist(name);
    if (!created) {
      showToast(`Playlist limit reached (${MAX_PLAYLISTS}).`);
      return;
    }
    this.playlistSelection = created.id;
    this.renderLibrary();
    showToast('Playlist created.');
  }

  private async renameSelectedPlaylist(): Promise<void> {
    const playlist = this.playlistSelection
      ? this.library.getPlaylist(this.playlistSelection)
      : null;
    if (!playlist) return;
    const name = await promptDialog({
      title: 'Rename playlist',
      value: playlist.name,
      confirm: 'Rename',
    });
    if (name === null || !name.trim()) return;
    this.library.renamePlaylist(playlist.id, name);
    this.renderLibrary();
  }

  private deleteSelectedPlaylist(): void {
    const playlist = this.playlistSelection
      ? this.library.getPlaylist(this.playlistSelection)
      : null;
    if (!playlist) return;
    this.library.deletePlaylist(playlist.id);
    this.playlistSelection = null;
    this.renderLibrary();
    showToast('Playlist deleted.');
  }

  private unpinSelectedPlaylist(): void {
    const playlist = this.playlistSelection
      ? this.library.getPlaylist(this.playlistSelection)
      : null;
    if (!playlist) return;
    this.library.deletePlaylist(playlist.id);
    this.playlistSelection = null;
    this.renderLibrary();
    this.renderPopular();
    showToast('Unpinned from Playlists.');
  }

  private clearSelectedPlaylist(): void {
    const playlist = this.playlistSelection
      ? this.library.getPlaylist(this.playlistSelection)
      : null;
    if (!playlist) return;
    playlist.tracks = [];
    this.library.persist();
    this.renderLibrary();
    showToast('Playlist emptied.');
  }

  // ========================================================================
  // Rows (shared by every list)
  // ========================================================================

  private renderTrackRows(
    container: HTMLElement,
    tracks: CatalogTrack[],
    queueId: string,
    numbered = false,
  ): void {
    const withArt: CatalogTrack[] = tracks.filter((t) => t && t.uri);
    this.queues.set(queueId, withArt);
    container.dataset.queueId = queueId;
    container.innerHTML = withArt
      .map((track, idx) => trackRow(track, queueId, numbered ? { index: idx + 1 } : {}))
      .join('');
    this.updateRowStates();
    this.refreshRowHearts(container);
  }

  private updateRowStates(): void {
    const currentUri = this.currentTrackUri();
    const playing = this.isPlaying();
    const activeFree = this.source === 'free' && this.state.freeIndex >= 0;
    this.root.querySelectorAll<HTMLElement>('.sp-row').forEach((row) => {
      const qIdxRaw = row.dataset.queueIndex;
      let isCurrent: boolean;
      let isPast = false;
      if (qIdxRaw !== undefined) {
        const qIdx = Number(qIdxRaw);
        isCurrent = activeFree && qIdx === this.state.freeIndex;
        isPast = activeFree && qIdx < this.state.freeIndex;
      } else {
        const uri = row.dataset.trackUri;
        isCurrent = currentUri !== null && uri === currentUri;
      }
      row.classList.toggle('is-current', isCurrent);
      row.classList.toggle('is-playing', isCurrent && playing);
      row.classList.toggle('is-past', isPast);
    });
    this.updateHomeAmbienceStates();
  }

  private currentTrackUri(): string | null {
    return this.source === 'free' ? (this.currentFreeTrack()?.uri ?? null) : null;
  }

  // ---- hearts (local favorites) ---------------------------------------------

  /** Fills the heart buttons in a freshly rendered list — local favorites. */
  private refreshRowHearts(container: HTMLElement): void {
    // Rows, not '[data-like]' rows: the attribute rides the inner
    // .sp-row-like button (rows.ts), so the old selector matched nothing
    // and every heart rendered unfilled — in the Favorites view a click on
    // a wrongly-empty heart REMOVED the favorite.
    container.querySelectorAll<HTMLElement>('.sp-row').forEach((row) => {
      this.setRowHeart(row, this.library.isFavorite(row.dataset.trackId ?? ''));
    });
  }

  private setRowHeart(row: HTMLElement, filled: boolean): void {
    const like = row.querySelector<HTMLElement>('[data-like]');
    if (!like) return;
    like.classList.toggle('is-fav', filled);
    like.setAttribute('aria-pressed', String(filled));
    like.innerHTML = filled ? ICONS.heartFilled : ICONS.heart;
  }

  private async toggleRowLike(row: HTMLElement): Promise<void> {
    const track = this.trackFromRow(row);
    if (!track) return;

    const nowFav = this.library.toggleFavorite(track);
    this.setRowHeart(row, nowFav);
    this.renderLibrary();
  }

  private trackFromRow(row: HTMLElement): CatalogTrack | null {
    const trackId = row.dataset.trackId ?? '';
    const queueId = row.dataset.queueId ?? '';
    const queue = this.queues.get(queueId);
    // Playlist rows carry their playlist in the queue id — the map can go
    // stale across re-renders, the library cannot.
    const playlistTracks = queueId.startsWith('local-playlist:')
      ? (this.library.getPlaylist(queueId.slice('local-playlist:'.length))?.tracks ?? [])
      : [];
    return (
      queue?.find((track) => track.id === trackId) ??
      playlistTracks.find((track) => track.id === trackId) ??
      this.state.freeQueue.find((track) => track.id === trackId) ??
      this.library.favorites.find((track) => track.id === trackId) ??
      null
    );
  }

  // ---- the row action menu (the playlists menu, and friends) -------------------

  private openRowMenu(row: HTMLElement, button: HTMLElement): void {
    const track = this.trackFromRow(row);
    if (!track) return;
    this.closeRowMenu();

    this.rowMenu.innerHTML = rowMenuItems();
    this.rowMenu.classList.remove('is-upward');
    row.appendChild(this.rowMenu);
    this.rowMenu.hidden = false;

    // Flip upward when opening on rows near the bottom of the scroll pane so
    // the menu never clips underneath the player bar.
    const scroller = row.closest('.mp-scroll');
    if (scroller) {
      const rowRect = row.getBoundingClientRect();
      const scrollRect = scroller.getBoundingClientRect();
      const spaceBelow = scrollRect.bottom - rowRect.bottom;
      const spaceAbove = rowRect.top - scrollRect.top;
      if (spaceBelow < 140 && spaceAbove > spaceBelow) {
        this.rowMenu.classList.add('is-upward');
      }
    }

    button.setAttribute('aria-expanded', 'true');
    this.rowMenuOpener = button;
    this.rowMenu.querySelector<HTMLElement>('.mp-row-menu-item')?.focus();
  }

  /** Swaps the open ⋯ menu into its playlists panel — every playlist, a
   * quiet check on the ones already holding the track, and New playlist.
   * The menu stays open and focused; Escape or an outside click closes. */
  private openPlaylistPicker(row: HTMLElement): void {
    const track = this.trackFromRow(row);
    if (!track) return;
    const entries = this.library.playlists.map((item) => ({
      id: item.id,
      name: item.name,
      count: item.tracks.length,
      contains: item.tracks.some((candidate) => candidate.id === track.id),
    }));
    this.rowMenu.innerHTML = playlistPickerItems(entries, {
      canCreate: this.library.playlists.length < MAX_PLAYLISTS,
    });
    // Still mounted on the row from openRowMenu — only the content swapped.
    this.rowMenu.hidden = false;
    const scroller = row.closest('.mp-scroll');
    if (scroller) {
      const rowRect = row.getBoundingClientRect();
      const scrollRect = scroller.getBoundingClientRect();
      const spaceBelow = scrollRect.bottom - rowRect.bottom;
      const spaceAbove = rowRect.top - scrollRect.top;
      this.rowMenu.classList.toggle('is-upward', spaceBelow < 220 && spaceAbove > spaceBelow);
    }
    this.rowMenu.querySelector<HTMLElement>('.mp-row-menu-item')?.focus();
  }

  private rowMenuOpener: HTMLElement | null = null;

  private closeRowMenu(): void {
    if (this.rowMenu.hidden) return;
    this.rowMenu.hidden = true;
    this.rowMenu.classList.remove('is-upward');
    this.rowMenu.remove();
    this.rowMenu.innerHTML = '';
    if (this.rowMenuOpener) {
      this.rowMenuOpener.setAttribute('aria-expanded', 'false');
      this.rowMenuOpener = null;
    }
  }

  /** True while the row ⋯ menu is open (the Escape-consumption guard). */
  private rowMenuOpen(): boolean {
    return !this.rowMenu.hidden && this.rowMenu.isConnected;
  }

  /** Dispatches a pick from the ⋯ menu. The menu closes itself only for
   * the terminal actions — the picker stays open so the user sees where
   * the track went (each playlist row shows its checked state). */
  private handleRowMenuAction(action: string, item: HTMLElement, row: HTMLElement | null): void {
    if (!row) return;
    const track = this.trackFromRow(row);
    if (!track) {
      this.closeRowMenu();
      return;
    }

    if (action === 'queue') {
      this.closeRowMenu();
      this.enqueueFree(track);
      return;
    }

    if (action === 'playlist-picker') {
      this.openPlaylistPicker(row);
      return;
    }

    if (action === 'playlist-add') {
      this.closeRowMenu();
      const result = this.library.addToPlaylist(item.dataset.playlistId ?? '', track);
      if (result === 'missing') showToast('That playlist is gone.');
      else if (result === 'duplicate') showToast('Already in that playlist.');
      else if (result === 'full') showToast('That playlist is full (300 songs).');
      else showToast('Saved to playlist.');
      this.renderLibrary();
      return;
    }

    if (action === 'playlist-new') {
      this.closeRowMenu();
      void this.createAndAddToNewPlaylist(track);
      return;
    }
  }

  /** New playlist straight from the ⋯ menu: name it, create it, and the
   * track that asked is already inside. */
  private async createAndAddToNewPlaylist(track: CatalogTrack): Promise<void> {
    const name = await promptDialog({
      title: 'New playlist',
      value: '',
      placeholder: 'Playlist name',
      confirm: 'Create',
    });
    if (name === null || !name.trim()) return;
    const created = this.library.createPlaylist(name);
    if (!created) {
      showToast(`Playlist limit reached (${MAX_PLAYLISTS}).`);
      return;
    }
    this.library.addToPlaylist(created.id, track);
    this.renderLibrary();
    showToast('Saved to playlist.');
  }

  // ========================================================================
  // Home (popular songs + editorial playlists through the Padify API)
  // ========================================================================

  private popularPlaylists: PopularPlaylist[] = [];
  private homeLoaded = false;
  private homeLoadingPromise: Promise<void> | null = null;
  /** One silent partial-payload heal at a time (see healPartialHome). */
  private homeHealRunning = false;
  private homeHealAttemptedAt = 0;

  private async loadHome(): Promise<void> {
    if (this.homeLoaded) {
      // A PARTIAL payload is rendered but not settled: the rest of the
      // charts may have recovered upstream since. Re-open the modal = a
      // fresh chance to finish the picture (silently — nothing visible
      // flickers while the cards stay on screen).
      this.healPartialHome();
      return;
    }
    if (this.homeLoadingPromise) return this.homeLoadingPromise;

    this.homeEmpty.hidden = true;
    this.homeSpotlight.hidden = true;
    this.homeChartsSection.hidden = true;
    this.homeTracksSection.hidden = true;
    this.homeLoading.hidden = false;

    this.homeLoadingPromise = (async () => {
      try {
        this.popularPlaylists = await fetchPopularMusic();
      } catch (err) {
        this.homeLoading.hidden = true;
        // The capabilities contract owns the hero while the service is
        // off: checkCapabilities() paints (or is about to paint) the one
        // honest line built on the server's own `reason`. The charts 503
        // ("disabled on this server") is a CONSEQUENCE of that same off
        // state — painting it over the contract's line raced whichever
        // bootstrap answered last, so Home contradicted the Search
        // notice beside it (the CI red on 2cad4ab). While caps say off,
        // a charts failure changes nothing; when caps say on, the
        // server's diagnosis (or the generic line) leads as before.
        if (!(this.capsChecked && !this.caps.search)) {
          this.renderHomeUnavailable(
            err instanceof FreeMusicError
              ? err.message
              : 'Popular music is not available right now — favorites and ambience still work.',
          );
        }
        return;
      } finally {
        this.homeLoadingPromise = null;
      }
      this.homeLoading.hidden = true;
      this.homeLoaded = true;
      this.homeHealAttemptedAt = Date.now();
      this.renderPopular();
    })();
    return this.homeLoadingPromise;
  }

  /** The charts the Home view rendered are fewer than the payload's
   *  steady-state shape (a storefront's feed failed upstream and dropped
   *  out — the "2 charts instead of 4" session freeze). The client cache
   *  expires partial payloads after 30s and the server holds a partial
   *  response for 60s, so one attempt per ~65s crosses both windows and
   *  the next open can land the missing charts. Silent by design: a worse
   *  answer never repaints (the count only grows), and a failed one is
   *  dropped — the cards on screen keep standing. */
  private healPartialHome(): void {
    if (this.homeHealRunning) return;
    if (this.popularPlaylists.length === 0) return; // unavailable ≠ partial
    if (this.popularPlaylists.length >= POPULAR_EXPECTED_CHARTS) return;
    const now = Date.now();
    if (now - this.homeHealAttemptedAt < HOME_HEAL_MIN_INTERVAL_MS) return;
    this.homeHealAttemptedAt = now;
    this.homeHealRunning = true;
    void (async () => {
      try {
        const playlists = await fetchPopularMusic();
        if (playlists.length > this.popularPlaylists.length) {
          this.popularPlaylists = playlists;
          this.renderPopular();
        }
      } catch {
        // The heal is opportunistic — a failed probe changes nothing.
      } finally {
        this.homeHealRunning = false;
      }
    })();
  }

  private renderPopular(): void {
    if (this.popularPlaylists.length === 0) {
      this.renderHomeUnavailable('Nothing popular to show right now — Search still works.');
      return;
    }
    this.homeEmpty.hidden = true;
    this.homeLoading.hidden = true;
    this.homeSpotlight.hidden = false;
    this.homeChartsSection.hidden = false;
    this.homeTracksSection.hidden = false;
    const chartsCount = this.popularPlaylists.length;
    this.homeChartsCount.textContent = chartsCount === 1 ? '1 chart' : `${chartsCount} charts`;

    this.homeCards.innerHTML = this.popularPlaylists
      .map((playlist) => playlistCard(playlist, this.library.isPinned(playlist.id)))
      .join('');
    const selected =
      this.popularPlaylists.find((playlist) => playlist.id === this.selectedPopularId) ??
      this.popularPlaylists[0]!;
    this.selectPlaylist(selected);
  }

  /** The card the user last picked (pin re-renders must not reset it). */
  private selectedPopularId: string | null = null;

  private selectPlaylist(playlist: PopularPlaylist): void {
    this.selectedPopularId = playlist.id;
    this.homeTitle.textContent = playlist.name;
    const count = playlist.tracks.length;
    const countText = count === 1 ? '1 song' : `${count} songs`;
    this.homeCount.textContent = countText;

    const totalDur = formatTotalDuration(playlist.tracks);
    this.homeDuration.textContent = totalDur;
    this.homeDurationSep.hidden = !totalDur;

    // Top artists summary inside spotlight
    const uniqueArtists: string[] = [];
    for (const track of playlist.tracks) {
      const firstArtist = track.artists[0]?.name;
      if (firstArtist && !uniqueArtists.includes(firstArtist)) {
        uniqueArtists.push(firstArtist);
      }
      if (uniqueArtists.length >= 3) break;
    }
    this.homeTopArtists.textContent =
      uniqueArtists.length > 0 ? `Featuring ${uniqueArtists.join(', ')}` : '';

    // Spotlight artwork + subtle blurred backdrop
    const cover =
      (playlist.image && playlist.image.trim()) ||
      pickImage(playlist.tracks[0]?.album?.images, 0) ||
      pickImage(playlist.tracks[1]?.album?.images, 0);
    if (cover) {
      this.homeSpotlightArt.innerHTML = `<img src="${escapeHtml(cover)}" alt="">`;
      this.homeSpotlightBackdrop.style.backgroundImage = `url("${cover.replace(/["\\]/g, '\\$&')}")`;
    } else {
      this.homeSpotlightArt.innerHTML = `<span class="mp-spotlight-placeholder">${ICONS.disc}</span>`;
      this.homeSpotlightBackdrop.style.backgroundImage = '';
    }

    // Spotlight Pin state
    const pinned = this.library.isPinned(playlist.id);
    this.homePin.setAttribute('aria-pressed', String(pinned));
    this.homePin.classList.toggle('is-pinned', pinned);
    this.homePinLabel.textContent = pinned ? 'Pinned' : 'Pin';

    // Tracklist subhead + numbered rows
    this.homeListHeading.textContent = playlist.name;
    this.homeListMeta.textContent = totalDur ? `${countText} · ${totalDur}` : countText;
    this.renderTrackRows(this.homeList, playlist.tracks, `popular:${playlist.id}`, true);

    for (const card of this.homeCards.querySelectorAll<HTMLButtonElement>('.mp-popular-card')) {
      const active = card.dataset.playlistId === playlist.id;
      card.classList.toggle('is-selected', active);
      card.setAttribute('aria-pressed', String(active));
    }
  }

  /** Pin / unpin a Home chart playlist into the local library. */
  private togglePinPopular(playlistId: string): void {
    if (this.library.isPinned(playlistId)) {
      const pinned = this.library.playlists.find((item) => item.source?.playlistId === playlistId);
      if (!pinned) return;
      this.library.deletePlaylist(pinned.id);
      if (this.playlistSelection === pinned.id) this.playlistSelection = null;
      this.renderLibrary();
      this.renderPopular();
      showToast('Unpinned from Playlists.');
      return;
    }

    const playlist = this.popularPlaylists.find((item) => item.id === playlistId);
    if (!playlist) return;
    const result = this.library.pinPopular(playlist);
    if (result === 'exists') return;
    if (result === 'full') {
      showToast(`Playlist limit reached (${MAX_PLAYLISTS}) — unpin one first.`);
      return;
    }
    this.renderLibrary();
    this.renderPopular();
    showToast('Pinned to Playlists.');
  }

  private renderHomeUnavailable(message?: string): void {
    this.popularPlaylists = [];
    this.homeLoading.hidden = true;
    this.homeSpotlight.hidden = true;
    this.homeChartsSection.hidden = true;
    this.homeTracksSection.hidden = true;
    this.homeCards.innerHTML = '';
    this.homeList.innerHTML = '';
    this.homeTitle.textContent = 'Home';
    this.homeCount.textContent = '';
    this.homeEmptyText.textContent =
      message ??
      'Popular music is not configured on this server — favorites and ambience still work.';
    this.homeEmpty.hidden = false;
  }

  // ========================================================================
  // Search (the catalog through the Padify API)
  // ========================================================================

  private showSearchIdle(): void {
    this.searchIdle.hidden = false;
    this.resultsView.hidden = true;
    this.resultsSkip.hidden = true;
  }

  private showSearchResults(): void {
    this.searchIdle.hidden = true;
    this.resultsView.hidden = false;
  }

  private async runSearch(query: string): Promise<void> {
    const trimmed = query.trim();
    const seq = ++this.searchSeq;
    if (trimmed.length < 2) {
      this.showSearchIdle();
      this.clearSearchNotice();
      return;
    }

    if (!this.capsChecked) await this.checkCapabilities();
    if (seq !== this.searchSeq) return; // a newer keystroke won
    if (!this.caps.search) {
      this.announceSearchOffline();
      return;
    }
    this.clearSearchNotice();

    this.showSearchResults();
    this.resultsList.innerHTML =
      '<div class="sp-skeleton-row"></div><div class="sp-skeleton-row"></div><div class="sp-skeleton-row"></div>';
    this.resultsEmpty.hidden = true;

    try {
      const rawTracks = await freeSearchTracks(trimmed, FREE_SEARCH_LIMIT);
      if (seq !== this.searchSeq) return; // stale response — drop it
      const tracks = dedupeSearchTracks(rawTracks);
      this.renderTrackRows(this.resultsList, tracks, 'free-search');
      this.resultsCount.textContent = tracks.length > 0 ? `${tracks.length} songs` : '';
      this.resultsEmpty.hidden = tracks.length > 0;
      if (tracks.length === 0) {
        // No catalog is infinite — niche, regional and very-local tracks
        // miss it. The skip action is the honest way
        // out: same rows, straight title matching, no internals named.
        this.resultsEmptyText.textContent = `Nothing found for “${trimmed}”.`;
        this.resultsSkip.hidden = false;
      } else {
        this.resultsSkip.hidden = true;
      }
    } catch (err) {
      if (seq !== this.searchSeq) return; // stale failure — drop it too
      this.resultsList.innerHTML = '';
      this.resultsCount.textContent = '';
      this.resultsEmpty.hidden = true;
      // Back to the idle view: the Results header used to stay behind
      // with nothing under it while the notice explained above — an
      // orphaned header over a void.
      this.showSearchIdle();
      this.showSearchNotice(
        err instanceof FreeMusicError ? err.message : 'Search failed — try again.',
      );
    }
  }

  /**
   * The skip-the-catalog search: same rows, different backend. Called
   * only from the empty-results action — the user's explicit ask, never
   * an automatic substitution (the old silent fallback is gone).
   */
  private async runDirectSearch(query: string): Promise<void> {
    const trimmed = query.trim();
    if (trimmed.length < 2) return;
    const seq = ++this.searchSeq;

    this.showSearchResults();
    this.resultsList.innerHTML =
      '<div class="sp-skeleton-row"></div><div class="sp-skeleton-row"></div><div class="sp-skeleton-row"></div>';
    this.resultsEmpty.hidden = true;
    this.resultsCount.textContent = '';

    try {
      const tracks = await directSearchTracks(trimmed, FREE_SEARCH_LIMIT);
      if (seq !== this.searchSeq) return; // a newer keystroke won
      this.renderTrackRows(this.resultsList, tracks, 'free-direct');
      this.resultsCount.textContent = tracks.length > 0 ? `${tracks.length} songs` : '';
      this.resultsEmpty.hidden = tracks.length > 0;
      if (tracks.length === 0) {
        this.resultsEmptyText.textContent = `Nothing found for “${trimmed}” anywhere — try different words.`;
        this.resultsSkip.hidden = true; // already skipped; don't offer it twice
      }
    } catch (err) {
      if (seq !== this.searchSeq) return; // stale failure — drop it too
      this.resultsList.innerHTML = '';
      this.resultsCount.textContent = '';
      this.resultsEmpty.hidden = true;
      this.showSearchIdle();
      this.showSearchNotice(
        err instanceof FreeMusicError ? err.message : 'Search failed — try again.',
      );
    }
  }

  // ========================================================================
  // Queue view
  // ========================================================================

  private updateQueueCount(): void {
    const remaining = freeQueueRemaining(this.state.freeQueue.length, this.state.freeIndex);
    this.queueCount.textContent = remaining > 0 ? String(remaining) : '';
    this.queueCount.hidden = remaining === 0;
  }

  private updateQueueView(): void {
    this.updateQueueCount();
    if (this.views.queue.hidden) return;

    const queue = this.state.freeQueue;
    this.queueClear.hidden = queue.length === 0;
    this.queueSave.hidden = queue.length === 0 || this.library.playlists.length >= MAX_PLAYLISTS;
    const total = formatTotalDuration(queue);
    this.queueHeaderCount.textContent =
      queue.length > 0
        ? `${queue.length === 1 ? '1 song' : `${queue.length} songs`}${total ? ` · ${total}` : ''}`
        : '';
    this.queueList.innerHTML = queue.map((track, index) => queueRow(track, index)).join('');
    this.queueEmpty.hidden = queue.length > 0;
    this.refreshRowHearts(this.queueList);
    this.updateRowStates();
  }

  private async saveQueueAsPlaylist(): Promise<void> {
    if (this.state.freeQueue.length === 0) return;
    const name = await promptDialog({
      title: 'Save queue as playlist',
      value: '',
      placeholder: 'Playlist name',
      confirm: 'Save',
    });
    if (name === null || !name.trim()) return;
    const created = this.library.createPlaylist(name);
    if (!created) {
      showToast(`Playlist limit reached (${MAX_PLAYLISTS}).`);
      return;
    }
    for (const track of this.state.freeQueue) {
      this.library.addToPlaylist(created.id, track);
    }
    this.renderLibrary();
    this.updateQueueView();
    showToast(`Saved ${this.state.freeQueue.length} tracks to “${created.name}”.`);
  }

  private removeFromQueue(index: number): void {
    const result = removeQueueAt(this.state.freeQueue, this.state.freeIndex, index);
    if (!result) return;
    this.noteFreeTrackOutcome(); // before the mutation — the index still points at the leaving track
    this.shuffleHistory = shiftIndicesOnRemove(this.shuffleHistory, index);
    const nextPlayed = new Set<number>();
    for (const i of this.shufflePlayed) {
      if (i === index) continue;
      nextPlayed.add(i > index ? i - 1 : i);
    }
    this.shufflePlayed = nextPlayed;
    this.invalidateNextPlan();
    this.state.freeQueue = result.queue as CatalogTrack[];
    this.state.freeIndex = result.index;
    if (result.wasCurrent) {
      if (result.emptied) {
        this.source = 'none';
        this.buffering = false;
        this.engine.stop();
        this.updatePlayerBarEmpty();
      } else {
        void this.playFreeAt(Math.max(0, this.state.freeIndex), true, false);
      }
    }
    this.persist();
    this.updateQueueView();
    this.updateRowStates();
  }

  private clearQueue(): void {
    this.noteFreeTrackOutcome(); // before the queue vanishes from under the index
    this.resetShuffleTracking();
    this.state.freeQueue = [];
    this.state.freeIndex = -1;
    this.persist();
    if (this.source === 'free') {
      this.source = 'none';
      this.buffering = false;
      this.lastRecordedPlayUri = null;
      this.engine.stop();
      this.updatePlayerBarEmpty();
    }
    this.updateQueueView();
    this.updateRowStates();
  }

  // ========================================================================
  // Views (the sidebar)
  // ========================================================================

  private switchView(view: ViewId): void {
    this.state.view = view;
    this.persist();
    for (const id of VIEW_IDS) {
      const active = id === view;
      this.views[id].hidden = !active;
    }
    for (const item of this.navItems) {
      const active = (item.dataset.view as ViewId) === view;
      item.classList.toggle('is-active', active);
      item.setAttribute('aria-selected', String(active));
      item.tabIndex = active ? 0 : -1;
    }
    if (view === 'queue') this.updateQueueView();
    if (view === 'search' && this.root.classList.contains('in')) {
      this.searchInput.focus();
    }
  }

  // ========================================================================
  // Mini player
  // ========================================================================

  /** Hides the mini player until the next track starts. */
  private miniDismissed = false;

  private updateMini(): void {
    const hasContent = this.source === 'free' && this.currentFreeTrack() !== null;
    const modalOpen = this.root.classList.contains('in');
    this.mini.hidden = !hasContent || modalOpen || this.miniDismissed;
    if (!hasContent) return;

    let title = '';
    let sub = '';
    let artUrl: string | null = null;

    const track = this.currentFreeTrack();
    if (track) {
      title = track.name;
      sub = trackArtistNames(track);
      artUrl = pickImage(track.album?.images, 1) ?? pickImage(track.album?.images, 0);
    }

    this.miniTitle.textContent = title;
    this.miniSub.textContent = sub;
    this.setCoverImage(
      this.miniImg,
      this.miniPlaceholder,
      artUrl,
      track ? `${track.album?.name ?? 'Album'} art` : '',
      (track && ambientIconFor(track)) ?? ICONS.note,
    );
    const posMs = this.currentPositionMs();
    const totalMs = this.currentDurationMs();
    const ratio = totalMs > 0 ? Math.min(1, posMs / totalMs) : 0;
    this.miniProgressBar.style.width = `${(ratio * 100).toFixed(1)}%`;
    this.updatePlayIcon();
    this.mini.classList.toggle('is-playing', this.isPlaying());
    this.mini.classList.toggle('is-buffering', this.buffering);
  }

  private stopAndHideMini(): void {
    this.noteFreeTrackOutcome(); // the listen is being stopped deliberately
    if (this.source === 'free') {
      this.engine.stop();
    }
    this.state.freeQueue = [];
    this.state.freeIndex = -1;
    this.persist();
    this.source = 'none';
    this.lastRecordedPlayUri = null;
    this.miniDismissed = true;
    this.updatePlayerBarEmpty();
    this.updateRowStates();
    this.updateQueueView();
    this.syncNavbarIcon();
  }

  /**
   * OS/hardware Stop: ends playback and resets the bar, but keeps the
   * queue — the mini player's × (stopAndHideMini) is the destructive
   * variant; a car headunit's Stop button must not wipe what the user
   * built with +.
   */
  private stopPlayback(): void {
    this.noteFreeTrackOutcome(); // hardware Stop ends the listen deliberately
    if (this.source === 'free') {
      this.engine.stop();
    }
    this.source = 'none';
    this.lastRecordedPlayUri = null;
    this.updatePlayerBarEmpty();
    this.updateRowStates();
    this.updateQueueView();
    this.syncNavbarIcon();
    this.updateMini();
  }

  // ---- MediaSession ---------------------------------------------------------

  private setupMediaSession(): void {
    if (!('mediaSession' in navigator)) return;
    const actions: [MediaSessionAction, () => void][] = [
      ['play', () => this.togglePlay()],
      ['pause', () => this.togglePlay()],
      ['nexttrack', () => this.next()],
      ['previoustrack', () => this.prev()],
      // OS scrubbers and hardware keys: seekto (the OS slider),
      // seekbackward/seekforward (the earbud buttons), stop (car
      // headunits). Without handlers they did nothing.
      ['seekto', () => undefined],
      ['seekbackward', () => this.engine.nudgeSeconds(-10)],
      ['seekforward', () => this.engine.nudgeSeconds(10)],
      ['stop', () => this.stopPlayback()],
    ];
    for (const [action, handler] of actions) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        /* action unsupported in this browser */
      }
    }
    // seekto carries its fastSeek/seekTime payload — the bare handler
    // above only registers support; the real seek runs here.
    try {
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (typeof details.seekTime === 'number' && details.seekTime >= 0) {
          this.engine.seekToMs(details.seekTime * 1000);
        }
      });
    } catch {
      /* seekto unsupported */
    }
  }

  private updateMediaSessionTrack(track: CatalogTrack): void {
    if (!('mediaSession' in navigator)) return;
    try {
      const art = pickImage(track.album?.images, 0);
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.name,
        artist: trackArtistNames(track),
        album: track.album?.name ?? 'Padify',
        artwork: art ? [{ src: art, sizes: '640x640', type: 'image/jpeg' }] : [],
      });
    } catch {
      /* metadata/artwork unsupported — non-fatal */
    }
  }

  // ---- Navbar icon sync -------------------------------------------------------

  private syncNavbarIcon(): void {
    const iconEl = document.querySelector('.ambient-noise-icon');
    if (!iconEl) return;
    const should = this.isPlaying();
    const has = iconEl.classList.contains('is-playing');
    if (has !== should) {
      iconEl.classList.toggle('is-playing', should);
    }
  }

  // ---- Range fill helper --------------------------------------------------------

  private setRangeFill(input: HTMLInputElement): void {
    const min = Number(input.min) || 0;
    const max = Number(input.max) || 100;
    const value = Number(input.value);
    const pct = Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));
    input.style.setProperty('--mp-fill', `${pct.toFixed(1)}%`);
  }

  // ========================================================================
  // Events
  // ========================================================================

  private bindEvents(): void {
    // Sidebar navigation.
    for (const item of this.navItems) {
      item.addEventListener('click', () => this.switchView(item.dataset.view as ViewId));
    }

    // Transport.
    this.playBtn.addEventListener('click', () => this.togglePlay());
    byId('mpNext').addEventListener('click', () => this.next());
    byId('mpPrev').addEventListener('click', () => this.prev());
    this.shuffleBtn.addEventListener('click', () => this.toggleShuffle());
    this.repeatBtn.addEventListener('click', () => this.cycleRepeat());

    // Volume.
    this.volumeInput.addEventListener('input', () => {
      this.setVolume(Number(this.volumeInput.value) / 100, true);
    });
    byId('mpVolumeIcon').addEventListener('click', () => this.toggleMute());

    // Sleep timer — the moon button and its popover.
    this.sleepBtn.addEventListener('click', () => {
      if (this.sleepMenuOpen()) this.closeSleepMenu();
      else this.openSleepMenu();
    });
    this.sleepMenu.addEventListener('click', (event) => {
      const item = (event.target as HTMLElement).closest<HTMLElement>('.mp-row-menu-item');
      if (!item) return;
      // The menu owns its dismissal (same reasoning as the row menu's
      // stopPropagation) — the document-level close below never gets to
      // race the pick that closes it here.
      event.stopPropagation();
      const minutes = Number(item.dataset.minutes);
      if (Number.isFinite(minutes) && minutes > 0) this.armSleep(minutes);
      else if (item.dataset.action === 'end') this.armSleepEndOfTrack();
      else if (item.dataset.action === 'off') this.disarmSleepTimer(true);
      this.closeSleepMenu();
      this.sleepBtn.focus();
    });

    // Seek.
    this.seek.addEventListener('pointerdown', () => {
      this.seekDragging = true;
    });
    const finishDrag = (): void => {
      if (this.seekDragging) this.commitSeek();
    };
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
    this.seek.addEventListener('input', () => this.previewSeek());
    this.seek.addEventListener('change', () => this.commitSeek());

    // ---- local library views ----
    this.playlistRename.addEventListener('click', () => {
      void this.renameSelectedPlaylist();
    });
    this.playlistClear.addEventListener('click', () => this.clearSelectedPlaylist());
    this.playlistDelete.addEventListener('click', () => this.deleteSelectedPlaylist());
    this.playlistUnpin.addEventListener('click', () => this.unpinSelectedPlaylist());
    this.playlistNew.addEventListener('click', () => {
      void this.createNewPlaylist();
    });
    this.playlistBack.addEventListener('click', () => {
      this.playlistSelection = null;
      this.renderLibrary();
    });
    // Hub tiles open their playlist's detail.
    this.playlistGrid.addEventListener('click', (event) => {
      const tile = (event.target as HTMLElement).closest<HTMLButtonElement>('.mp-playlist-tile');
      if (!tile) return;
      this.playlistSelection = tile.dataset.openPlaylist ?? null;
      this.renderLibrary();
    });

    // ---- queue view ----
    this.queueClear.addEventListener('click', () => this.clearQueue());
    this.queueSave.addEventListener('click', () => {
      void this.saveQueueAsPlaylist();
    });

    // ---- favorites & playlist play all ----
    this.favPlayAll.addEventListener('click', () => {
      if (this.library.favorites.length > 0) {
        void this.playTrackList(this.library.favorites, 0);
      }
    });
    this.playlistPlayAll.addEventListener('click', () => {
      const playlist = this.playlistSelection
        ? this.library.getPlaylist(this.playlistSelection)
        : null;
      if (playlist && playlist.tracks.length > 0) {
        void this.playTrackList(playlist.tracks, 0);
      }
    });

    // ---- home ----
    this.homePlayAll.addEventListener('click', () => {
      const selected = this.popularPlaylists.find((p) => p.id === this.selectedPopularId);
      if (selected && selected.tracks.length > 0) {
        void this.playTrackList(selected.tracks, 0);
      }
    });
    this.homeShuffle.addEventListener('click', () => {
      const selected = this.popularPlaylists.find((p) => p.id === this.selectedPopularId);
      if (!selected || selected.tracks.length === 0) return;
      if (!this.state.shuffle) {
        this.state.shuffle = true;
        this.persist();
        this.shuffleBtn.classList.add('is-on');
        this.shuffleBtn.setAttribute('aria-pressed', 'true');
        this.shuffleBtn.setAttribute('aria-label', 'Shuffle on');
      }
      const pick = Math.floor(Math.random() * selected.tracks.length);
      void this.playTrackList(selected.tracks, pick);
    });
    this.homePin.addEventListener('click', () => {
      if (this.selectedPopularId) {
        this.togglePinPopular(this.selectedPopularId);
      }
    });
    this.homeQueueAll.addEventListener('click', () => {
      const selected = this.popularPlaylists.find((p) => p.id === this.selectedPopularId);
      if (!selected || selected.tracks.length === 0) return;
      for (const track of selected.tracks) {
        const result = enqueueTrack(
          this.state.freeQueue,
          this.state.freeIndex,
          track,
          this.source === 'free',
        );
        this.state.freeQueue = result.queue as CatalogTrack[];
        this.state.freeIndex = result.index;
      }
      this.invalidateNextPlan();
      this.persist();
      this.updateQueueView();
      if (this.source !== 'free' && this.state.freeQueue.length > 0) {
        void this.playFreeAt(0, true, false);
      }
      showToast(`Queued ${selected.tracks.length} songs from ${selected.name}.`);
    });
    this.homeRecentPlayAll.addEventListener('click', () => {
      if (this.library.recent.length > 0) {
        void this.playTrackList(this.library.recent, 0);
      }
    });
    this.homeRecentToggle.addEventListener('click', () => {
      this.recentExpanded = !this.recentExpanded;
      this.renderHomeRecent();
    });
    this.homeRecentClear.addEventListener('click', () => {
      this.library.clearRecent();
      this.recentExpanded = false;
      this.lastRecordedPlayUri = null;
      this.renderHomeRecent();
      showToast('Recently played cleared.');
    });
    this.homeAmbienceMore.addEventListener('click', () => this.switchView('ambience'));
    this.homeTryAmbience.addEventListener('click', () => this.switchView('ambience'));
    this.homeTryFavorites.addEventListener('click', () => this.switchView('favorites'));
    this.homeAmbienceGrid.addEventListener('click', (event) => {
      const tile = (event.target as HTMLElement).closest<HTMLButtonElement>('.mp-ambience-tile');
      if (!tile) return;
      const trackId = tile.dataset.trackId ?? '';
      const tracks = ambientTracks();
      const idx = tracks.findIndex((t) => t.id === trackId);
      if (idx < 0) return;
      if (this.currentTrackUri() === tracks[idx]!.uri && this.source === 'free') {
        this.togglePlay();
      } else {
        void this.playTrackList(tracks, idx);
      }
    });

    this.homeCards.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const pin = target.closest<HTMLButtonElement>('[data-pin-playlist]');
      if (pin) {
        this.togglePinPopular(pin.dataset.pinPlaylist ?? '');
        return;
      }
      const card = target.closest<HTMLButtonElement>('.mp-popular-card');
      if (!card || card.classList.contains('is-selected')) return;
      const playlist = this.popularPlaylists.find((p) => p.id === card.dataset.playlistId);
      if (playlist) this.selectPlaylist(playlist);
    });

    // ---- search ----
    this.searchInput.addEventListener('input', () => {
      byId('mpSearchClear').hidden = this.searchInput.value === '';
      if (this.searchTimer !== null) clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => {
        this.searchTimer = null;
        void this.runSearch(this.searchInput.value);
      }, SEARCH_DEBOUNCE_MS);
    });
    byId('mpSearchClear').addEventListener('click', () => {
      this.searchInput.value = '';
      byId('mpSearchClear').hidden = true;
      this.clearSearchNotice();
      this.showSearchIdle();
      this.searchInput.focus();
    });
    // Example chips: one click fills the box and runs the search it names —
    // the same runSearch path typing takes, no debounce needed.
    this.searchSuggest
      .querySelectorAll<HTMLButtonElement>('.mp-search-suggest-item')
      .forEach((chip) =>
        chip.addEventListener('click', () => {
          this.searchInput.value = chip.dataset.search ?? '';
          byId('mpSearchClear').hidden = this.searchInput.value === '';
          void this.runSearch(this.searchInput.value);
          this.searchInput.focus();
        }),
      );
    // The empty-results skip action: same query, straight title matching.
    this.resultsSkip.addEventListener('click', () => {
      void this.runDirectSearch(this.searchInput.value);
    });

    // ---- track rows (delegated across every list) ----
    this.root.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;

      // Row action menu items.
      if (this.rowMenu.hidden === false && this.rowMenu.contains(target)) {
        // The picker swap re-renders the menu synchronously — which
        // DETACHES the clicked node — so the document-level close-on-
        // outside-click handler below would then read the detached target
        // as an outside click and close the fresh picker. The menu owns
        // its dismissal (its items, Escape, real outside clicks); this
        // click never reaches that handler.
        event.stopPropagation();
        const item = target.closest('.mp-row-menu-item') as HTMLElement | null;
        if (item) {
          const row = this.rowMenu.closest('.sp-row') as HTMLElement | null;
          const action = item.dataset.action ?? '';
          this.handleRowMenuAction(action, item, row);
        }
        return;
      }

      const row = target.closest('.sp-row') as HTMLElement | null;

      if (row) {
        if (target.closest('[data-remove]')) {
          this.removeFromQueue(Number(row.dataset.queueIndex));
          return;
        }
        if (target.closest('[data-menu]')) {
          const button = target.closest('[data-menu]') as HTMLElement;
          this.openRowMenu(row, button);
          return;
        }
        if (target.closest('[data-queue-add]')) {
          const track = this.trackFromRow(row);
          if (track) this.enqueueFree(track);
          return;
        }
        if (target.closest('[data-like]')) {
          void this.toggleRowLike(row);
          return;
        }
      }

      const rowMain = target.closest('.sp-row-main') as HTMLButtonElement | null;
      if (rowMain) {
        const trackId = row?.dataset.trackId ?? '';
        const queueId = row?.dataset.queueId;
        const queueIndex = Number(row?.dataset.queueIndex);
        if (row && !Number.isNaN(queueIndex) && row.dataset.queueIndex !== undefined) {
          // Queue view rows jump to that queue position.
          void this.playFreeAt(queueIndex, true);
          return;
        }
        const queue = queueId ? this.queues.get(queueId) : undefined;
        if (queue && trackId) {
          const index = queue.findIndex((track) => track.id === trackId);
          void this.playTrackList(queue, Math.max(0, index));
        }
        return;
      }
    });

    // Close the row menu on outside clicks / Escape.
    //
    // Both the row ⋯ menu and the sleep popover ride the app's one
    // dismissal registry (layers.ts) for the outside-click sweep — see
    // the registration at the bottom of the constructor. Escape stays
    // HERE: the menus live inside the player modal, and their Escape
    // must be consumed at this level so one key dismisses the popover,
    // not the room behind it (the registry regions are declared with
    // handlesOwnEscape for exactly that reason).
    this.root.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        // Consume the key while a row menu is open: the document-level
        // Escape handlers (closeAllModals) must not also fire, or
        // dismissing the little ⋯ menu closes the whole player.
        if (this.rowMenuOpen()) {
          this.closeRowMenu();
          event.stopPropagation();
          return;
        }
        // The sleep menu earns the same consumption — one Escape should
        // dismiss the popover, not the player behind it.
        if (this.sleepMenuOpen()) {
          this.closeSleepMenu();
          event.stopPropagation();
        }
      }
    });

    // The app's one dismissal registry owns the outside-click story for
    // both in-modal popovers: opening any other registered menu sweeps
    // these closed, a press outside closes them, and window blur closes
    // them. Escape stays the modal-level guard's business (see the
    // keydown wiring above for why the registry must not race it).
    // The row region tracks the CURRENT opener so a press on that row's
    // own ⋯ button is "inside" — openRowMenu closes and re-opens by
    // itself, and the sweep must not interpose a close-flicker first.
    // The live "inside" set is the registry's dynamicLayerRegion (its
    // getter is re-read on every sweep).
    registerLayer(
      dynamicLayerRegion(
        {
          isOpen: () => this.rowMenuOpen(),
          setOpen: (open) => {
            if (!open) this.closeRowMenu();
          },
          handlesOwnEscape: true,
        },
        () => (this.rowMenuOpener ? [this.rowMenu, this.rowMenuOpener] : [this.rowMenu]),
      ),
    );
    registerLayer({
      elements: [this.sleepMenu, this.sleepBtn], // the moon toggles its own menu; it is "inside"
      isOpen: () => this.sleepMenuOpen(),
      setOpen: (open) => {
        if (!open) this.closeSleepMenu();
      },
      handlesOwnEscape: true,
    });

    // ---- Mini player ----
    byId('mpMiniOpen').addEventListener('click', () => {
      openModal($('#musicPlayerModal').get(0));
    });
    this.miniPlay.addEventListener('click', () => this.togglePlay());
    byId('mpMiniNext').addEventListener('click', () => this.next());
    byId('mpMiniClose').addEventListener('click', () => this.stopAndHideMini());

    // ---- Modal visibility: mini player + progress refresh ----
    $(this.root)
      .on('shown.bs.modal', () => {
        this.updateProgress();
        this.updateMini();
        this.syncNavbarIcon();
        this.updateQueueView();
        if (this.state.view === 'search') this.searchInput.focus();
      })
      .on('hidden.bs.modal', () => {
        this.updateMini();
      });

    // Arrow-key seeking inside the modal (not on form controls).
    $(this.root).on('keydown', (event) => {
      const key = event.key;
      if (key !== 'ArrowLeft' && key !== 'ArrowRight') return;
      const target = event.target as HTMLElement;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLSelectElement ||
        target instanceof HTMLTextAreaElement
      ) {
        return;
      }
      if (this.source !== 'free' || !this.engine.hasSource) return;
      event.preventDefault();
      const delta = key === 'ArrowLeft' ? -5 : 5;
      this.engine.nudgeSeconds(delta);
    });

    // Replace broken cover art thumbnails in rows, cards, tiles, and spotlight cleanly.
    this.root.addEventListener(
      'error',
      (event) => {
        const img = event.target;
        if (!(img instanceof HTMLImageElement)) return;
        if (img === this.pbImg || img === this.miniImg) return;
        const container = img.closest(
          '.sp-row-art, .mp-popular-card-art, .mp-playlist-tile-art, .mp-spotlight-art',
        );
        if (!container) return;
        img.remove();
        if (container.classList.contains('mp-spotlight-art')) {
          container.innerHTML = `<span class="mp-spotlight-placeholder">${ICONS.disc}</span>`;
          this.homeSpotlightBackdrop.style.backgroundImage = '';
          return;
        }
        if (container.classList.contains('mp-popular-card-art')) {
          if (!container.querySelector('svg')) {
            container.insertAdjacentHTML('afterbegin', ICONS.note);
          }
          return;
        }
        container.innerHTML = ICONS.note;
      },
      true,
    );
  }

  // ---- Debug / E2E hooks ------------------------------------------------------

  debugSnapshot(): Record<string, unknown> {
    return {
      source: this.source,
      freeIndex: this.state.freeIndex,
      freeQueueLength: this.state.freeQueue.length,
      shuffle: this.state.shuffle,
      repeat: this.state.repeat,
      caps: this.caps,
    };
  }
}

// ---------------------------------------------------------------------------
// Module singletons + public API
// ---------------------------------------------------------------------------

let player: MusicPlayerApp | null = null;

/**
 * Constructs the player once the storage layer has hydrated (its
 * constructor restores the persisted player state and bootstraps the
 * account state). Called from app.ts after `await storageReady()`; the
 * modal markup is already in the DOM from the module-evaluation injection
 * above.
 */
export function initMusicPlayer(): void {
  if (player) {
    return;
  }
  player = new MusicPlayerApp();

  // Debug/E2E probes (harmless in production, typed via a local interface).
  const debugWindow = window as unknown as MusicDebugWindow;
  debugWindow.__musicPlayer = musicPlayerAPI;
}

export const musicPlayerAPI: {
  open(): void;
  close(): void;
  togglePlay(): void;
  next(): void;
  prev(): void;
} = {
  open: () => {
    openModal($('#musicPlayerModal').get(0));
  },
  close: () => {
    closeModal($('#musicPlayerModal').get(0));
  },
  togglePlay: () => player?.togglePlay(),
  next: () => player?.next(),
  prev: () => player?.prev(),
};

interface MusicDebugWindow {
  __musicPlayer?: typeof musicPlayerAPI;
  __musicProbe?: () => Record<string, unknown>;
}
const probeWindow = window as unknown as MusicDebugWindow;
probeWindow.__musicProbe = () => player?.debugSnapshot() ?? {};
