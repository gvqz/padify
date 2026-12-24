/**
 * Pure HTML builders for the music player's rows, cards and menus.
 *
 * No DOM queries, no event listeners, no controller references — the
 * builders take plain track/playlist data and return escaped HTML strings.
 * Every track row shares one layout: artwork, title/artist, trailing
 * action buttons on hover/focus, and a fixed-width duration/eq column on
 * the far right so playing or hovering never shifts alignment.
 */

import type { CatalogTrack } from './types';
import type { PopularPlaylist } from './music/client';
import type { LocalPlaylist } from './music/library';
import { eqMarkup, ICONS } from './markup';
import { ambientIconFor, type AmbientSound } from './ambient';
import { formatTrackDuration, trackArtistNames, pickImage, escapeHtml } from './helpers';

/** Row art: catalog artwork, an ambience icon, or the note fallback. */
function rowArt(track: CatalogTrack): string {
  const art = pickImage(track.album?.images, 2) ?? pickImage(track.album?.images, 0);
  if (art) return `<img src="${escapeHtml(art)}" alt="" loading="lazy">`;
  const ambient = ambientIconFor(track);
  if (ambient) return ambient;
  return ICONS.note;
}

const explicitBadge = (track: CatalogTrack): string => (track.explicit ? ' · E' : '');

export interface TrackRowOptions {
  /** 1-based track number displayed on numbered chart/playlist views. */
  index?: number;
  /** Optional inline remove action attribute suffix (e.g. "recent" or "playlist"). */
  removeKind?: 'recent' | 'playlist';
  /** Original index inside the underlying playlist/list (used when filtered). */
  sourceIndex?: number;
  /** Enables drag-to-reorder affordance (used on queue & user playlist rows). */
  draggable?: boolean;
}

/** A track row in any list: play area, enqueue, ⋯ menu, optional remove, heart, and fixed-width duration/eq trail. */
export function trackRow(
  track: CatalogTrack,
  queueId: string,
  options: TrackRowOptions = {},
): string {
  const artists = escapeHtml(trackArtistNames(track));
  const name = escapeHtml(track.name);
  const trackId = escapeHtml(track.id);
  const trackUri = escapeHtml(track.uri ?? '');
  const durationLabel = formatTrackDuration(track.duration_ms);
  const unknownDur = durationLabel === '--:--';
  const numMarkup =
    typeof options.index === 'number'
      ? `<span class="sp-row-num" aria-hidden="true">${String(options.index).padStart(2, '0')}</span>`
      : '';
  const sourceIndexAttr =
    typeof options.sourceIndex === 'number' ? ` data-source-index="${options.sourceIndex}"` : '';
  const dragAttr = options.draggable ? ' draggable="true"' : '';
  const dragClass = options.draggable ? ' is-draggable' : '';
  const removeBtn = options.removeKind
    ? `<button type="button" class="sp-row-remove" data-${options.removeKind}-remove title="${
        options.removeKind === 'recent' ? 'Remove from recently played' : 'Remove from playlist'
      }" aria-label="Remove ${name} from ${
        options.removeKind === 'recent' ? 'recently played' : 'playlist'
      }">${ICONS.remove}</button>`
    : '';
  return `
        <div class="sp-row${unknownDur ? ' is-unknown-dur' : ''}${dragClass}"${dragAttr} role="listitem" data-queue-id="${escapeHtml(queueId)}" data-track-id="${trackId}" data-track-uri="${trackUri}"${sourceIndexAttr}>
            <button type="button" class="sp-row-main" aria-label="Play ${name} by ${artists}">
                ${numMarkup}
                <span class="sp-row-art">${rowArt(track)}</span>
                <span class="sp-row-copy">
                    <span class="sp-row-name">${name}</span>
                    <span class="sp-row-sub">${artists}${explicitBadge(track)}</span>
                </span>
            </button>
            <span class="sp-row-actions">
                <button type="button" class="sp-row-queue" data-queue-add title="Add to queue" aria-label="Add ${name} to queue">${ICONS.plus}</button>
                <button type="button" class="sp-row-menu" data-menu aria-haspopup="true" aria-expanded="false" title="More options" aria-label="More options for ${name}">${ICONS.dots}</button>
                ${removeBtn}
                <button type="button" class="sp-row-like" data-like aria-pressed="false" title="Favorite" aria-label="Save ${name} to favorites">${ICONS.heart}</button>
            </span>
            <span class="sp-row-trail">
                ${eqMarkup('sp-row-eq')}
                <span class="sp-row-dur">${durationLabel}</span>
            </span>
        </div>`;
}

