/**
 * The Home view's controller — the charts storefront: spotlight, chart
 * cards, the selected playlist's tracklist, the pin/unpin flow, the
 * partial-payload heal, and the empty/unavailable faces.
 *
 * Extracted from MusicPlayerApp (index.ts) so the player controller
 * keeps the PLAYBACK orchestration and the app shell (nav, views,
 * player bar) while Home's own rendering and healing live here. The
 * host interface below is deliberately narrow — every capability the
 * view needs from the app is one named method, so the view can never
 * reach back into the queue math:
 *
 *   renderTrackRows — the shared row renderer every list speaks
 *   playTrackList / playShuffled / queueTracks — playback intents
 *   isPinned / pinPopular / unpinPopular — the library's pin story
 *   onLibraryChanged — re-render the library views after a pin move
 *   capabilities — the deployment's off-contract owns the hero line
 *
 * The Recently-played section stays in the app (it renders through the
 * library's one render chain — renderLibrary calls every view); the
 * ambience tiles stay in the app too (they speak the queue engine
 * directly). What lives here is the CHARTS story and its DOM.
 */

import { showMusicToast } from './music-toast';
import {
  fetchPopularMusic,
  FreeMusicError,
  POPULAR_EXPECTED_CHARTS,
  type PopularPlaylist,
} from './music/client';
import { MAX_PLAYLISTS, type PlaylistPinResult } from './music/library';
import type { CatalogTrack } from './types';
import { ICONS } from './markup';
import { playlistCard } from './rows';
import { escapeHtml, formatTotalDuration, pickImage } from './helpers';

/** One silent partial-payload heal attempt per ~65s — crosses both the
 *  client's 30s cache window and the server's 60s partial hold. */
const HOME_HEAL_MIN_INTERVAL_MS = 65_000;

/** What the Home view may ask the player app to do — the whole seam. */
export interface HomeViewHost {
  /** The shared row renderer (rows.ts) — the app owns the queue map it
   *  writes into, so this stays a call, not a copy. */
  renderTrackRows(
    list: HTMLElement,
    tracks: CatalogTrack[],
    queueId: string,
    numbered: boolean,
  ): void;
  /** Play a list from an index (a card's Play all). */
  playTrackList(tracks: CatalogTrack[], startIndex: number): void;
  /** Shuffle-on + a random entry (the Shuffle button's whole deal). */
  playShuffled(tracks: CatalogTrack[]): void;
  /** Queue every track of a playlist and announce it (Queue all). */
  queueTracks(tracks: CatalogTrack[], playlistName: string): void;
  /** The library's pin readings and moves. */
  isPinned(playlistId: string): boolean;
  pinPopular(playlist: PopularPlaylist): PlaylistPinResult;
  unpinPopular(playlistId: string): void;
  /** The library views re-render after a pin move. */
  onLibraryChanged(): void;
  /** The deployment's capabilities — while the contract says off, a
   *  charts failure must not paint over the contract's own line. */
  capabilities(): { checked: boolean; search: boolean };
}

export class HomeViewController {
  private popularPlaylists: PopularPlaylist[] = [];
  private loaded = false;
  private loadingPromise: Promise<void> | null = null;
  /** One silent partial-payload heal at a time (see healPartial). */
  private healRunning = false;
  private healAttemptedAt = 0;
  /** The card the user last picked (pin re-renders must not reset it). */
  private selectedPopularId: string | null = null;

  private readonly spotlight: HTMLElement;
  private readonly spotlightBackdrop: HTMLElement;
  private readonly spotlightArt: HTMLElement;
  private readonly duration: HTMLElement;
  private readonly durationSep: HTMLElement;
  private readonly topArtists: HTMLElement;
  private readonly playAll: HTMLButtonElement;
  private readonly shuffle: HTMLButtonElement;
  private readonly pin: HTMLButtonElement;
  private readonly pinLabel: HTMLElement;
  private readonly chartsSection: HTMLElement;
  private readonly chartsCount: HTMLElement;
  private readonly tracksSection: HTMLElement;
  private readonly listHeading: HTMLElement;
  private readonly listMeta: HTMLElement;
  private readonly queueAll: HTMLButtonElement;
  private readonly loading: HTMLElement;
  private readonly cards: HTMLElement;
  private readonly list: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly emptyText: HTMLElement;
  private readonly title: HTMLElement;
  private readonly count: HTMLElement;

