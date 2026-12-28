import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The music sync cycle (src/cloud/sync.ts runMusicSyncCycle) must never
// apply a stale local snapshot. It used to export the local library BEFORE
// the GET and reuse it after the await: a heart or queue edit made while
// the GET (or the PUT) was in flight was merged against the pre-edit state,
// erased by applyState — which replaces the whole library — and the
// follow-up PUT persisted the erasure server-side. These tests drive the
// REAL cycle with the api seam held mid-flight by deferred promises.

vi.mock('./api', () => {
  class ApiErrorMock extends Error {
    constructor(
      readonly statusCode: number,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ApiError: ApiErrorMock,
    api: vi.fn(),
    apiRaw: vi.fn(async () => ({ ok: true, status: 201 })),
  };
});

vi.mock('../ui/toast', () => ({ showToast: vi.fn() }));

import type { TabManager, TabsSyncPayload } from '../tabs';
import type { MusicSyncBridge } from './sync';
import { SyncLedger } from '../sync/ledger';
import {
  emptyMusicSyncPayload,
  type MusicSyncPayload,
  type SyncTrack,
} from '../../shared/music-sync';

interface Call {
  method: string;
  path: string;
  body?: unknown;
}

/** A promise the test resolves by hand — the seam held mid-flight. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let calls: Call[];
let musicGet: ReturnType<typeof deferred<unknown>> | null = null;
let musicPut: ReturnType<typeof deferred<unknown>> | null = null;

const SESSION = { token: 'tok-1', userId: 'u1', email: 'a@b.test' };

async function freshSync() {
  const sync = await import('./sync');
  const { api } = await import('./api');
  const apiMock = vi.mocked(api);
  apiMock.mockImplementation(
    async (path: string, options: { method?: string; body?: unknown } = {}) => {
      const method = options.method ?? 'GET';
      calls.push({ method, path, body: options.body });
      if (path === '/api/me') {
        return { user: { id: SESSION.userId, email: SESSION.email } };
      }
      if (path.startsWith('/api/auth/')) {
        return { token: SESSION.token, user: { id: SESSION.userId, email: SESSION.email } };
      }
      if (path === '/api/music/sync' && method === 'GET') {
        return musicGet ? await musicGet.promise : { payload: emptyMusicSyncPayload() };
      }
      if (path === '/api/music/sync' && method === 'PUT') {
        // A stamping server answers the merged payload it now holds.
        return musicPut
          ? await musicPut.promise
          : { payload: (options.body as { payload: unknown }).payload };
      }
      if (path === '/api/notes' && method === 'PUT') {
        return { ok: true, rows: [] };
      }
      if (path.startsWith('/api/notes')) {
        return { v: 2, rows: [], order: [], cursor: 10 };
      }
      return {};
    },
  );
  return { sync, apiMock };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fakeManager(tabs: TabsSyncPayload['tabs'] = []) {
  const ledger = new SyncLedger();
  const manager = {
    syncLedger: ledger,
    onPersist: null as ((payload: TabsSyncPayload) => void) | null,
    exportForSync: () => ({ tabs, dirty: ledger.dirtyIds(), trashed: [] }) as TabsSyncPayload,
    saveActiveFromEditor: () => {},
    applyExternalMerge: () => {},
    applyExternalTrash: () => {},
    confirmPushed: (ids: string[]) => ledger.confirmPushed(ids),
    adoptPushedRows: () => {},
  };
  return manager as unknown as TabManager;
}

const track = (id: string): SyncTrack => ({
  id,
  uri: `spotify:track:${id}`,
  name: `Track ${id}`,
  artists: [{ name: 'Artist', uri: 'spotify:artist:1' }],
  album: { id: 'al1', uri: 'spotify:album:al1', name: 'Album', images: [], artists: [] },
  duration_ms: 200_000,
  preview_url: null,
  explicit: false,
  is_playable: true,
});

/** A library that hearted `ids`, each stamped at `at`. */
const withHearts = (ids: string[], at: number): MusicSyncPayload => ({
  ...emptyMusicSyncPayload(),
  favorites: ids.map(track),
  favoriteMeta: Object.fromEntries(ids.map((id) => [id, { updatedAt: at }])),
});

/** A fake bridge over one mutable payload — the real library's shape. */
function fakeBridge(initial: MusicSyncPayload) {
  let state = structuredClone(initial);
  return {
    exportState: () => structuredClone(state),
    applyState: (next: MusicSyncPayload) => {
      state = structuredClone(next);
    },
    heart: (id: string, at: number) => {
      const heart = withHearts([id], at);
      state.favorites.push(...heart.favorites);
      state.favoriteMeta[id] = { updatedAt: at };
    },
    ids: () => state.favorites.map((entry) => entry.id).sort(),
  };
}

const musicPuts = (): Call[] =>
  calls.filter((call) => call.method === 'PUT' && call.path === '/api/music/sync');

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  calls = [];
  musicGet = null;
  musicPut = null;
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(async () => {
  try {
    const { getCloudSync } = await import('./sync');
    getCloudSync().signOut();
  } catch {
    /* module state may already be torn down */
  }
});

describe('the music sync cycle never applies a stale local snapshot', () => {
  async function signedIn() {
    localStorage.setItem('padifySession', JSON.stringify(SESSION));
    const { sync } = await freshSync();
    await sync.initCloudSync(fakeManager());
    await settle();
    return sync;
  }

  it('a heart made while the GET was in flight survives the merge and is pushed', async () => {
    const sync = await signedIn();
    musicGet = deferred();
    const bridge = fakeBridge(withHearts(['R'], 20));
    sync.registerMusicSyncBridge(bridge as unknown as MusicSyncBridge); // the cycle starts; its GET hangs

    // Another device's heart arrives late; meanwhile THIS user hearts S.
    bridge.heart('S', 21);
    musicGet.resolve({ payload: withHearts(['R'], 10) });
    await settle();

    // The library keeps the heart made mid-flight beside the remote one…
    expect(bridge.ids()).toEqual(['R', 'S']);
    // …and the PUT carried it: nothing was erased server-side either.
    const payload = (musicPuts()[0]?.body as { payload: MusicSyncPayload }).payload;
    expect(payload.favorites.map((entry) => entry.id).sort()).toEqual(['R', 'S']);
  });

  it('a heart made while the PUT was in flight survives the server answer applied after it', async () => {
    const sync = await signedIn();
    const bridge = fakeBridge(withHearts(['R'], 20));
    musicPut = deferred();
    sync.registerMusicSyncBridge(bridge as unknown as MusicSyncBridge); // GET answers empty; the PUT hangs

    await settle();
    expect(musicPuts().length).toBe(1); // the heart is in flight to the server
    bridge.heart('T', 22); // the user keeps browsing the library

    // The server's answer carries a concurrent heart from another device.
    musicPut.resolve({ payload: withHearts(['R', 'U'], 23) });
    await settle();

    // The concurrent heart lands — and the mid-PUT heart is still here.
    expect(bridge.ids()).toEqual(['R', 'T', 'U']);
  });
});
