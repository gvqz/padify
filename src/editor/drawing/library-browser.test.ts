/**
 * The native libraries browser's tests — the pure seams a unit test can
 * pin: the persistence round-trip (the "currently it doesn't work" fix),
 * the exact URLs the site's own script builds, the catalog filter/sort
 * grammar, the stats merge, the pack-payload parsing, and the install
 * flow's contract against a stubbed api (merge, no prompt, published).
 * The modal face itself is DOM wiring — the e2e suite's canvas specs
 * cover the island; this file pins the seams.
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import {
  buildLibraryFileUrl,
  buildLibraryPreviewUrl,
  filterCatalog,
  filterCatalogAdvanced,
  getLibraryEntryId,
  installLibraryPack,
  LIBRARY_STORAGE_KEY,
  loadStoredLibrary,
  mergeStats,
  parseLibraryPayload,
  readStoredLibrary,
  saveLibrary,
  sortCatalog,
  type CatalogEntry,
  type LibraryUpdater,
} from './library-browser';

const entry = (overrides: Partial<CatalogEntry> = {}): CatalogEntry => ({
  id: '6TGNPXCpuVy',
  name: 'R Icons',
  description: 'R and RStudio icons.',
  authors: [{ name: 'Jumping Rivers' }],
  source: 'jumpingrivers/r.excalidrawlib',
  preview: 'jumpingrivers/r.png',
  created: '2021-08-22',
  updated: '2021-08-22',
  version: 1,
  ...overrides,
});

describe('the persistence seam — the library survives reloads now', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('round-trips items under the one key both writers share', () => {
    const items = [{ id: 'a', elements: [{ type: 'rectangle' }] }];
    saveLibrary(items);
    expect(window.localStorage.getItem(LIBRARY_STORAGE_KEY)).toBe(
      JSON.stringify({ libraryItems: items }),
    );
    expect(readStoredLibrary()).toEqual({ libraryItems: items });
  });

  it('answers null when nothing was stored or the entry is corrupt', () => {
    expect(readStoredLibrary()).toBeNull();
    window.localStorage.setItem(LIBRARY_STORAGE_KEY, '{oops');
    expect(readStoredLibrary()).toBeNull();
    window.localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify({ nope: 1 }));
    expect(readStoredLibrary()).toBeNull();
  });

  it('rides the stored items into the vendor once, merge off, no prompt', async () => {
    const items = [{ id: 'a', elements: [{ type: 'rectangle' }] }];
    saveLibrary(items);
    const updateLibrary = vi.fn().mockResolvedValue([]);
    const api = { updateLibrary } as unknown as LibraryUpdater;
    await loadStoredLibrary(api);
    expect(updateLibrary).toHaveBeenCalledTimes(1);
    expect(updateLibrary.mock.calls[0]![0]).toMatchObject({
      merge: false,
      prompt: false,
      defaultStatus: 'published',
    });
  });

  it('touches nothing when storage is empty — no write on a fresh start', async () => {
    const updateLibrary = vi.fn();
    const api = { updateLibrary } as unknown as LibraryUpdater;
    await loadStoredLibrary(api);
    expect(updateLibrary).not.toHaveBeenCalled();
  });
});

describe('the catalog URLs — the exact site construction', () => {
  it('builds the exact file and preview URLs the site script builds', () => {
    expect(buildLibraryFileUrl('jumpingrivers/r.excalidrawlib')).toBe(
      'https://libraries.excalidraw.com/libraries/jumpingrivers/r.excalidrawlib',
    );
    expect(buildLibraryPreviewUrl('jumpingrivers/r.png')).toBe(
      'https://libraries.excalidraw.com/libraries/jumpingrivers/r.png',
    );
  });
});

describe('the catalog search and sort', () => {
  const entries = [
    entry({
      id: '1',
      name: 'R Icons',
      description: 'R and RStudio icons.',
      authors: [{ name: 'Jumping Rivers' }],
    }),
    entry({ id: '2', name: 'Azure', description: 'Azure cloud shapes', authors: [{ name: '7d' }] }),
    entry({
      id: '3',
      name: 'Cloud icons',
      description: 'AWS, GCP',
      authors: [{ name: 'Cloud Co' }],
    }),
  ];

  it('filters AND over whitespace-separated terms, case-folded', () => {
    expect(filterCatalog(entries, 'azure').map((e) => e.id)).toEqual(['2']);
    expect(filterCatalog(entries, 'icons cloud').map((e) => e.id)).toEqual(['3']);
    expect(filterCatalog(entries, 'jumping').map((e) => e.id)).toEqual(['1']);
    expect(filterCatalog(entries, '')).toHaveLength(3);
    expect(filterCatalog(entries, '   ')).toHaveLength(3);
  });

  it('sorts by downloads (the site default), statless packs last, ties by name', () => {
    const withStats = [
      entry({ id: 'a', name: 'Zeta' }),
      entry({ id: 'b', name: 'Alpha', downloads: { total: 5000, week: 10 } }),
      entry({ id: 'c', name: 'Beta', downloads: { total: 5000, week: 2 } }),
    ];
    expect(sortCatalog(withStats).map((e) => e.id)).toEqual(['b', 'c', 'a']);
  });

  it('merges the stats map onto the entries with the site own key derivation', () => {
    const list = [entry()];
    // "jumpingrivers/r.excalidrawlib" lowercases, bends the slash to a
    // dash and drops the suffix — the exact key stats.json answers with.
    mergeStats(list, { 'jumpingrivers-r': { total: 3558, week: 7 } });
    expect(list[0]!.downloads).toEqual({ total: 3558, week: 7 });
  });

  it('leaves entries without stats untouched', () => {
    const list = [entry()];
    mergeStats(list, {});
    expect(list[0]!.downloads).toBeUndefined();
  });

  it('derives stable entry IDs even for catalog packs missing id (falling back to source)', () => {
    expect(getLibraryEntryId(entry({ id: 'abc', source: 'x/y.excalidrawlib' }))).toBe('abc');
    expect(
      getLibraryEntryId(entry({ id: undefined, source: 'k8s/kubernetes.excalidrawlib' })),
    ).toBe('k8s/kubernetes.excalidrawlib');
    expect(getLibraryEntryId(entry({ id: '  ', source: 'aws/aws.excalidrawlib' }))).toBe(
      'aws/aws.excalidrawlib',
    );
  });

  it('searches itemNames and filters by category and installed status', () => {
    const cloudPack = entry({
      id: undefined,
      name: 'Infra Pack',
      description: 'Container orchestration diagrams',
      source: 'cncf/k8s.excalidrawlib',
      itemNames: ['Pod', 'Deployment', 'Ingress'],
    });
    const uiPack = entry({
      id: 'ui-1',
      name: 'Wireframe Kit',
      description: 'Mobile screens',
      source: 'ui/mobile.excalidrawlib',
      itemNames: ['Navbar', 'Modal'],
    });
    const catalog = [cloudPack, uiPack];

    expect(filterCatalog(catalog, 'ingress').map(getLibraryEntryId)).toEqual([
      'cncf/k8s.excalidrawlib',
    ]);
    expect(filterCatalogAdvanced(catalog, { category: 'cloud' }).map(getLibraryEntryId)).toEqual([
      'cncf/k8s.excalidrawlib',
    ]);
    expect(
      filterCatalogAdvanced(catalog, {
        status: 'installed',
        installedIds: new Set(['cncf/k8s.excalidrawlib']),
      }).map(getLibraryEntryId),
    ).toEqual(['cncf/k8s.excalidrawlib']);
  });

  it('supports trending, newest, updated, and name sort modes', () => {
    const a = entry({
      id: 'a',
      name: 'Beta',
      created: '2022-01-01',
      updated: '2024-01-01',
      downloads: { total: 100, week: 50 },
    });
    const b = entry({
      id: 'b',
      name: 'Alpha',
      created: '2024-01-01',
      updated: '2023-01-01',
      downloads: { total: 500, week: 5 },
    });
    expect(sortCatalog([a, b], 'popular').map((e) => e.id)).toEqual(['b', 'a']);
    expect(sortCatalog([a, b], 'trending').map((e) => e.id)).toEqual(['a', 'b']);
    expect(sortCatalog([a, b], 'newest').map((e) => e.id)).toEqual(['b', 'a']);
    expect(sortCatalog([a, b], 'updated').map((e) => e.id)).toEqual(['a', 'b']);
    expect(sortCatalog([a, b], 'name').map((e) => e.id)).toEqual(['b', 'a']);
  });
});

describe('the pack payload parser', () => {
  it('reads the current envelope and the legacy bare array', () => {
    const items = [{ id: 'x', elements: [] }];
    expect(parseLibraryPayload({ type: 'excalidrawlib', version: 2, libraryItems: items })).toEqual(
      items,
    );
    expect(parseLibraryPayload(items)).toEqual(items);
  });

  it('reads the legacy v1 envelope — the shape most catalog packs still ship', () => {
    // youritjang/software-architecture.excalidrawlib answers
    // {type:'excalidrawlib', version:1, library:[…]} — the vendor's own
    // loader accepts both keys (data/blob.ts parseLibraryJSON), so the
    // installer does too.
    const items = [{ status: 'published', elements: [{ type: 'rectangle' }] }];
    expect(parseLibraryPayload({ type: 'excalidrawlib', version: 1, library: items })).toEqual(
      items,
    );
  });

  it('answers null for neither shape — the honest install failure', () => {
    expect(parseLibraryPayload({ something: 'else' })).toBeNull();
    expect(parseLibraryPayload(null)).toBeNull();
    expect(parseLibraryPayload('a string')).toBeNull();
  });
});

describe('installLibraryPack — the one-press install contract', () => {
  it('fetches the pack, merges published, no prompt, and reports the count', async () => {
    const pack = { type: 'excalidrawlib', libraryItems: [{ id: 'x' }, { id: 'y' }] };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(pack),
    });
    vi.stubGlobal('fetch', fetchMock);
    const updateLibrary = vi.fn().mockResolvedValue([]);
    try {
      const count = await installLibraryPack(entry(), {
        updateLibrary,
      } as unknown as LibraryUpdater);
      expect(count).toBe(2);
      expect(fetchMock).toHaveBeenCalledWith(
        'https://libraries.excalidraw.com/libraries/jumpingrivers/r.excalidrawlib',
      );
      expect(updateLibrary.mock.calls[0]![0]).toMatchObject({
        merge: true,
        prompt: false,
        defaultStatus: 'published',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('throws the server word on a failed pack fetch — no silent success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }));
    try {
      await expect(
        installLibraryPack(entry(), { updateLibrary: vi.fn() } as unknown as LibraryUpdater),
      ).rejects.toThrow('The pack answered 404');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
