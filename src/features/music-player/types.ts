/**
 * Track metadata for the free (no-login) music path.
 *
 * The Padify API's /api/music/search returns track metadata from the
 * server's catalog (the iTunes Search API, or YouTube results mapped into
 * the same shape) — so the free player renders one row component for the
 * data it gets. These types describe exactly the fields the player uses;
 * nothing here talks to the catalog providers from the browser.
 */

export interface CatalogImage {
  url: string;
  height: number | null;
  width: number | null;
}

export interface CatalogArtistRef {
  name: string;
  uri: string;
}

export interface CatalogAlbum {
  id: string;
  uri: string;
  name: string;
  images: CatalogImage[];
  release_date?: string;
  total_tracks?: number;
  artists: CatalogArtistRef[];
}

export interface CatalogTrack {
  id: string;
  uri: string;
  name: string;
  artists: CatalogArtistRef[];
  album: CatalogAlbum;
  duration_ms: number;
  preview_url: string | null;
  explicit?: boolean;
  /** Catalog flags that ride along in persisted snapshots. */
  is_local?: boolean;
  is_playable?: boolean;
  /**
   * A bundled audio file this track plays from directly (the ambience
   * sounds). Present → the engine skips stream resolution entirely; the
   * URL is app-relative and served with the app itself.
   */
  local_url?: string;
}
