/**
 * The player's row markup — pure string builders.
 *
 * Every list in the player (favorites, the local playlist, search results,
 * ambience, the queue) renders through the same row shell. Row actions are
 * direct: the heart favorites, the + enqueues, and the ⋯ menu holds the
 * rest (add to playlist). A click anywhere else on the row plays the list.
 */

import type { CatalogTrack } from './types';
import type { PopularPlaylist } from './music/client';
import type { LocalPlaylist } from './music/library';
import { eqMarkup, ICONS } from './markup';
import { ambientIconFor } from './ambient';
import { formatMs, trackArtistNames, pickImage, escapeHtml } from './helpers';

/** Row art: catalog artwork, an ambience icon, or the note fallback. */
function rowArt(track: CatalogTrack): string {
  const art = pickImage(track.album?.images, 2) ?? pickImage(track.album?.images, 0);
  if (art) return `<img src="${escapeHtml(art)}" alt="" loading="lazy">`;
  const ambient = ambientIconFor(track);
  if (ambient) return ambient;
  return ICONS.note;
}

const explicitBadge = (track: CatalogTrack): string => (track.explicit ? ' · E' : '');

/** A track row in any list: play area, heart, enqueue, and the ⋯ menu. */
export function trackRow(track: CatalogTrack, queueId: string): string {
  const artists = escapeHtml(trackArtistNames(track));
  const name = escapeHtml(track.name);
  // id/uri/queueId land in ATTRIBUTES — escaped like the visible text.
  // The queue round-trips through user-tamperable storage, so a crafted
  // id or uri used to inject straight into the row DOM.
  const trackId = escapeHtml(track.id);
  const trackUri = escapeHtml(track.uri ?? '');
  return `
        <div class="sp-row" role="listitem" data-queue-id="${escapeHtml(queueId)}" data-track-id="${trackId}" data-track-uri="${trackUri}">
            <button type="button" class="sp-row-main" aria-label="Play ${name} by ${artists}">
                <span class="sp-row-art">${rowArt(track)}</span>
                <span class="sp-row-copy">
                    <span class="sp-row-name">${name}</span>
                    <span class="sp-row-sub">${artists}${explicitBadge(track)}</span>
                </span>
                ${eqMarkup('sp-row-eq')}
                <span class="sp-row-dur">${formatMs(track.duration_ms)}</span>
            </button>
            <button type="button" class="sp-row-like" data-like aria-pressed="false" title="Favorite" aria-label="Save ${name} to favorites">${ICONS.heart}</button>
            <button type="button" class="sp-row-queue" data-queue-add title="Add to queue" aria-label="Add ${name} to queue">${ICONS.plus}</button>
            <button type="button" class="sp-row-menu" data-menu aria-haspopup="true" aria-expanded="false" title="More options" aria-label="More options for ${name}">${ICONS.dots}</button>
        </div>`;
}

/** A Home playlist card: cover art, name, song count — and the pin toggle
 *  that saves the editorial playlist into the local Playlists list. A
 *  card is a <button>, and buttons must not nest buttons, so the pin
 *  rides as a sibling overlay inside a wrapper. Pure markup — the
 *  controller owns selection state, pin state and click handling. */
export function playlistCard(playlist: PopularPlaylist, pinned: boolean): string {
  const image = playlist.image
    ? `<img src="${escapeHtml(playlist.image)}" alt="" loading="lazy">`
    : ICONS.note;
  const count = playlist.tracks.length;
  const countLabel = count === 1 ? '1 song' : `${count} songs`;
  return `
        <div class="mp-popular-card-wrap" role="listitem">
            <button type="button" class="mp-popular-card" data-playlist-id="${escapeHtml(playlist.id)}" aria-pressed="false">
                <span class="mp-popular-card-art">${image}</span>
                <span class="mp-popular-card-name">${escapeHtml(playlist.name)}</span>
                <span class="mp-popular-card-sub">${countLabel}</span>
            </button>
            <button type="button" class="mp-popular-card-pin" data-pin-playlist="${escapeHtml(playlist.id)}" aria-pressed="${pinned}" title="${pinned ? 'Unpin from Playlists' : 'Pin to Playlists'}" aria-label="${pinned ? 'Unpin' : 'Pin'} ${escapeHtml(playlist.name)} ${pinned ? 'from Playlists' : 'to Playlists'}">${ICONS.pin}</button>
        </div>`;
}

