/**
 * Shared music cloud-sync contract, sanitizers, and conflict-free merge.
 *
 * Used identically by the browser sync bridge (src/cloud/sync.ts +
 * src/features/music-player/music/*) and the API route handlers
 * (server/music-sync.ts). Pure, zero DOM/runtime dependencies.
 *
 * Design rules:
 *  • Bounded everywhere — favorites (≤ 300), playlists (≤ 12 × 300 tracks),
 *    recent plays (≤ 200), taste stats (≤ 400). One compact cover URL per
 *    track keeps typical libraries well under 150 KB.
 *  • Tombstones preserve deletions across devices — un-hearting a track,
 *    deleting a playlist, or clearing Recently Played never resurrects from
 *    a stale device.
 *  • Taste counters merge monotonically (element-wise max), and the
 *    ephemeral per-boot `session` vector is deliberately never synced.
 */

export const MUSIC_SYNC_VERSION = 1;
export const MAX_SYNC_FAVORITES = 300;
export const MAX_SYNC_FAV_META = 600;
export const MAX_SYNC_PLAYLISTS = 12;
export const MAX_SYNC_PLAYLIST_TRACKS = 300;
export const MAX_SYNC_PLAYLIST_TOMBSTONES = 100;
export const MAX_SYNC_RECENT = 200;
export const MAX_SYNC_TASTE_STATS = 400;
export const MAX_MUSIC_SYNC_BYTES = 1_500_000;

export interface SyncTrackImage {
  url: string;
  height?: number | null;
  width?: number | null;
}

export interface SyncTrack {
  id: string;
  uri: string;
  name: string;
  artists: { name: string; uri: string }[];
  album: {
    id: string;
    uri: string;
    name: string;
    images: SyncTrackImage[];
    artists: { name: string; uri: string }[];
  };
  duration_ms: number;
  preview_url: string | null;
  explicit: boolean;
  is_playable: boolean;
  local_url?: string;
}

export interface SyncFavoriteMeta {
  updatedAt: number;
  deleted?: boolean;
}

export interface SyncPlaylist {
  id: string;
  name: string;
  tracks: SyncTrack[];
  updatedAt: number;
  source?: { playlistId: string; image: string | null };
}

export interface SyncRecentEntry {
  track: SyncTrack;
  playedAt: number;
}

export interface SyncSongStat {
  title: string;
  artist: string;
  plays: number;
  finishes: number;
  skips: number;
  lastStartedAt: number;
  lastFinishedAt: number;
  lastSkippedAt: number;
  hourBuckets: number[];
}

export interface MusicSyncPayload {
  v: 1;
  favorites: SyncTrack[];
  favoriteMeta: Record<string, SyncFavoriteMeta>;
  playlists: SyncPlaylist[];
  playlistTombstones: Record<string, number>;
  recent: SyncRecentEntry[];
  recentClearedAt: number;
  taste: Record<string, SyncSongStat>;
}

export function emptyMusicSyncPayload(): MusicSyncPayload {
  return {
    v: 1,
    favorites: [],
    favoriteMeta: {},
    playlists: [],
    playlistTombstones: {},
    recent: [],
    recentClearedAt: 0,
    taste: {},
  };
}

function clampTs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(1e15, Math.round(value));
}

function clampCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(1e6, Math.round(value));
}

function clampStr(value: unknown, maxLen: number): string {
  return typeof value === 'string' ? value.slice(0, maxLen) : '';
}

function safeMediaUrl(value: unknown, maxLen = 600): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, maxLen);
  if (!trimmed) return null;
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
    } catch {
      return null;
    }
  }
  return null;
}

