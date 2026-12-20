/**
 * The Search view's controller — the search box, its debounce and
 * sequence guard, the idle/notice/results faces, the example chips and
 * the skip-the-catalog action.
 *
 * Extracted from MusicPlayerApp (index.ts) as the second per-view
 * controller (after Home): the view owns its DOM and its request race
 * discipline (a newer keystroke always wins; a stale response always
 * drops), while every playback/capability intent stays behind the
 * narrow host seam — renderTrackRows, capabilities, and
 * ensureCapabilities. The capabilities CONTRACT story (who owns the
 * hero while the service is off) stays in the app's
 * checkCapabilities; this view answers with the notice faces it
 * asked for.
 */

import { directSearchTracks, freeSearchTracks, FreeMusicError } from './music/client';
import { dedupeSearchTracks } from './helpers';
import type { CatalogTrack } from './types';

const SEARCH_DEBOUNCE_MS = 350;
const FREE_SEARCH_LIMIT = 24;

/** What the Search view may ask the player app to do — the whole seam. */
export interface SearchViewHost {
  /** The shared row renderer (rows.ts) — the app owns the queue map. */
  renderTrackRows(list: HTMLElement, tracks: CatalogTrack[], queueId: string): void;
  /** The deployment's capabilities, checked or not. */
  capabilities(): { checked: boolean; search: boolean; reason?: string | null };
  /** Check the capabilities if they never were (the first search). */
  ensureCapabilities(): Promise<void>;
}

export class SearchViewController {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;

  private readonly input: HTMLInputElement;
  private readonly notice: HTMLElement;
  private readonly idle: HTMLElement;
  private readonly idleSub: HTMLElement;
  private readonly suggest: HTMLElement;
  private readonly clear: HTMLButtonElement;
  private readonly resultsView: HTMLElement;
  private readonly resultsList: HTMLElement;
  private readonly resultsEmpty: HTMLElement;
  private readonly resultsEmptyText: HTMLElement;
  private readonly resultsSkip: HTMLButtonElement;
  private readonly resultsCount: HTMLElement;

