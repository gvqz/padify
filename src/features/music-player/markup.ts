/**
 * The music player's markup — icons, the modal (sidebar + views + bottom
 * player bar), the mini player, and the mount that puts them in the DOM.
 *
 * The v5 layout: a left sidebar switches destinations (Home, Search,
 * Favorites, Playlists, Ambience, Queue), the content pane fills the
 * middle, and the player bar rides the bottom of the modal like every
 * music app the user already knows. Home is the landing view — a featured
 * chart spotlight, global chart switcher, quick focus ambience strip, and
 * numbered chart tracklist.
 */

import { $ } from '../../lib/q';
import { SLEEP_TIMER_PRESETS_MIN, sleepPresetLabel } from './sleep-timer';

// ---------------------------------------------------------------------------
// Icons (inline, currentColor — unified 1.7 stroke family)
// ---------------------------------------------------------------------------

const icon = (paths: string, size = 20): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;

export const ICONS = {
  note: icon(
    '<path d="M9 18V5l11-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="15" r="2.5"/>',
    18,
  ),
  disc: icon(
    '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/><path d="M12 3a9 9 0 0 1 6.36 2.64"/>',
    22,
  ),
  home: icon(
    '<path d="m3 11 9-8 9 8"/><path d="M5 9.8V21h14V9.8"/><path d="M9.5 21v-6.5h5V21"/>',
    17,
  ),
  search: icon('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>', 17),
  heart: icon(
    '<path d="M12 20.5c-5.2-3.4-8.5-6.3-8.5-10A4.6 4.6 0 0 1 8 6c1.6 0 3.1.8 4 2.1A4.9 4.9 0 0 1 16 6a4.6 4.6 0 0 1 4.5 4.5c0 3.7-3.3 6.6-8.5 10z"/>',
    17,
  ),
  heartFilled: icon(
    '<path fill="currentColor" stroke="none" d="M12 20.5c-5.2-3.4-8.5-6.3-8.5-10A4.6 4.6 0 0 1 8 6c1.6 0 3.1.8 4 2.1A4.9 4.9 0 0 1 16 6a4.6 4.6 0 0 1 4.5 4.5c0 3.7-3.3 6.6-8.5 10z"/>',
    17,
  ),
  playlist: icon(
    '<path d="M4 6h11M4 11h11M4 16h7"/><path d="M18 18V8l3-1"/><circle cx="15.5" cy="18" r="2.5"/>',
    17,
  ),
  clock: icon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', 17),
  pin: icon('<path d="M9 4h6l-1 6 3.5 3H5.5L9 10z"/><path d="M12 13v7"/>', 14),
  check: icon('<path d="m5 13 4 4L19 7"/>', 15),
  back: icon('<path d="m14.5 5-7 7 7 7"/>', 16),
  waves: icon(
    '<path d="M3 12c2-2.5 4-2.5 6 0s4 2.5 6 0 4-2.5 6 0"/><path d="M3 17c2-2.5 4-2.5 6 0s4 2.5 6 0 4-2.5 6 0"/><path d="M3 7c2-2.5 4-2.5 6 0s4 2.5 6 0 4-2.5 6 0"/>',
    17,
  ),
  queue: icon(
    '<path d="M4 6h16M4 12h10M4 18h10"/><polygon points="17 11.5 21.5 14.5 17 17.5 17 11.5" fill="currentColor" stroke="none"/>',
    17,
  ),
  shuffle: icon(
    '<path d="M16 3h5v5"/><path d="M4 20 21 3"/><path d="M21 16v5h-5"/><path d="m15 15 6 6"/><path d="M4 4l5 5"/>',
  ),
  shuffleSmall: icon(
    '<path d="M16 3h5v5"/><path d="M4 20 21 3"/><path d="M21 16v5h-5"/><path d="m15 15 6 6"/><path d="M4 4l5 5"/>',
    14,
  ),
  prev: icon('<polygon points="19 20 9 12 19 4 19 20"/><line x1="5" y1="19" x2="5" y2="5"/>'),
  next: icon('<polygon points="5 4 15 12 5 20 5 4"/><line x1="19" y1="5" x2="19" y2="19"/>'),
  repeat: icon(
    '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  ),
  volHigh: icon(
    '<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/>',
    19,
  ),
  volLow: icon('<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/>', 19),
  volMute: icon('<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="m16 9 6 6"/><path d="m22 9-6 6"/>', 19),
  plus: icon('<path d="M12 5v14M5 12h14"/>', 15),
  moon: icon('<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5"/>', 17),
  dots: icon(
    '<circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/>',
    17,
  ),
  remove: icon('<path d="M18 6 6 18M6 6l12 12"/>', 14),
  close: icon('<path d="M18 6 6 18M6 6l12 12"/>', 16),
  playSmall:
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M8 5.14v13.72c0 .8.87 1.3 1.56.9l11-6.86a1.05 1.05 0 0 0 0-1.8l-11-6.86A1.05 1.05 0 0 0 8 5.14z"/></svg>',
};

const playIconSvg = (size: number, id = 'mpPlayIcon'): string =>
  `<svg id="${id}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M8 5.14v13.72c0 .8.87 1.3 1.56.9l11-6.86a1.05 1.05 0 0 0 0-1.8l-11-6.86A1.05 1.05 0 0 0 8 5.14z"/></svg>`;

const pauseIconSvg = (size: number, id = 'mpPauseIcon'): string =>
  `<svg id="${id}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false" style="display:none;"><rect x="6" y="4" width="4.4" height="16" rx="1.4"/><rect x="13.6" y="4" width="4.4" height="16" rx="1.4"/></svg>`;

export const eqMarkup = (cls: string): string =>
  `<span class="mp-eq ${cls}" aria-hidden="true"><span></span><span></span><span></span><span></span></span>`;

// ---------------------------------------------------------------------------
// Markup builders
// ---------------------------------------------------------------------------

const navItem = (id: string, view: string, iconSvg: string, label: string, extra = ''): string => `
                    <button type="button" class="mp-nav-item" id="${id}" role="tab" data-view="${view}" aria-selected="false" aria-controls="mpView-${view}" tabindex="-1">
                        <span class="mp-nav-icon">${iconSvg}</span>
                        <span class="mp-nav-label">${label}</span>
                        ${extra}
                    </button>`;

const musicPlayerModalHtml = `
<div class="modal fade mp-modal" id="musicPlayerModal" tabindex="-1" role="dialog" aria-labelledby="musicPlayerTitle">
    <div class="modal-dialog modal-lg mp-dialog" role="document">
        <div class="modal-content mp-content">
            <div class="modal-header mp-header">
                <h4 class="modal-title mp-title" id="musicPlayerTitle">
                    ${ICONS.note}
                    <span>Music</span>
                </h4>
                <button type="button" class="close" data-dismiss="modal" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button>
            </div>

            <div class="modal-body mp-body">
                <nav class="mp-nav" role="tablist" aria-label="Music sections">
                    ${navItem('mpNavHome', 'home', ICONS.home, 'Home')}
                    ${navItem('mpNavSearch', 'search', ICONS.search, 'Search')}
                    ${navItem('mpNavFavorites', 'favorites', ICONS.heart, 'Favorites')}
                    ${navItem('mpNavRecent', 'recent', ICONS.clock, 'Recent')}
                    ${navItem('mpNavPlaylist', 'playlist', ICONS.playlist, 'Playlists')}
                    ${navItem('mpNavAmbience', 'ambience', ICONS.waves, 'Ambience')}
                    ${navItem(
                      'mpNavQueue',
                      'queue',
                      ICONS.queue,
                      'Queue',
                      '<span class="mp-nav-count" id="mpQueueCount" hidden></span>',
                    )}
                </nav>

                <div class="mp-main">
                    <section class="mp-view mp-view-home" id="mpView-home" role="tabpanel" aria-labelledby="mpNavHome">
                        <header class="mp-list-head mp-home-head">
                            <h4 class="mp-list-title">Home</h4>
                            <span class="mp-section-count">Charts &amp; focus soundscapes</span>
                        </header>
                        <div class="mp-scroll">
                            <div class="mp-home-spotlight" id="mpHomeSpotlight" hidden>
                                <div class="mp-spotlight-backdrop" id="mpSpotlightBackdrop" aria-hidden="true"></div>
                                <div class="mp-spotlight-art" id="mpSpotlightArt">
                                    <span class="mp-spotlight-placeholder">${ICONS.disc}</span>
                                </div>
                                <div class="mp-spotlight-body">
                                    <div class="mp-spotlight-kicker">Featured chart</div>
                                    <h4 class="mp-spotlight-title" id="mpHomeTitle">Home</h4>
                                    <div class="mp-spotlight-meta">
                                        <span id="mpHomeCount"></span>
                                        <span class="mp-meta-sep" id="mpHomeDurationSep" aria-hidden="true" hidden>·</span>
                                        <span id="mpHomeDuration"></span>
                                    </div>
                                    <div class="mp-spotlight-artists" id="mpHomeTopArtists"></div>
                                    <div class="mp-spotlight-actions">
                                        <button type="button" class="mp-btn-primary" id="mpHomePlayAll">${ICONS.playSmall}<span>Play all</span></button>
                                        <button type="button" class="mp-btn-secondary" id="mpHomeShuffle">${ICONS.shuffleSmall}<span>Shuffle</span></button>
                                        <button type="button" class="mp-btn-secondary" id="mpHomePin" aria-pressed="false">${ICONS.pin}<span id="mpHomePinLabel">Pin</span></button>
                                    </div>
                                </div>
                            </div>

                            <div class="mp-home-recent-section" id="mpHomeRecentSection" hidden>
                                <div class="mp-subhead-row">
                                    <h5 class="mp-subhead">Recently Played</h5>
                                    <span class="mp-section-count" id="mpHomeRecentCount"></span>
                                    <span class="mp-list-actions">
                                        <button type="button" class="mp-chip-btn mp-chip-primary" id="mpHomeRecentPlayAll">${ICONS.playSmall}<span>Replay all</span></button>
                                        <button type="button" class="mp-link-btn" id="mpHomeRecentToggle" hidden>Show all</button>
                                        <button type="button" class="mp-link-btn" id="mpHomeRecentClear">Clear</button>
                                    </span>
                                </div>
                                <div class="mp-tracks mp-home-recent-list" id="mpHomeRecentList" role="list" aria-label="Recently played tracks"></div>
                            </div>

                            <div class="mp-home-charts-section" id="mpHomeChartsSection" hidden>
                                <div class="mp-subhead-row">
                                    <h5 class="mp-subhead">Global Charts</h5>
                                    <span class="mp-section-count" id="mpHomeChartsCount"></span>
                                </div>
                                <div class="mp-popular-cards" id="mpPopularCards" role="list" aria-label="Popular playlists"></div>
                            </div>

                            <div class="mp-home-tracks-section" id="mpHomeTracksSection" hidden>
                                <div class="mp-subhead-row">
                                    <h5 class="mp-subhead" id="mpHomeListHeading">Chart Tracklist</h5>
                                    <span class="mp-section-count" id="mpHomeListMeta"></span>
                                    <span class="mp-list-actions">
                                        <button type="button" class="mp-chip-btn" id="mpHomeQueueAll">Queue all</button>
                                    </span>
                                </div>
                                <div class="mp-tracks" id="mpHomeList" role="list" aria-label="Popular songs"></div>
                            </div>

                            <div class="mp-home-loading" id="mpHomeLoading" hidden>
                                <div class="mp-skeleton-spotlight"></div>
                                <div class="mp-skeleton-cards">
                                    <div class="mp-skeleton-card"></div>
                                    <div class="mp-skeleton-card"></div>
                                    <div class="mp-skeleton-card"></div>
                                    <div class="mp-skeleton-card"></div>
                                </div>
                                <div class="sp-skeleton-row"></div>
                                <div class="sp-skeleton-row"></div>
                                <div class="sp-skeleton-row"></div>
                            </div>

                            <div class="mp-empty" id="mpHomeEmpty" hidden>
                                ${ICONS.disc}
                                <p id="mpHomeEmptyText">Popular music is not available right now.</p>
                                <div class="mp-empty-actions">
                                    <button type="button" class="mp-chip-btn" id="mpHomeTryAmbience">Open Ambience</button>
                                    <button type="button" class="mp-chip-btn" id="mpHomeTryFavorites">Open Favorites</button>
                                </div>
                            </div>

                            <div class="mp-home-ambience-section" id="mpHomeAmbienceSection">
                                <div class="mp-subhead-row">
                                    <h5 class="mp-subhead">Focus Ambience</h5>
                                    <span class="mp-section-count">Instant soundscapes</span>
                                    <span class="mp-list-actions">
                                        <button type="button" class="mp-link-btn" id="mpHomeAmbienceMore">All 12</button>
                                    </span>
                                </div>
                                <div class="mp-home-ambience-grid" id="mpHomeAmbienceGrid" role="list" aria-label="Quick focus ambience"></div>
                            </div>
                        </div>
                    </section>

                    <section class="mp-view mp-view-search" id="mpView-search" role="tabpanel" aria-labelledby="mpNavSearch">
                        <div class="mp-search">
                            ${ICONS.search}
                            <input type="search" id="mpSearchInput" class="mp-search-input" placeholder="Search songs, artists, albums…" autocomplete="off" spellcheck="false" aria-label="Search music">
                            <button type="button" class="mp-search-clear" id="mpSearchClear" aria-label="Clear search" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button>
                        </div>
                        <div class="mp-search-notice" id="mpSearchNotice" role="status" hidden></div>
                        <div class="mp-scroll">
                            <div class="mp-search-idle" id="mpSearchIdle">
                                ${ICONS.search}
                                <p class="mp-search-idle-title">Search music</p>
                                <p class="mp-search-idle-sub">Songs, artists, or albums — results play right here.</p>
                                <div class="mp-search-suggest" id="mpSearchSuggest" aria-label="Example searches">
                                    <button type="button" class="mp-search-suggest-item" data-search="lofi study beats">lofi study beats</button>
                                    <button type="button" class="mp-search-suggest-item" data-search="jazz focus">jazz focus</button>
                                    <button type="button" class="mp-search-suggest-item" data-search="classical piano">classical piano</button>
                                </div>
                            </div>
                            <div class="mp-results" id="mpResults" hidden>
                                <header class="mp-list-head">
                                    <h4 class="mp-list-title">Results</h4>
                                    <span class="mp-section-count" id="mpResultsCount"></span>
                                </header>
                                <div class="mp-tracks" id="mpResultsList" role="list" aria-label="Search results"></div>
                                <div class="mp-empty" id="mpResultsEmpty" hidden>
                                    <p id="mpResultsEmptyText">Nothing found — try a different search.</p>
                                    <button type="button" class="mp-empty-action" id="mpResultsSkip" hidden>Search by title instead</button>
                                </div>
                            </div>
                        </div>
                    </section>

                    <section class="mp-view" id="mpView-favorites" role="tabpanel" aria-labelledby="mpNavFavorites" hidden>
                        <header class="mp-list-head">
                            <h4 class="mp-list-title">${ICONS.heart} Favorites</h4>
                            <span class="mp-section-count" id="mpFavCount"></span>
                            <span class="mp-list-actions">
                                <button type="button" class="mp-chip-btn mp-chip-primary" id="mpFavPlayAll" hidden>${ICONS.playSmall}<span>Play all</span></button>
                            </span>
                        </header>
                        <div class="mp-scroll">
                            <div class="mp-tracks" id="mpFavoritesList" role="list" aria-label="Favorite tracks"></div>
                            <div class="mp-empty" id="mpFavoritesEmpty">
                                ${ICONS.heart}
                                <p>Tap the heart on any song to keep it here.</p>
                            </div>
                        </div>
                    </section>

                    <section class="mp-view" id="mpView-recent" role="tabpanel" aria-labelledby="mpNavRecent" hidden>
                        <header class="mp-list-head">
                            <h4 class="mp-list-title">${ICONS.clock} Recently Played</h4>
                            <span class="mp-section-count" id="mpRecentCount"></span>
                            <span class="mp-list-actions">
                                <button type="button" class="mp-chip-btn mp-chip-primary" id="mpRecentPlayAll" hidden>${ICONS.playSmall}<span>Play all</span></button>
                                <button type="button" class="mp-chip-btn" id="mpRecentShuffle" hidden>${ICONS.shuffleSmall}<span>Shuffle</span></button>
                                <button type="button" class="mp-chip-btn" id="mpRecentClear" hidden>Clear all</button>
                            </span>
                        </header>
                        <div class="mp-filter-bar" id="mpRecentFilterBar" hidden>
                            ${ICONS.search}
                            <input type="search" id="mpRecentFilter" class="mp-filter-input" placeholder="Filter recently played…" autocomplete="off" spellcheck="false" aria-label="Filter recently played tracks">
                        </div>
                        <div class="mp-scroll">
                            <div class="mp-tracks" id="mpRecentList" role="list" aria-label="All recently played tracks"></div>
                            <div class="mp-empty" id="mpRecentEmpty">
                                ${ICONS.clock}
                                <p id="mpRecentEmptyText">Songs you play will show up here.</p>
                            </div>
                        </div>
                    </section>

                    <section class="mp-view" id="mpView-playlist" role="tabpanel" aria-labelledby="mpNavPlaylist" hidden>
                        <div id="mpPlaylistHub">
                            <header class="mp-list-head">
                                <h4 class="mp-list-title">${ICONS.playlist} Playlists</h4>
                                <span class="mp-section-count" id="mpPlaylistsCount"></span>
                                <span class="mp-list-actions">
                                    <button type="button" class="mp-chip-btn" id="mpPlaylistNew">New playlist</button>
                                </span>
                            </header>
                            <div class="mp-scroll">
                                <div class="mp-playlist-grid" id="mpPlaylistGrid" role="list" aria-label="Your playlists"></div>
                                <div class="mp-empty" id="mpPlaylistsEmpty">
                                    ${ICONS.playlist}
                                    <p>No playlists yet — create one, or pin one from Home.</p>
                                </div>
                            </div>
                        </div>
                        <div id="mpPlaylistDetail" hidden>
                            <header class="mp-list-head">
                                <button type="button" class="mp-back-btn" id="mpPlaylistBack" aria-label="Back to Playlists">${ICONS.back}</button>
                                <h4 class="mp-list-title">${ICONS.playlist} <span id="mpPlaylistName">Playlist</span></h4>
                                <span class="mp-section-count" id="mpPlaylistCount"></span>
                                <span class="mp-list-actions">
                                    <button type="button" class="mp-chip-btn mp-chip-primary" id="mpPlaylistPlayAll" hidden>${ICONS.playSmall}<span>Play all</span></button>
                                    <button type="button" class="mp-chip-btn" id="mpPlaylistShuffle" hidden>${ICONS.shuffleSmall}<span>Shuffle</span></button>
                                    <button type="button" class="mp-chip-btn" id="mpPlaylistQueueAll" hidden>Queue</button>
                                    <div class="mp-playlist-more" id="mpPlaylistMore" hidden>
                                        <button type="button" class="mp-back-btn mp-playlist-more-btn" id="mpPlaylistMoreBtn" title="More options" aria-label="Playlist options" aria-haspopup="menu" aria-expanded="false">${ICONS.dots}</button>
                                        <div class="mp-row-menu mp-playlist-more-menu" id="mpPlaylistMoreMenu" role="menu" hidden>
                                            <button type="button" class="mp-row-menu-item" role="menuitem" id="mpPlaylistRename" hidden>Rename</button>
                                            <button type="button" class="mp-row-menu-item" role="menuitem" id="mpPlaylistClear" hidden>Remove all</button>
                                            <button type="button" class="mp-row-menu-item" role="menuitem" id="mpPlaylistUnpin" hidden>Unpin</button>
                                            <button type="button" class="mp-row-menu-item is-danger" role="menuitem" id="mpPlaylistDelete" hidden>Delete</button>
                                        </div>
                                    </div>
                                </span>
                            </header>
                            <div class="mp-filter-bar" id="mpPlaylistFilterBar" hidden>
                                ${ICONS.search}
                                <input type="search" id="mpPlaylistFilter" class="mp-filter-input" placeholder="Filter songs in this playlist…" autocomplete="off" spellcheck="false" aria-label="Filter playlist tracks">
                            </div>
                            <div class="mp-scroll">
                                <div class="mp-tracks" id="mpLocalPlaylistList" role="list" aria-label="Playlist tracks"></div>
                                <div class="mp-empty" id="mpLocalPlaylistEmpty">
                                    ${ICONS.playlist}
                                    <p id="mpLocalPlaylistEmptyText">Use the ⋯ menu on any song to add it here.</p>
                                </div>
                            </div>
                        </div>
                    </section>

                    <section class="mp-view" id="mpView-ambience" role="tabpanel" aria-labelledby="mpNavAmbience" hidden>
                        <header class="mp-list-head">
                            <h4 class="mp-list-title">${ICONS.waves} Ambience</h4>
                            <span class="mp-section-count mp-list-sub">Loops until you skip</span>
                        </header>
                        <div class="mp-scroll">
                            <div class="mp-tracks" id="mpAmbienceList" role="list" aria-label="Ambience sounds"></div>
                        </div>
                    </section>

                    <section class="mp-view" id="mpView-queue" role="tabpanel" aria-labelledby="mpNavQueue" hidden>
                        <header class="mp-list-head">
                            <h4 class="mp-list-title">${ICONS.queue} Queue</h4>
                            <span class="mp-section-count" id="mpQueueHeaderCount"></span>
                            <span class="mp-list-actions">
                                <button type="button" class="mp-chip-btn" id="mpQueueSave" hidden>Save as playlist</button>
                                <button type="button" class="mp-chip-btn" id="mpQueueClear" hidden>Clear</button>
                            </span>
                        </header>
                        <div class="mp-scroll">
                            <div class="mp-tracks" id="mpQueueList" role="list" aria-label="Play queue"></div>
                            <div class="mp-empty" id="mpQueueEmpty">
                                ${ICONS.queue}
                                <p>Nothing queued. Play a song, or use the + on any row to line one up.</p>
                            </div>
                        </div>
                    </section>
                </div>
            </div>

            <div class="mp-playerbar is-idle" id="mpPlayerBar">
                <div class="mp-pb-main">
                    <div class="mp-pb-art-wrap">
                        <span class="mp-pb-placeholder" id="mpPbPlaceholder">${ICONS.note}</span>
                        <img class="mp-pb-img" id="mpPbImg" alt="" hidden />
                    </div>
                    <div class="mp-pb-meta">
                        <div class="mp-pb-title-row">
                            <div class="mp-pb-title" id="mpPbTitle">Nothing playing</div>
                            ${eqMarkup('mp-pb-eq')}
                        </div>
                        <div class="mp-pb-sub-row">
                            <div class="mp-pb-sub" id="mpPbSub">Pick a song above or try Ambience</div>
                        </div>
                    </div>
                    <div class="mp-pb-actions" id="mpPbActions" hidden>
                        <button type="button" class="mp-ctl mp-pb-heart" id="mpPbHeart" aria-pressed="false" title="Add to Favorites" aria-label="Add to Favorites">${ICONS.heart}</button>
                        <button type="button" class="mp-ctl mp-pb-add" id="mpPbAddBtn" aria-haspopup="menu" aria-expanded="false" title="Add to playlist" aria-label="Add to playlist">${ICONS.plus}</button>
                    </div>
                </div>
                <div class="mp-pb-center">
                    <div class="mp-pb-controls">
                        <button type="button" class="mp-ctl" id="mpShuffle" aria-pressed="false" title="Shuffle" aria-label="Shuffle off">${ICONS.shuffle}</button>
                        <button type="button" class="mp-ctl is-disabled" id="mpPrev" aria-disabled="true" title="Previous track" aria-label="Previous track">${ICONS.prev}</button>
                        <button type="button" class="mp-play is-disabled" id="mpPlay" aria-disabled="true" title="Play" aria-label="Play">${playIconSvg(20)}${pauseIconSvg(20)}</button>
                        <button type="button" class="mp-ctl is-disabled" id="mpNext" aria-disabled="true" title="Next track" aria-label="Next track">${ICONS.next}</button>
                        <button type="button" class="mp-ctl mp-repeat" id="mpRepeat" title="Repeat" aria-label="Repeat off" aria-pressed="false">${ICONS.repeat}<span class="mp-repeat-one" aria-hidden="true">1</span></button>
                    </div>
                    <div class="mp-pb-seek-row">
                        <span class="mp-time" id="mpTimeCurrent">0:00</span>
                        <input type="range" class="mp-range mp-seek is-disabled" id="mpSeek" min="0" max="1000" step="1" value="0" disabled aria-disabled="true" aria-label="Seek position" aria-valuetext="0:00">
                        <span class="mp-time" id="mpTimeTotal">0:00</span>
                    </div>
                </div>
                <div class="mp-pb-side">
                    <div class="mp-sleep">
                        <button type="button" class="mp-ctl mp-sleep-btn" id="mpSleepBtn" title="Sleep timer" aria-label="Sleep timer" aria-haspopup="menu" aria-expanded="false">${ICONS.moon}</button>
                        <span class="mp-sleep-count" id="mpSleepCount" hidden></span>
                        <div class="mp-row-menu mp-sleep-menu" id="mpSleepMenu" hidden></div>
                    </div>
                    <div class="mp-volume">
                        <button type="button" class="mp-ctl mp-vol-btn" id="mpVolumeIcon" title="Mute" aria-label="Mute">
                            <span id="mpVolIconHigh">${ICONS.volHigh}</span>
                            <span id="mpVolIconLow" style="display:none;">${ICONS.volLow}</span>
                            <span id="mpVolIconMute" style="display:none;">${ICONS.volMute}</span>
                        </button>
                        <input type="range" class="mp-range mp-volume-slider" id="mpVolume" min="0" max="100" step="1" value="70" aria-label="Volume">
                    </div>
                    <label class="mp-xfade">
                        <span class="mp-xfade-label">Crossfade</span>
                        <select class="mp-xfade-select" id="mpXfade" aria-label="Crossfade">
                            <option value="off">Off</option>
                            <option value="short">Short</option>
                            <option value="normal">Normal</option>
                        </select>
                    </label>
                </div>
            </div>
            <div class="mp-toast" id="mpToast" role="status" aria-live="polite" aria-atomic="true"></div>
            <div class="mp-row-menu" id="mpRowMenu" hidden></div>
        </div>
    </div>
</div>`;

const miniPlayerHtml = `
<div class="mp-mini" id="mpMiniPlayer" hidden>
    <button type="button" class="mp-mini-open" id="mpMiniOpen" title="Open music player" aria-label="Open music player">
        <span class="mp-mini-art-wrap">
            <span class="mp-mini-placeholder" id="mpMiniPlaceholder">${ICONS.note}</span>
            <img class="mp-mini-img" id="mpMiniImg" alt="" hidden />
        </span>
        <span class="mp-mini-meta">
            <span class="mp-mini-title" id="mpMiniTitle"></span>
            <span class="mp-mini-sub" id="mpMiniSub"></span>
        </span>
        ${eqMarkup('mp-mini-eq')}
    </button>
    <button type="button" class="mp-mini-btn" id="mpMiniPlay" title="Play" aria-label="Play">${playIconSvg(16, 'mpMiniPlayIcon')}${pauseIconSvg(16, 'mpMiniPauseIcon')}</button>
    <button type="button" class="mp-mini-btn" id="mpMiniNext" title="Next track" aria-label="Next track">${ICONS.next}</button>
    <button type="button" class="mp-mini-close" id="mpMiniClose" title="Stop and hide player" aria-label="Stop and hide player">${ICONS.close}</button>
    <div class="mp-mini-progress" aria-hidden="true"><span class="mp-mini-progress-bar" id="mpMiniProgressBar"></span></div>
</div>`;

// ---------------------------------------------------------------------------
// The sleep timer menu
// ---------------------------------------------------------------------------

/**
 * The moon button's menu: the presets, the end-of-track choice, and —
 * only while something is armed — the cancel row. A countdown that is
 * already running stays visible in the badge beside the button, so the
 * menu never needs to restate it.
 */
export function sleepMenuItems(stopAfterTrack: boolean, timerArmed: boolean): string {
  const presets = SLEEP_TIMER_PRESETS_MIN.map(
    (minutes) =>
      `<button type="button" class="mp-row-menu-item" data-minutes="${minutes}">${sleepPresetLabel(minutes)}</button>`,
  ).join('');
  const end = `<button type="button" class="mp-row-menu-item" data-action="end">End of track</button>`;
  const cancel =
    timerArmed || stopAfterTrack
      ? `<button type="button" class="mp-row-menu-item" data-action="off">Cancel timer</button>`
      : '';
  return `<div class="mp-row-menu-head">Sleep timer</div>${presets}${end}${cancel}`;
}

/**
 * Mounts the music player + mini player modal markup. Called by boot.ts
 * before initMusicPlayer().
 */
export function mountMusicPlayer(): void {
  $(document.body).append(musicPlayerModalHtml + miniPlayerHtml);
}