/** Rejects dangerous prototype keys when building plain records from untrusted JSON. */
function isSafeRecordKey(key: string): boolean {
  return key.length > 0 && key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

export function sanitizeSyncTrack(raw: unknown): SyncTrack | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  const id = clampStr(t.id, 128).trim();
  const name = clampStr(t.name, 200);
  if (!id || !name) return null;
  const uri = clampStr(t.uri, 200);
  const rawArtists = Array.isArray(t.artists) ? t.artists : [];
  const artists = rawArtists
    .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === 'object')
    .slice(0, 8)
    .map((a) => ({
      name: clampStr(a.name, 120),
      uri: safeMediaUrl(a.uri, 300) ?? clampStr(a.uri, 120),
    }))
    .filter((a) => a.name.length > 0);

  const rawAlbum = (t.album && typeof t.album === 'object' ? t.album : {}) as Record<
    string,
    unknown
  >;
  const rawImages = Array.isArray(rawAlbum.images) ? rawAlbum.images : [];
  const images: SyncTrackImage[] = [];
  for (const img of rawImages) {
    if (!img || typeof img !== 'object') continue;
    const url = safeMediaUrl((img as Record<string, unknown>).url);
    if (url) {
      // Keep only the single best image URL to keep synced payloads compact.
      images.push({ url });
      break;
    }
  }

  const rawLocal = typeof t.local_url === 'string' ? t.local_url.trim().slice(0, 120) : '';
  const localUrl =
    rawLocal && /^[A-Za-z0-9_./-]+$/.test(rawLocal) && !rawLocal.includes('..')
      ? rawLocal
      : undefined;

  return {
    id,
    uri,
    name,
    artists,
    album: {
      id: clampStr(rawAlbum.id, 128),
      uri: clampStr(rawAlbum.uri, 200),
      name: clampStr(rawAlbum.name, 200),
      images,
      artists: [],
    },
    duration_ms:
      typeof t.duration_ms === 'number' && Number.isFinite(t.duration_ms) && t.duration_ms >= 0
        ? Math.min(86_400_000, Math.round(t.duration_ms))
        : 0,
    preview_url: safeMediaUrl(t.preview_url),
    explicit: Boolean(t.explicit),
    is_playable: t.is_playable !== false,
    ...(localUrl ? { local_url: localUrl } : {}),
  };
}

function sanitizeSyncPlaylist(raw: unknown): SyncPlaylist | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  const id = clampStr(p.id, 64).trim();
  if (!id || !isSafeRecordKey(id)) return null;
  const name = clampStr(p.name, 80).trim() || 'My Playlist';
  const rawTracks = Array.isArray(p.tracks) ? p.tracks : [];
  const tracks: SyncTrack[] = [];
  const seenIds = new Set<string>();
  for (const item of rawTracks) {
    const clean = sanitizeSyncTrack(item);
    if (!clean || seenIds.has(clean.id)) continue;
    seenIds.add(clean.id);
    tracks.push(clean);
    if (tracks.length >= MAX_SYNC_PLAYLIST_TRACKS) break;
  }
  let source: SyncPlaylist['source'];
  if (p.source && typeof p.source === 'object') {
    const s = p.source as Record<string, unknown>;
    const playlistId = clampStr(s.playlistId, 80).trim();
    if (playlistId) {
      source = {
        playlistId,
        image: safeMediaUrl(s.image),
      };
    }
  }
  return {
    id,
    name,
    tracks,
    updatedAt: clampTs(p.updatedAt),
    ...(source ? { source } : {}),
  };
}

function sanitizeSyncStat(raw: unknown): SyncSongStat | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  const plays = clampCount(s.plays);
  const finishes = clampCount(s.finishes);
  const skips = clampCount(s.skips);
  if (plays === 0 && finishes === 0 && skips === 0) return null;
  const rawBuckets = Array.isArray(s.hourBuckets) ? s.hourBuckets : [];
  const hourBuckets = new Array<number>(24).fill(0).map((_, i) => clampCount(rawBuckets[i]));
  return {
    title: clampStr(s.title, 200),
    artist: clampStr(s.artist, 300),
    plays,
    finishes,
    skips,
    lastStartedAt: clampTs(s.lastStartedAt),
    lastFinishedAt: clampTs(s.lastFinishedAt),
    lastSkippedAt: clampTs(s.lastSkippedAt),
    hourBuckets,
  };
}