/** A Home playlist card: cover art, name, and a clean footer row with song
 *  count and the pin toggle — never overlapping faces on the artwork. */
export function playlistCard(playlist: PopularPlaylist, pinned: boolean): string {
  const image = playlist.image ? `<img src="${escapeHtml(playlist.image)}" alt="">` : ICONS.note;
  const count = playlist.tracks.length;
  const countLabel = count === 1 ? '1 song' : `${count} songs`;
  const region = playlist.id.toUpperCase();
  return `
        <div class="mp-popular-card-wrap" role="listitem">
            <button type="button" class="mp-popular-card" data-playlist-id="${escapeHtml(playlist.id)}" aria-pressed="false">
                <span class="mp-popular-card-art">
                    ${image}
                    <span class="mp-popular-card-region" aria-hidden="true">${escapeHtml(region)}</span>
                </span>
                <span class="mp-popular-card-name">${escapeHtml(playlist.name)}</span>
                <span class="mp-popular-card-sub">${countLabel}</span>
            </button>
            <button type="button" class="mp-popular-card-pin${pinned ? ' is-pinned' : ''}" data-pin-playlist="${escapeHtml(playlist.id)}" aria-pressed="${pinned}" title="${pinned ? 'Unpin from Playlists' : 'Pin to Playlists'}" aria-label="${pinned ? 'Unpin' : 'Pin'} ${escapeHtml(playlist.name)} ${pinned ? 'from Playlists' : 'to Playlists'}">${ICONS.pin}</button>
        </div>`;
}

/** Quick-launch ambience tile on the redesigned Home view. */
export function homeAmbienceTile(sound: AmbientSound): string {
  const trackId = `ambient:${sound.key}`;
  const trackUri = `padify:ambient:${sound.key}`;
  return `
        <button type="button" class="mp-ambience-tile" role="listitem" data-ambient-key="${escapeHtml(sound.key)}" data-track-id="${escapeHtml(trackId)}" data-track-uri="${escapeHtml(trackUri)}" aria-label="Play ${escapeHtml(sound.name)} ambience">
            <span class="mp-ambience-tile-icon">${sound.icon}</span>
            <span class="mp-ambience-tile-copy">
                <span class="mp-ambience-tile-name">${escapeHtml(sound.name)}</span>
                <span class="mp-ambience-tile-dur">${formatTrackDuration(sound.durationMs)}</span>
            </span>
            ${eqMarkup('mp-ambience-tile-eq')}
        </button>`;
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
export function queueRow(track: CatalogTrack, index: number, draggable = false): string {
  const dragAttr = draggable ? ' draggable="true"' : '';
  const dragClass = draggable ? ' is-draggable' : '';
  const artists = escapeHtml(trackArtistNames(track));
  const name = escapeHtml(track.name);
  const durationLabel = formatTrackDuration(track.duration_ms);
  const unknownDur = durationLabel === '--:--';
  return `
        <div class="sp-row${unknownDur ? ' is-unknown-dur' : ''}${dragClass}"${dragAttr} role="listitem" data-queue-index="${index}" data-track-id="${escapeHtml(track.id)}" data-track-uri="${escapeHtml(track.uri ?? '')}">
            <button type="button" class="sp-row-main" aria-label="Play ${name} by ${artists}">
                <span class="sp-row-art">${rowArt(track)}</span>
                <span class="sp-row-copy">
                    <span class="sp-row-name">${name}</span>
                    <span class="sp-row-sub">${artists}${explicitBadge(track)}</span>
                </span>
            </button>
            <span class="sp-row-actions">
                <button type="button" class="sp-row-remove" data-remove title="Remove from queue" aria-label="Remove ${name} from queue">${ICONS.remove}</button>
                <button type="button" class="sp-row-like" data-like aria-pressed="false" title="Favorite" aria-label="Save ${name} to favorites">${ICONS.heart}</button>
            </span>
            <span class="sp-row-trail">
                ${eqMarkup('sp-row-eq')}
                <span class="sp-row-dur">${durationLabel}</span>
            </span>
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
