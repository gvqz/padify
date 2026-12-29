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
import {
  sanitizeSyncTrack,
  type MusicSyncPayload,
  type SyncFavoriteMeta,
  type SyncPlaylist,
  type SyncRecentEntry,
} from '../../../../shared/music-sync';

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
  updatedAt?: number;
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
  favoriteMeta?: Record<string, SyncFavoriteMeta>;
  playlistTombstones?: Record<string, number>;
  recentMeta?: Record<string, number>;
  recentClearedAt?: number;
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
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
      ? Math.round(raw.updatedAt)
      : undefined;
  return {
    id,
    name,
    tracks,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(source ? { source } : {}),
  };
}

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function copySafeRecord<T>(source: Record<string, unknown>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!FORBIDDEN_RECORD_KEYS.has(key)) {
      out[key] = value as T;
    }
  }
  return out;
}

/** Storage accessors are injectable so unit tests can run without IDB. */
export type StateReader = (key: string) => string | null;
export type StateWriter = (key: string, value: string) => void;

export class LocalMusicLibrary {
  favorites: CatalogTrack[] = [];
  playlists: LocalPlaylist[] = [];
  recent: CatalogTrack[] = [];

  private favoriteMeta: Record<string, SyncFavoriteMeta> = {};
  private playlistTombstones: Record<string, number> = {};
  private recentMeta: Record<string, number> = {};
  private recentClearedAt = 0;
  private onChange: (() => void) | null = null;

  private readonly read: StateReader;
  private readonly write: StateWriter;

  constructor(read: StateReader = stateGet, write: StateWriter = stateSet) {
    this.read = read;
    this.write = write;
    this.load();
  }

  /** Subscribes to local library mutations (never fired on applySyncState). */
  setOnChange(listener: (() => void) | null): void {
    this.onChange = listener;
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
        if (isPlainRecord(parsed.favoriteMeta)) {
          this.favoriteMeta = copySafeRecord(parsed.favoriteMeta);
        }
        if (isPlainRecord(parsed.playlistTombstones)) {
          this.playlistTombstones = copySafeRecord(parsed.playlistTombstones);
        }
        if (isPlainRecord(parsed.recentMeta)) {
          this.recentMeta = copySafeRecord(parsed.recentMeta);
        }
        if (
          typeof parsed.recentClearedAt === 'number' &&
          Number.isFinite(parsed.recentClearedAt) &&
          parsed.recentClearedAt > 0
        ) {
          this.recentClearedAt = Math.round(parsed.recentClearedAt);
        }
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
    this.favoriteMeta = {};
    this.playlistTombstones = {};
    this.recentMeta = {};
    this.recentClearedAt = 0;
  }

  persist(notify = true): void {
    try {
      const data: LocalLibraryData = {
        favorites: this.favorites,
        playlists: this.playlists,
        recent: this.recent,
        favoriteMeta: this.favoriteMeta,
        playlistTombstones: this.playlistTombstones,
        recentMeta: this.recentMeta,
        recentClearedAt: this.recentClearedAt,
      };
      this.write(LIBRARY_KEY, JSON.stringify(data));
    } catch {
      /* storage unavailable — library lives for this page only */
    }
    if (notify) this.onChange?.();
  }

  /** Exports the library slice for cloud sync (compact cover URLs + tombstones). */
  exportSyncState(): Pick<
    MusicSyncPayload,
    'favorites' | 'favoriteMeta' | 'playlists' | 'playlistTombstones' | 'recent' | 'recentClearedAt'
  > {
    const favorites = this.favorites
      .map((t) => sanitizeSyncTrack(t))
      .filter((t): t is NonNullable<typeof t> => t !== null);
    const favoriteMeta: Record<string, SyncFavoriteMeta> = { ...this.favoriteMeta };
    for (const fav of favorites) {
      if (!favoriteMeta[fav.id]) favoriteMeta[fav.id] = { updatedAt: 1 };
    }
    const playlists: SyncPlaylist[] = this.playlists.map((p) => ({
      id: p.id,
      name: p.name,
      tracks: p.tracks
        .map((t) => sanitizeSyncTrack(t))
        .filter((t): t is NonNullable<typeof t> => t !== null),
      updatedAt: p.updatedAt ?? 1,
      ...(p.source ? { source: p.source } : {}),
    }));
    const recent: SyncRecentEntry[] = this.recent
      .map((t, idx) => {
        const clean = sanitizeSyncTrack(t);
        if (!clean) return null;
        return { track: clean, playedAt: this.recentMeta[t.id] ?? Math.max(1, MAX_RECENT - idx) };
      })
      .filter((entry): entry is SyncRecentEntry => entry !== null);
    return {
      favorites,
      favoriteMeta,
      playlists,
      playlistTombstones: { ...this.playlistTombstones },
      recent,
      recentClearedAt: this.recentClearedAt,
    };
  }