/** Validates and clamps an untrusted sync payload into a safe `MusicSyncPayload`. */
export function sanitizeMusicSyncPayload(raw: unknown): MusicSyncPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const favorites: SyncTrack[] = [];
  const seenFavs = new Set<string>();
  if (Array.isArray(obj.favorites)) {
    for (const item of obj.favorites) {
      const clean = sanitizeSyncTrack(item);
      if (!clean || seenFavs.has(clean.id)) continue;
      seenFavs.add(clean.id);
      favorites.push(clean);
      if (favorites.length >= MAX_SYNC_FAVORITES) break;
    }
  }

  const favoriteMeta: Record<string, SyncFavoriteMeta> = {};
  if (
    obj.favoriteMeta &&
    typeof obj.favoriteMeta === 'object' &&
    !Array.isArray(obj.favoriteMeta)
  ) {
    const entries = Object.entries(obj.favoriteMeta as Record<string, unknown>)
      .filter(([k, v]) => isSafeRecordKey(k) && k.length <= 128 && v && typeof v === 'object')
      .map(([k, v]) => {
        const meta = v as Record<string, unknown>;
        return [
          k,
          {
            updatedAt: clampTs(meta.updatedAt),
            ...(meta.deleted ? { deleted: true } : {}),
          },
        ] as const;
      })
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, MAX_SYNC_FAV_META);
    for (const [k, meta] of entries) favoriteMeta[k] = meta;
  }

  const playlists: SyncPlaylist[] = [];
  const seenPlaylists = new Set<string>();
  if (Array.isArray(obj.playlists)) {
    for (const item of obj.playlists) {
      const clean = sanitizeSyncPlaylist(item);
      if (!clean || seenPlaylists.has(clean.id)) continue;
      seenPlaylists.add(clean.id);
      playlists.push(clean);
      if (playlists.length >= MAX_SYNC_PLAYLISTS) break;
    }
  }

  const playlistTombstones: Record<string, number> = {};
  if (
    obj.playlistTombstones &&
    typeof obj.playlistTombstones === 'object' &&
    !Array.isArray(obj.playlistTombstones)
  ) {
    const entries = Object.entries(obj.playlistTombstones as Record<string, unknown>)
      .filter(([k]) => isSafeRecordKey(k) && k.length <= 64)
      .map(([k, v]) => [k, clampTs(v)] as const)
      .filter(([, ts]) => ts > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_SYNC_PLAYLIST_TOMBSTONES);
    for (const [k, ts] of entries) playlistTombstones[k] = ts;
  }

  const recent: SyncRecentEntry[] = [];
  const seenRecent = new Set<string>();
  if (Array.isArray(obj.recent)) {
    for (const item of obj.recent) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      const clean = sanitizeSyncTrack(entry.track ?? entry);
      if (!clean || seenRecent.has(clean.id)) continue;
      seenRecent.add(clean.id);
      recent.push({ track: clean, playedAt: clampTs(entry.playedAt) });
      if (recent.length >= MAX_SYNC_RECENT) break;
    }
  }
  recent.sort((a, b) => b.playedAt - a.playedAt);

  const recentClearedAt = clampTs(obj.recentClearedAt);

  const taste: Record<string, SyncSongStat> = {};
  if (obj.taste && typeof obj.taste === 'object' && !Array.isArray(obj.taste)) {
    const entries = Object.entries(obj.taste as Record<string, unknown>)
      .filter(([k]) => isSafeRecordKey(k) && k.length <= 400)
      .map(([k, v]) => [k, sanitizeSyncStat(v)] as const)
      .filter((pair): pair is readonly [string, SyncSongStat] => pair[1] !== null)
      .sort(
        (a, b) =>
          Math.max(b[1].lastStartedAt, b[1].lastFinishedAt, b[1].lastSkippedAt) -
          Math.max(a[1].lastStartedAt, a[1].lastFinishedAt, a[1].lastSkippedAt),
      )
      .slice(0, MAX_SYNC_TASTE_STATS);
    for (const [k, stat] of entries) taste[k] = stat;
  }

  return {
    v: 1,
    favorites,
    favoriteMeta,
    playlists,
    playlistTombstones,
    recent,
    recentClearedAt,
    taste,
  };
}

