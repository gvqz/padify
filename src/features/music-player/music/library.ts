/**
 * Local music library — the anonymous user's music, on their device.
 *
 * Everyone can use the player without an account, so they keep their own
 * tiny library locally (storage layer → IndexedDB + localStorage mirror):
 *
 *   • favorites — hearted tracks (full metadata snapshots, no API needed)
 *   • playlists — as many as the cap allows, created explicitly, renameable,
 *     removable; chart playlists pinned from Home carry their origin
 *     (playlist id + cover) so the pin survives and shows itself
 *
 * The scope is deliberately narrow (a bounded number of playlists, capped
 * sizes) so we stay a good citizen: no server calls, bounded storage, zero
 * rate limits.
 */

import { stateGet, stateSet } from '../../../storage';
import type { CatalogTrack } from '../types';

const LIBRARY_KEY = 'padify-music-library';
const DEFAULT_PLAYLIST_NAME = 'My Playlist';
const MAX_FAVORITES = 300;
const MAX_PLAYLIST_TRACKS = 300;
/** Bounded history of played songs & ambience so replay stays fast and local. */
export const MAX_RECENT = 200;
/** The whole library stays bounded: 12 playlists × 300 tracks of metadata
 *  snapshots is a few hundred KB of IndexedDB at the very worst. */
export const MAX_PLAYLISTS = 12;

export interface LocalPlaylist {
  id: string;
  name: string;
  tracks: CatalogTrack[];
  /** Chart playlists pinned from Home remember where they came from —
   *  the pin button on the card reads it, and the detail view offers an
   *  Unpin instead of the user-playlist actions. */
  source?: { playlistId: string; image: string | null };
}

/** The shape a pinned Home playlist arrives in (the client's PopularPlaylist
 *  satisfies it structurally — the library stays decoupled from the client). */
export interface PopularSnapshot {
  id: string;
  name: string;
  image: string | null;
  tracks: CatalogTrack[];
}

export interface LocalLibraryData {
  favorites: CatalogTrack[];
  playlists: LocalPlaylist[];
  recent?: CatalogTrack[];
}

export type PlaylistAddResult = 'added' | 'duplicate' | 'full' | 'missing';
export type PlaylistPinResult = 'pinned' | 'exists' | 'full';

function newPlaylistId(): string {
  try {
    return `pl-${crypto.randomUUID().slice(0, 8)}`;
  } catch {
    // Old webviews without crypto.randomUUID — any unique-enough string
    // works; ids only need to be unique within one device's library.
    return `pl-${Math.random().toString(36).slice(2, 10)}`;
  }
}

/**
 * Trims a track down to the fields the player actually renders so a
 * persisted library stays small (no link objects, no episode payloads…).
 */
export function snapshotTrack(track: CatalogTrack): CatalogTrack {
  return {
    id: track.id,
    uri: track.uri,
    name: track.name,
    artists: track.artists.map((artist) => ({ name: artist.name, uri: artist.uri ?? '' })),
    album: {
      id: track.album?.id ?? '',
      uri: track.album?.uri ?? '',
      name: track.album?.name ?? '',
      images: (track.album?.images ?? []).slice(0, 2).map((image) => ({
        url: image.url,
        height: image.height ?? null,
        width: image.width ?? null,
      })),
      artists: [],
    },
    duration_ms: track.duration_ms ?? 0,
    preview_url: track.preview_url ?? null,
    explicit: Boolean(track.explicit),
    is_playable: track.is_playable !== false,
    // Bundled ambience sounds keep their local stream through persistence.
    ...(track.local_url ? { local_url: track.local_url } : {}),
  };
}

function isTrackShape(value: unknown): value is CatalogTrack {
  if (!value || typeof value !== 'object') return false;
  const track = value as Record<string, unknown>;
  return typeof track.id === 'string' && typeof track.name === 'string';
}

function sanitizeTracks(value: unknown, cap: number): CatalogTrack[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isTrackShape)
    .map((track) => snapshotTrack(track))
    .slice(0, cap);
}

/** Rebuilds one persisted playlist — ids, names, sizes, and (for pinned
 *  ones) the origin — keeping only the fields the player renders. */
function sanitizePlaylist(value: unknown): LocalPlaylist | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const name = String(raw.name ?? DEFAULT_PLAYLIST_NAME).slice(0, 80);
  const tracks = sanitizeTracks(raw.tracks, MAX_PLAYLIST_TRACKS);
  const id = typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 40) : newPlaylistId();
  let source: LocalPlaylist['source'];
  if (raw.source && typeof raw.source === 'object') {
    const rawSource = raw.source as Record<string, unknown>;
    if (typeof rawSource.playlistId === 'string' && rawSource.playlistId) {
      source = {
        playlistId: rawSource.playlistId.slice(0, 80),
        image: typeof rawSource.image === 'string' ? rawSource.image : null,
      };
    }
  }
  return { id, name, tracks, ...(source ? { source } : {}) };
}

/** Storage accessors are injectable so unit tests can run without IDB. */
export type StateReader = (key: string) => string | null;
export type StateWriter = (key: string, value: string) => void;

export class LocalMusicLibrary {
  favorites: CatalogTrack[] = [];
  playlists: LocalPlaylist[] = [];
  recent: CatalogTrack[] = [];

  private readonly read: StateReader;
  private readonly write: StateWriter;

  constructor(read: StateReader = stateGet, write: StateWriter = stateSet) {
    this.read = read;
    this.write = write;
    this.load();
  }