  /** Applies a merged cloud sync payload locally without triggering onChange. */
  applySyncState(merged: MusicSyncPayload): void {
    this.favorites = sanitizeTracks(merged.favorites, MAX_FAVORITES);
    this.favoriteMeta = { ...merged.favoriteMeta };
    this.playlists = merged.playlists
      .map((p) => sanitizePlaylist(p))
      .filter((item): item is LocalPlaylist => item !== null)
      .slice(0, MAX_PLAYLISTS);
    this.playlistTombstones = { ...merged.playlistTombstones };
    this.recent = sanitizeTracks(
      merged.recent.map((entry) => entry.track),
      MAX_RECENT,
    );
    const nextRecentMeta: Record<string, number> = {};
    for (const entry of merged.recent) {
      if (entry.playedAt > 0) nextRecentMeta[entry.track.id] = entry.playedAt;
    }
    this.recentMeta = nextRecentMeta;
    this.recentClearedAt = merged.recentClearedAt;
    this.persist(false);
  }

  // ---- recent plays --------------------------------------------------------

  /** Records a played track at the front of Recently Played (deduplicated & capped). */
  recordPlay(track: CatalogTrack): void {
    if (!track || typeof track.id !== 'string' || !track.id) return;
    const snap = snapshotTrack(track);
    const existing = this.recent.findIndex((item) => item.id === snap.id);
    if (existing !== -1) this.recent.splice(existing, 1);
    this.recent.unshift(snap);
    this.recentMeta[snap.id] = Date.now();
    if (this.recent.length > MAX_RECENT) {
      const dropped = this.recent.splice(MAX_RECENT);
      for (const item of dropped) delete this.recentMeta[item.id];
    }
    this.persist();
  }

  removeRecent(trackId: string): void {
    const index = this.recent.findIndex((item) => item.id === trackId);
    if (index !== -1) {
      this.recent.splice(index, 1);
      delete this.recentMeta[trackId];
      this.persist();
    }
  }

  clearRecent(): void {
    if (this.recent.length === 0) return;
    this.recent = [];
    this.recentMeta = {};
    this.recentClearedAt = Date.now();
    this.persist();
  }

  // ---- favorites -----------------------------------------------------------

  isFavorite(trackId: string): boolean {
    return this.favorites.some((track) => track.id === trackId);
  }

  /** Returns the new state (true = now a favorite). */
  toggleFavorite(track: CatalogTrack): boolean {
    const now = Date.now();
    const index = this.favorites.findIndex((item) => item.id === track.id);
    if (index === -1) {
      this.favorites.unshift(snapshotTrack(track));
      this.favoriteMeta[track.id] = { updatedAt: now };
      if (this.favorites.length > MAX_FAVORITES) this.favorites.pop();
      this.persist();
      return true;
    }
    this.favorites.splice(index, 1);
    this.favoriteMeta[track.id] = { updatedAt: now, deleted: true };
    this.persist();
    return false;
  }

  removeFavorite(trackId: string): void {
    const index = this.favorites.findIndex((item) => item.id === trackId);
    if (index !== -1) {
      this.favorites.splice(index, 1);
      this.favoriteMeta[trackId] = { updatedAt: Date.now(), deleted: true };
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
      updatedAt: Date.now(),
    };
    this.playlists.push(playlist);
    this.persist();
    return playlist;
  }

  renamePlaylist(id: string, name: string): void {
    const playlist = this.getPlaylist(id);
    if (!playlist) return;
    playlist.name = (name.trim() || playlist.name).slice(0, 80);
    playlist.updatedAt = Date.now();
    this.persist();
  }

  deletePlaylist(id: string): void {
    const index = this.playlists.findIndex((item) => item.id === id);
    if (index !== -1) {
      this.playlists.splice(index, 1);
      this.playlistTombstones[id] = Date.now();
      this.persist();
    }
  }

  addToPlaylist(id: string, track: CatalogTrack): PlaylistAddResult {
    const playlist = this.getPlaylist(id);
    if (!playlist) return 'missing';
    if (playlist.tracks.some((item) => item.id === track.id)) return 'duplicate';
    if (playlist.tracks.length >= MAX_PLAYLIST_TRACKS) return 'full';
    playlist.tracks.push(snapshotTrack(track));
    playlist.updatedAt = Date.now();
    this.persist();
    return 'added';
  }

  removeFromPlaylist(id: string, index: number): void {
    const playlist = this.getPlaylist(id);
    if (!playlist) return;
    if (index < 0 || index >= playlist.tracks.length) return;
    playlist.tracks.splice(index, 1);
    playlist.updatedAt = Date.now();
    this.persist();
  }

  /** Reorders a track inside a user-created playlist (pinned playlists stay fixed). */
  reorderPlaylistTrack(id: string, fromIndex: number, toIndex: number): boolean {
    const playlist = this.getPlaylist(id);
    if (!playlist || playlist.source) return false;
    if (
      fromIndex < 0 ||
      fromIndex >= playlist.tracks.length ||
      toIndex < 0 ||
      toIndex >= playlist.tracks.length ||
      fromIndex === toIndex
    ) {
      return false;
    }
    const [moved] = playlist.tracks.splice(fromIndex, 1);
    playlist.tracks.splice(toIndex, 0, moved!);
    playlist.updatedAt = Date.now();
    this.persist();
    return true;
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
      updatedAt: Date.now(),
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