/** Deterministic, conflict-free merge of two `MusicSyncPayload` snapshots. */
export function mergeMusicSyncPayloads(
  local: MusicSyncPayload,
  remote: MusicSyncPayload,
): MusicSyncPayload {
  // 1. Favorites — latest updatedAt wins; ties favor deletion (tombstone).
  const favTrackById = new Map<string, SyncTrack>();
  for (const t of remote.favorites) favTrackById.set(t.id, t);
  for (const t of local.favorites) {
    if (!favTrackById.has(t.id)) favTrackById.set(t.id, t);
  }
  const allFavIds = new Set<string>([
    ...local.favorites.map((t) => t.id),
    ...remote.favorites.map((t) => t.id),
    ...Object.keys(local.favoriteMeta),
    ...Object.keys(remote.favoriteMeta),
  ]);
  const mergedMetaEntries: Array<[string, SyncFavoriteMeta]> = [];
  const liveFavs: Array<{ track: SyncTrack; updatedAt: number }> = [];
  for (const id of allFavIds) {
    if (!isSafeRecordKey(id)) continue;
    const lm = local.favoriteMeta[id];
    const rm = remote.favoriteMeta[id];
    const lInList = local.favorites.some((t) => t.id === id);
    const rInList = remote.favorites.some((t) => t.id === id);
    const lMeta: SyncFavoriteMeta = lm ?? {
      updatedAt: lInList ? 1 : 0,
      ...(lInList ? {} : { deleted: true }),
    };
    const rMeta: SyncFavoriteMeta = rm ?? {
      updatedAt: rInList ? 1 : 0,
      ...(rInList ? {} : { deleted: true }),
    };

    let winner: SyncFavoriteMeta;
    if (lMeta.updatedAt > rMeta.updatedAt) {
      winner = lMeta;
    } else if (rMeta.updatedAt > lMeta.updatedAt) {
      winner = rMeta;
    } else {
      // Equal timestamps: tombstone wins so un-hearts stick reliably.
      winner =
        lMeta.deleted || rMeta.deleted ? { updatedAt: lMeta.updatedAt, deleted: true } : lMeta;
    }
    mergedMetaEntries.push([id, winner]);
    if (!winner.deleted) {
      const track = favTrackById.get(id);
      if (track) liveFavs.push({ track, updatedAt: winner.updatedAt });
    }
  }
  liveFavs.sort((a, b) => b.updatedAt - a.updatedAt);
  const favorites = liveFavs.slice(0, MAX_SYNC_FAVORITES).map((entry) => entry.track);
  mergedMetaEntries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const favoriteMeta: Record<string, SyncFavoriteMeta> = {};
  for (const [id, meta] of mergedMetaEntries.slice(0, MAX_SYNC_FAV_META)) {
    favoriteMeta[id] = meta;
  }

  // 2. Playlists — merge tombstones and pick newer updatedAt per playlist id.
  const allTombIds = new Set([
    ...Object.keys(local.playlistTombstones),
    ...Object.keys(remote.playlistTombstones),
  ]);
  const rawTombstones: Array<[string, number]> = [];
  const tombMap = new Map<string, number>();
  for (const id of allTombIds) {
    if (!isSafeRecordKey(id)) continue;
    const ts = Math.max(local.playlistTombstones[id] ?? 0, remote.playlistTombstones[id] ?? 0);
    if (ts > 0) {
      tombMap.set(id, ts);
      rawTombstones.push([id, ts]);
    }
  }
  const playlistById = new Map<string, SyncPlaylist>();
  for (const p of [...local.playlists, ...remote.playlists]) {
    if (!isSafeRecordKey(p.id)) continue;
    const existing = playlistById.get(p.id);
    if (!existing || p.updatedAt > existing.updatedAt) {
      playlistById.set(p.id, p);
    }
  }
  const playlists = [...playlistById.values()]
    .filter(
      (p) =>
        (tombMap.get(p.id) ?? 0) < p.updatedAt ||
        ((tombMap.get(p.id) ?? 0) === 0 && p.updatedAt === 0),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_SYNC_PLAYLISTS);
  rawTombstones.sort((a, b) => b[1] - a[1]);
  const playlistTombstones: Record<string, number> = {};
  for (const [id, ts] of rawTombstones.slice(0, MAX_SYNC_PLAYLIST_TOMBSTONES)) {
    playlistTombstones[id] = ts;
  }

  // 3. Recently Played — union newest-first, respecting recentClearedAt.
  const recentClearedAt = Math.max(local.recentClearedAt, remote.recentClearedAt);
  const recentMap = new Map<string, SyncRecentEntry>();
  for (const entry of [...local.recent, ...remote.recent]) {
    if (entry.playedAt <= recentClearedAt && recentClearedAt > 0) continue;
    const existing = recentMap.get(entry.track.id);
    if (!existing || entry.playedAt > existing.playedAt) {
      recentMap.set(entry.track.id, entry);
    }
  }
  const recent = [...recentMap.values()]
    .sort((a, b) => b.playedAt - a.playedAt)
    .slice(0, MAX_SYNC_RECENT);

  // 4. Taste stats — monotonic element-wise max (never clobbers plays/finishes/skips).
  const tasteKeys = new Set([...Object.keys(local.taste), ...Object.keys(remote.taste)]);
  const mergedTasteEntries: Array<[string, SyncSongStat]> = [];
  for (const key of tasteKeys) {
    if (!isSafeRecordKey(key)) continue;
    const ls = local.taste[key];
    const rs = remote.taste[key];
    if (ls && !rs) {
      mergedTasteEntries.push([key, ls]);
    } else if (!ls && rs) {
      mergedTasteEntries.push([key, rs]);
    } else if (ls && rs) {
      mergedTasteEntries.push([
        key,
        {
          title: ls.title || rs.title,
          artist: ls.artist || rs.artist,
          plays: Math.max(ls.plays, rs.plays),
          finishes: Math.max(ls.finishes, rs.finishes),
          skips: Math.max(ls.skips, rs.skips),
          lastStartedAt: Math.max(ls.lastStartedAt, rs.lastStartedAt),
          lastFinishedAt: Math.max(ls.lastFinishedAt, rs.lastFinishedAt),
          lastSkippedAt: Math.max(ls.lastSkippedAt, rs.lastSkippedAt),
          hourBuckets: new Array<number>(24)
            .fill(0)
            .map((_, i) => Math.max(ls.hourBuckets[i] ?? 0, rs.hourBuckets[i] ?? 0)),
        },
      ]);
    }
  }
  mergedTasteEntries.sort(
    (a, b) =>
      Math.max(b[1].lastStartedAt, b[1].lastFinishedAt, b[1].lastSkippedAt) -
      Math.max(a[1].lastStartedAt, a[1].lastFinishedAt, a[1].lastSkippedAt),
  );
  const taste: Record<string, SyncSongStat> = {};
  for (const [k, stat] of mergedTasteEntries.slice(0, MAX_SYNC_TASTE_STATS)) {
    taste[k] = stat;
  }

  return {
    v: 1,
    favorites,
    favoriteMeta,
    playlists,
    playlistTombstones,
    recent,
    recentClearedAt,
    taste,
  };
}