  load(): void {
    try {
      const raw = this.read(LIBRARY_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<LocalLibraryData> & {
          playlist?: unknown; // the pre-Playlists payload: exactly one playlist
        };
        this.favorites = sanitizeTracks(parsed.favorites, MAX_FAVORITES);
        this.recent = sanitizeTracks(parsed.recent, MAX_RECENT);
        if (Array.isArray(parsed.playlists)) {
          this.playlists = parsed.playlists
            .map(sanitizePlaylist)
            .filter((item): item is LocalPlaylist => item !== null)
            .slice(0, MAX_PLAYLISTS);
        } else if (parsed.playlist) {
          // One-playlist era → the first entry of the new model. The user
          // never sees this happen; their tracks just keep existing.
          const migrated = sanitizePlaylist(parsed.playlist);
          this.playlists = migrated ? [migrated] : [];
        } else {
          this.playlists = [];
        }
        return;
      }
    } catch {
      /* corrupted JSON — start clean */
    }
    this.favorites = [];
    this.playlists = [];
    this.recent = [];
  }

  persist(): void {
    try {
      const data: LocalLibraryData = {
        favorites: this.favorites,
        playlists: this.playlists,
        recent: this.recent,
      };
      this.write(LIBRARY_KEY, JSON.stringify(data));
    } catch {
      /* storage unavailable — library lives for this page only */
    }
  }

  // ---- recent plays --------------------------------------------------------

  /** Records a played track at the front of Recently Played (deduplicated & capped). */
  recordPlay(track: CatalogTrack): void {
    if (!track || typeof track.id !== 'string' || !track.id) return;
    const snap = snapshotTrack(track);
    const existing = this.recent.findIndex((item) => item.id === snap.id);
    if (existing !== -1) this.recent.splice(existing, 1);
    this.recent.unshift(snap);
    if (this.recent.length > MAX_RECENT) this.recent.length = MAX_RECENT;
    this.persist();
  }

  removeRecent(trackId: string): void {
    const index = this.recent.findIndex((item) => item.id === trackId);
    if (index !== -1) {
      this.recent.splice(index, 1);
      this.persist();
    }
  }

  clearRecent(): void {
    if (this.recent.length === 0) return;
    this.recent = [];
    this.persist();
  }

  // ---- favorites -----------------------------------------------------------

  isFavorite(trackId: string): boolean {
    return this.favorites.some((track) => track.id === trackId);
  }

  /** Returns the new state (true = now a favorite). */
  toggleFavorite(track: CatalogTrack): boolean {
    const index = this.favorites.findIndex((item) => item.id === track.id);
    if (index === -1) {
      this.favorites.unshift(snapshotTrack(track));
      if (this.favorites.length > MAX_FAVORITES) this.favorites.pop();
      this.persist();
      return true;
    }
    this.favorites.splice(index, 1);
    this.persist();
    return false;
  }

  removeFavorite(trackId: string): void {
    const index = this.favorites.findIndex((item) => item.id === trackId);
    if (index !== -1) {
      this.favorites.splice(index, 1);
      this.persist();
    }
  }

  // ---- playlists ------------------------------------------------------------

  getPlaylist(id: string): LocalPlaylist | null {
    return this.playlists.find((item) => item.id === id) ?? null;
  }

  /** Creates an empty user playlist; null means the cap is reached. */
  createPlaylist(name: string): LocalPlaylist | null {
    if (this.playlists.length >= MAX_PLAYLISTS) return null;
    const playlist: LocalPlaylist = {
      id: newPlaylistId(),
      name: (name.trim() || DEFAULT_PLAYLIST_NAME).slice(0, 80),
      tracks: [],
    };
    this.playlists.push(playlist);
    this.persist();
    return playlist;
  }

  renamePlaylist(id: string, name: string): void {
    const playlist = this.getPlaylist(id);
    if (!playlist) return;
    playlist.name = (name.trim() || playlist.name).slice(0, 80);
    this.persist();
  }

  deletePlaylist(id: string): void {
    const index = this.playlists.findIndex((item) => item.id === id);
    if (index !== -1) {
      this.playlists.splice(index, 1);
      this.persist();
    }
  }

  addToPlaylist(id: string, track: CatalogTrack): PlaylistAddResult {
    const playlist = this.getPlaylist(id);
    if (!playlist) return 'missing';
    if (playlist.tracks.some((item) => item.id === track.id)) return 'duplicate';
    if (playlist.tracks.length >= MAX_PLAYLIST_TRACKS) return 'full';
    playlist.tracks.push(snapshotTrack(track));
    this.persist();
    return 'added';
  }

  removeFromPlaylist(id: string, index: number): void {
    const playlist = this.getPlaylist(id);
    if (!playlist) return;
    if (index < 0 || index >= playlist.tracks.length) return;
    playlist.tracks.splice(index, 1);
    this.persist();
  }

  /** Pins a Home editorial playlist into the library — a metadata snapshot,
   *  exactly like favorites: no server calls after the pin. */
  pinPopular(popular: PopularSnapshot): PlaylistPinResult {
    if (this.playlists.some((item) => item.source?.playlistId === popular.id)) return 'exists';
    if (this.playlists.length >= MAX_PLAYLISTS) return 'full';
    const playlist: LocalPlaylist = {
      id: newPlaylistId(),
      name: popular.name.slice(0, 80),
      tracks: sanitizeTracks(popular.tracks, MAX_PLAYLIST_TRACKS),
      source: { playlistId: popular.id, image: popular.image ?? null },
    };
    this.playlists.push(playlist);
    this.persist();
    return 'pinned';
  }

  isPinned(playlistId: string): boolean {
    return this.playlists.some((item) => item.source?.playlistId === playlistId);
  }
}