  constructor(private readonly host: SearchViewHost) {
    const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
    this.input = byId('mpSearchInput');
    this.notice = byId('mpSearchNotice');
    this.idle = byId('mpSearchIdle');
    this.idleSub = byId('mpSearchIdle').querySelector('.mp-search-idle-sub') as HTMLElement;
    this.suggest = byId('mpSearchSuggest');
    this.clear = byId('mpSearchClear');
    this.resultsView = byId('mpResults');
    this.resultsList = byId('mpResultsList');
    this.resultsEmpty = byId('mpResultsEmpty');
    this.resultsEmptyText = byId('mpResultsEmptyText');
    this.resultsSkip = byId('mpResultsSkip');
    this.resultsCount = byId('mpResultsCount');

    this.input.addEventListener('input', () => {
      this.clear.hidden = this.input.value === '';
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.runSearch(this.input.value);
      }, SEARCH_DEBOUNCE_MS);
    });
    this.clear.addEventListener('click', () => {
      this.input.value = '';
      this.clear.hidden = true;
      this.clearNotice();
      this.showIdle();
      this.input.focus();
    });
    // Example chips: one click fills the box and runs the search it names —
    // the same runSearch path typing takes, no debounce needed.
    this.suggest.querySelectorAll<HTMLButtonElement>('.mp-search-suggest-item').forEach((chip) =>
      chip.addEventListener('click', () => {
        this.input.value = chip.dataset.search ?? '';
        this.clear.hidden = this.input.value === '';
        void this.runSearch(this.input.value);
        this.input.focus();
      }),
    );
    // The empty-results skip action: same query, straight title matching.
    this.resultsSkip.addEventListener('click', () => {
      void this.runDirectSearch(this.input.value);
    });
  }

  /** Focus the box — the app's switch-to-search gesture. */
  focusInput(): void {
    this.input.focus();
  }

  showIdle(): void {
    this.idle.hidden = false;
    this.resultsView.hidden = true;
    this.resultsSkip.hidden = true;
  }

  private showResults(): void {
    this.idle.hidden = true;
    this.resultsView.hidden = false;
  }

  showNotice(message: string): void {
    this.notice.textContent = message;
    this.notice.hidden = false;
  }

  clearNotice(): void {
    this.notice.hidden = true;
  }

  /**
   * The offline voice: the server's own diagnosis beats the generic
   * "looks offline" copy ("yt-dlp is unavailable" tells the operator
   * what to fix). The example chips hide too — every one of them would
   * just fail.
   */
  announceOffline(reason?: string | null): void {
    this.showNotice(reason ?? 'Search needs the Padify music API — it looks offline here.');
    this.idleSub.textContent = 'Search is offline here — favorites and your playlists still work.';
    this.suggest.hidden = true;
  }

  /** The caps-on face: the honest idle hint back, chips back. */
  setReadyHint(): void {
    this.idleSub.textContent = 'Songs, artists, or albums — results play right here.';
    this.suggest.hidden = false;
  }

  async runSearch(query: string): Promise<void> {
    const trimmed = query.trim();
    const seq = ++this.seq;
    if (trimmed.length < 2) {
      this.showIdle();
      this.clearNotice();
      return;
    }

    if (!this.host.capabilities().checked) await this.host.ensureCapabilities();
    if (seq !== this.seq) return; // a newer keystroke won
    const caps = this.host.capabilities();
    if (!caps.search) {
      this.announceOffline(caps.reason);
      return;
    }
    this.clearNotice();

    this.showResults();
    this.resultsList.innerHTML =
      '<div class="sp-skeleton-row"></div><div class="sp-skeleton-row"></div><div class="sp-skeleton-row"></div>';
    this.resultsEmpty.hidden = true;

    try {
      const rawTracks = await freeSearchTracks(trimmed, FREE_SEARCH_LIMIT);
      if (seq !== this.seq) return; // stale response — drop it
      const tracks = dedupeSearchTracks(rawTracks);
      this.host.renderTrackRows(this.resultsList, tracks, 'free-search');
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
      if (seq !== this.seq) return; // stale failure — drop it too
      this.resultsList.innerHTML = '';
      this.resultsCount.textContent = '';
      this.resultsEmpty.hidden = true;
      // Back to the idle view: the Results header used to stay behind
      // with nothing under it while the notice explained above — an
      // orphaned header over a void.
      this.showIdle();
      this.showNotice(err instanceof FreeMusicError ? err.message : 'Search failed — try again.');
    }
  }

  /**
   * The skip-the-catalog search: same rows, different backend. Called
   * only from the empty-results action — the user's explicit ask, never
   * an automatic substitution (the old silent fallback is gone).
   */
  async runDirectSearch(query: string): Promise<void> {
    const trimmed = query.trim();
    if (trimmed.length < 2) return;
    const seq = ++this.seq;

    this.showResults();
    this.resultsList.innerHTML =
      '<div class="sp-skeleton-row"></div><div class="sp-skeleton-row"></div><div class="sp-skeleton-row"></div>';
    this.resultsEmpty.hidden = true;
    this.resultsCount.textContent = '';

    try {
      const tracks = await directSearchTracks(trimmed, FREE_SEARCH_LIMIT);
      if (seq !== this.seq) return; // a newer keystroke won
      this.host.renderTrackRows(this.resultsList, tracks, 'free-direct');
      this.resultsCount.textContent = tracks.length > 0 ? `${tracks.length} songs` : '';
      this.resultsEmpty.hidden = tracks.length > 0;
      if (tracks.length === 0) {
        this.resultsEmptyText.textContent = `Nothing found for “${trimmed}” anywhere — try different words.`;
        this.resultsSkip.hidden = true; // already skipped; don't offer it twice
      }
    } catch (err) {
      if (seq !== this.seq) return; // stale failure — drop it too
      this.resultsList.innerHTML = '';
      this.resultsCount.textContent = '';
      this.resultsEmpty.hidden = true;
      this.showIdle();
      this.showNotice(err instanceof FreeMusicError ? err.message : 'Search failed — try again.');
    }
  }
}