  constructor(private readonly host: HomeViewHost) {
    const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
    this.spotlight = byId('mpHomeSpotlight');
    this.spotlightBackdrop = byId('mpSpotlightBackdrop');
    this.spotlightArt = byId('mpSpotlightArt');
    this.duration = byId('mpHomeDuration');
    this.durationSep = byId('mpHomeDurationSep');
    this.topArtists = byId('mpHomeTopArtists');
    this.playAll = byId('mpHomePlayAll');
    this.shuffle = byId('mpHomeShuffle');
    this.pin = byId('mpHomePin');
    this.pinLabel = byId('mpHomePinLabel');
    this.chartsSection = byId('mpHomeChartsSection');
    this.chartsCount = byId('mpHomeChartsCount');
    this.tracksSection = byId('mpHomeTracksSection');
    this.listHeading = byId('mpHomeListHeading');
    this.listMeta = byId('mpHomeListMeta');
    this.queueAll = byId('mpHomeQueueAll');
    this.loading = byId('mpHomeLoading');
    this.cards = byId('mpPopularCards');
    this.list = byId('mpHomeList');
    this.empty = byId('mpHomeEmpty');
    this.emptyText = byId('mpHomeEmptyText');
    this.title = byId('mpHomeTitle');
    this.count = byId('mpHomeCount');

    this.playAll.addEventListener('click', () => {
      const selected = this.selectedPlaylist();
      if (selected && selected.tracks.length > 0) {
        this.host.playTrackList(selected.tracks, 0);
      }
    });
    this.shuffle.addEventListener('click', () => {
      const selected = this.selectedPlaylist();
      if (!selected || selected.tracks.length === 0) return;
      this.host.playShuffled(selected.tracks);
    });
    this.pin.addEventListener('click', () => {
      if (this.selectedPopularId) {
        this.togglePin(this.selectedPopularId);
      }
    });
    this.queueAll.addEventListener('click', () => {
      const selected = this.selectedPlaylist();
      if (!selected || selected.tracks.length === 0) return;
      this.host.queueTracks(selected.tracks, selected.name);
    });
    this.cards.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const pinButton = target.closest<HTMLButtonElement>('[data-pin-playlist]');
      if (pinButton) {
        this.togglePin(pinButton.dataset.pinPlaylist ?? '');
        return;
      }
      const card = target.closest<HTMLButtonElement>('.mp-popular-card');
      if (!card || card.classList.contains('is-selected')) return;
      const playlist = this.popularPlaylists.find((p) => p.id === card.dataset.playlistId);
      if (playlist) this.selectPlaylist(playlist);
    });
  }

  /** The selected card's playlist, or null. */
  private selectedPlaylist(): PopularPlaylist | null {
    return this.popularPlaylists.find((p) => p.id === this.selectedPopularId) ?? null;
  }

  /** Whether a full charts payload has landed (the caps contract's
   *  re-check gate). */
  isLoaded(): boolean {
    return this.loaded;
  }

  /** Every chart's tracks, flattened — the app's autoplay pool input. */
  popularTracks(): CatalogTrack[] {
    return this.popularPlaylists.flatMap((playlist) => playlist.tracks);
  }

  /** Loads (once) or heals (when partial) — the modal's open path. */
  load(): Promise<void> {
    if (this.loaded) {
      // A PARTIAL payload is rendered but not settled: the rest of the
      // charts may have recovered upstream since. Re-open the modal = a
      // fresh chance to finish the picture (silently — nothing visible
      // flickers while the cards stay on screen).
      this.healPartial();
      return Promise.resolve();
    }
    if (this.loadingPromise) return this.loadingPromise;

    this.empty.hidden = true;
    this.spotlight.hidden = true;
    this.chartsSection.hidden = true;
    this.tracksSection.hidden = true;
    this.loading.hidden = false;

    this.loadingPromise = (async () => {
      try {
        this.popularPlaylists = await fetchPopularMusic();
      } catch (err) {
        this.loading.hidden = true;
        // The capabilities contract owns the hero while the service is
        // off: checkCapabilities() paints (or is about to paint) the one
        // honest line built on the server's own `reason`. The charts 503
        // ("disabled on this server") is a CONSEQUENCE of that same off
        // state — painting it over the contract's line raced whichever
        // bootstrap answered last, so Home contradicted the Search
        // notice beside it (the CI red on 2cad4ab). While caps say off,
        // a charts failure changes nothing; when caps say on, the
        // server's diagnosis (or the generic line) leads as before.
        const caps = this.host.capabilities();
        if (!(caps.checked && !caps.search)) {
          this.renderUnavailable(
            err instanceof FreeMusicError
              ? err.message
              : 'Popular music is not available right now — favorites and ambience still work.',
          );
        }
        return;
      } finally {
        this.loadingPromise = null;
      }
      this.loading.hidden = true;
      this.loaded = true;
      this.healAttemptedAt = Date.now();
      this.render();
    })();
    return this.loadingPromise;
  }

  /** The charts the view rendered are fewer than the payload's
   *  steady-state shape (a storefront's feed failed upstream and dropped
   *  out — the "2 charts instead of 4" session freeze). The client cache
   *  expires partial payloads after 30s and the server holds a partial
   *  response for 60s, so one attempt per ~65s crosses both windows and
   *  the next open can land the missing charts. Silent by design: a worse
   *  answer never repaints (the count only grows), and a failed one is
   *  dropped — the cards on screen keep standing. */
  private healPartial(): void {
    if (this.healRunning) return;
    if (this.popularPlaylists.length === 0) return; // unavailable ≠ partial
    if (this.popularPlaylists.length >= POPULAR_EXPECTED_CHARTS) return;
    const now = Date.now();
    if (now - this.healAttemptedAt < HOME_HEAL_MIN_INTERVAL_MS) return;
    this.healAttemptedAt = now;
    this.healRunning = true;
    void (async () => {
      try {
        const playlists = await fetchPopularMusic();
        if (playlists.length > this.popularPlaylists.length) {
          this.popularPlaylists = playlists;
          this.render();
        }
      } catch {
        // The heal is opportunistic — a failed probe changes nothing.
      } finally {
        this.healRunning = false;
      }
    })();
  }

  render(): void {
    if (this.popularPlaylists.length === 0) {
      this.renderUnavailable('Nothing popular to show right now — Search still works.');
      return;
    }
    this.empty.hidden = true;
    this.loading.hidden = true;
    this.spotlight.hidden = false;
    this.chartsSection.hidden = false;
    this.tracksSection.hidden = false;
    const chartsCount = this.popularPlaylists.length;
    this.chartsCount.textContent = chartsCount === 1 ? '1 chart' : `${chartsCount} charts`;

    this.cards.innerHTML = this.popularPlaylists
      .map((playlist) => playlistCard(playlist, this.host.isPinned(playlist.id)))
      .join('');
    const selected =
      this.popularPlaylists.find((playlist) => playlist.id === this.selectedPopularId) ??
      this.popularPlaylists[0]!;
    this.selectPlaylist(selected);
  }

  /** The broken-art fallback: the placeholder disc and a clean backdrop
   *  (the app's capture-phase error handler calls this for the
   *  spotlight's containers). */
  resetSpotlightArt(): void {
    this.spotlightArt.innerHTML = `<span class="mp-spotlight-placeholder">${ICONS.disc}</span>`;
    this.spotlightBackdrop.style.backgroundImage = '';
  }

  private selectPlaylist(playlist: PopularPlaylist): void {
    this.selectedPopularId = playlist.id;
    this.title.textContent = playlist.name;
    const count = playlist.tracks.length;
    const countText = count === 1 ? '1 song' : `${count} songs`;
    this.count.textContent = countText;

    const totalDur = formatTotalDuration(playlist.tracks);
    this.duration.textContent = totalDur;
    this.durationSep.hidden = !totalDur;

    // Top artists summary inside spotlight
    const uniqueArtists: string[] = [];
    for (const track of playlist.tracks) {
      const firstArtist = track.artists[0]?.name;
      if (firstArtist && !uniqueArtists.includes(firstArtist)) {
        uniqueArtists.push(firstArtist);
      }
      if (uniqueArtists.length >= 3) break;
    }
    this.topArtists.textContent =
      uniqueArtists.length > 0 ? `Featuring ${uniqueArtists.join(', ')}` : '';

    // Spotlight artwork + subtle blurred backdrop
    const cover =
      (playlist.image && playlist.image.trim()) ||
      pickImage(playlist.tracks[0]?.album?.images, 0) ||
      pickImage(playlist.tracks[1]?.album?.images, 0);
    if (cover) {
      this.spotlightArt.innerHTML = `<img src="${escapeHtml(cover)}" alt="">`;
      this.spotlightBackdrop.style.backgroundImage = `url("${cover.replace(/["\\]/g, '\\$&')}")`;
    } else {
      this.spotlightArt.innerHTML = `<span class="mp-spotlight-placeholder">${ICONS.disc}</span>`;
      this.spotlightBackdrop.style.backgroundImage = '';
    }

    // Spotlight Pin state
    const pinned = this.host.isPinned(playlist.id);
    this.pin.setAttribute('aria-pressed', String(pinned));
    this.pin.classList.toggle('is-pinned', pinned);
    this.pinLabel.textContent = pinned ? 'Pinned' : 'Pin';

    // Tracklist subhead + numbered rows
    this.listHeading.textContent = playlist.name;
    this.listMeta.textContent = totalDur ? `${countText} · ${totalDur}` : countText;
    this.host.renderTrackRows(this.list, playlist.tracks, `popular:${playlist.id}`, true);

    for (const card of this.cards.querySelectorAll<HTMLButtonElement>('.mp-popular-card')) {
      const active = card.dataset.playlistId === playlist.id;
      card.classList.toggle('is-selected', active);
      card.setAttribute('aria-pressed', String(active));
    }
  }

  /** Pin / unpin a Home chart playlist into the local library. */
  togglePin(playlistId: string): void {
    if (this.host.isPinned(playlistId)) {
      this.host.unpinPopular(playlistId);
      this.render();
      showMusicToast('Unpinned from Playlists.');
      return;
    }

    const playlist = this.popularPlaylists.find((item) => item.id === playlistId);
    if (!playlist) return;
    const result = this.host.pinPopular(playlist);
    if (result === 'exists') return;
    if (result === 'full') {
      showMusicToast(`Playlist limit reached (${MAX_PLAYLISTS}) — unpin one first.`);
      return;
    }
    this.host.onLibraryChanged();
    this.render();
    showMusicToast('Pinned to Playlists.');
  }

  renderUnavailable(message?: string): void {
    this.popularPlaylists = [];
    this.loading.hidden = true;
    this.spotlight.hidden = true;
    this.chartsSection.hidden = true;
    this.tracksSection.hidden = true;
    this.cards.innerHTML = '';
    this.list.innerHTML = '';
    this.title.textContent = 'Home';
    this.count.textContent = '';
    this.emptyText.textContent =
      message ??
      'Popular music is not configured on this server — favorites and ambience still work.';
    this.empty.hidden = false;
  }
}