/** A Playlists-hub tile: cover art (pinned playlists carry theirs), name,
 *  song count. Pure markup — the controller owns opening and click
 *  handling. */
export function playlistTile(playlist: LocalPlaylist): string {
  const image = playlist.source?.image
    ? `<img src="${escapeHtml(playlist.source.image)}" alt="" loading="lazy">`
    : ICONS.note;
  const count = playlist.tracks.length;
  const countLabel = count === 1 ? '1 song' : `${count} songs`;
  const pinned = Boolean(playlist.source);
  return `
        <button type="button" class="mp-playlist-tile${
          pinned ? ' is-pinned' : ''
        }" role="listitem" data-open-playlist="${escapeHtml(playlist.id)}" aria-label="Open playlist ${escapeHtml(playlist.name)}">
            <span class="mp-playlist-tile-art">${image}</span>
            <span class="mp-playlist-tile-name">${escapeHtml(playlist.name)}</span>
            <span class="mp-playlist-tile-sub">${pinned ? 'Pinned · ' : ''}${countLabel}</span>
        </button>`;
}

/** Queue rows: same shell + a remove button instead of the menu. */
export function queueRow(track: CatalogTrack, index: number): string {
  const artists = escapeHtml(trackArtistNames(track));
  const name = escapeHtml(track.name);
  return `
        <div class="sp-row" role="listitem" data-queue-index="${index}" data-track-id="${escapeHtml(track.id)}" data-track-uri="${escapeHtml(track.uri ?? '')}">
            <button type="button" class="sp-row-main" aria-label="Play ${name} by ${artists}">
                <span class="sp-row-art">${rowArt(track)}</span>
                <span class="sp-row-copy">
                    <span class="sp-row-name">${name}</span>
                    <span class="sp-row-sub">${artists}${explicitBadge(track)}</span>
                </span>
                ${eqMarkup('sp-row-eq')}
                <span class="sp-row-dur">${formatMs(track.duration_ms)}</span>
            </button>
            <button type="button" class="sp-row-like" data-like aria-pressed="false" title="Favorite" aria-label="Save ${name} to favorites">${ICONS.heart}</button>
            <button type="button" class="sp-row-remove" data-remove title="Remove from queue" aria-label="Remove ${name} from queue">${ICONS.remove}</button>
        </div>`;
}

/**
 * The row action menu's opening items — the playlists menu. "Save to
 * playlist" opens the picker (playlistPickerItems) inside the same shell;
 * the caller owns mounting, focus, and teardown.
 */
export function rowMenuItems(): string {
  return [
    `<button type="button" class="mp-row-menu-item" data-action="queue">${ICONS.queue}<span>Add to queue</span></button>`,
    `<button type="button" class="mp-row-menu-item" data-action="playlist-picker">${ICONS.playlist}<span>Save to playlist</span></button>`,
  ].join('');
}

export interface PlaylistPickerEntry {
  id: string;
  name: string;
  count: number;
  /** The track being saved is already in this playlist. */
  contains: boolean;
}

/**
 * The playlists menu's picker panel: every playlist (with a quiet check on
 * the ones already holding the track), then New playlist. The back row
 * returns to the opening items; Escape always closes the whole menu.
 */
export function playlistPickerItems(
  playlists: PlaylistPickerEntry[],
  options: { canCreate: boolean },
): string {
  const rows = playlists.map(
    (item) => `
        <button type="button" class="mp-row-menu-item${
          item.contains ? ' is-checked' : ''
        }" data-action="playlist-add" data-playlist-id="${escapeHtml(item.id)}">
            ${item.contains ? ICONS.check : ICONS.playlist}<span>${escapeHtml(item.name)}</span><span class="mp-row-menu-count">${item.count === 1 ? '1 song' : `${item.count} songs`}</span>
        </button>`,
  );
  return [
    `<div class="mp-row-menu-head">${ICONS.playlist}<span>Save to playlist</span></div>`,
    `<div class="mp-row-menu-scroll">${rows.join('')}${
      playlists.length === 0 ? '<div class="mp-row-menu-none">No playlists yet.</div>' : ''
    }</div>`,
    options.canCreate
      ? `<button type="button" class="mp-row-menu-item" data-action="playlist-new">${ICONS.plus}<span>New playlist</span></button>`
      : '',
  ].join('');
}
