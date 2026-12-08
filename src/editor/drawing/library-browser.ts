/**
 * The native libraries browser — libraries.excalidraw.com, INSIDE Padify.
 *
 * THE OWNER'S BRIEF: "I don't like the user needing to go to an external
 * site just to get libraries — we want to integrate that entire
 * libraries.excalidraw.com site into a native padify interface directly
 * within the site" and "make it so you cannot save the same element a
 * million times into your library".
 *
 * THE THREE PIECES THIS MODULE OWNS:
 *  1. THE PERSISTENCE SEAM. The vendor's Library persists only when the
 *     host wires `onLibraryChange` (or the useHandleLibrary hook) — the
 *     canvas island now wires the prop (canvas.ts), and this module holds
 *     the storage: loadStoredLibrary() rides the stored items into the
 *     vendor's atom on every mount; saveLibrary() writes every change
 *     back under padify.excalidraw.library. Before this existed, every
 *     saved item died with the mount — the "currently it doesn't work"
 *     report, verbatim. The dedupe itself lives vendor-side
 *     (mergeLibraryItems, applied to BOTH add paths — the context-menu
 *     action and the drag-into-library flow): the vendor's own
 *     unique-merge, id+version equality, so a re-saved selection can
 *     never stack copies.
 *  2. THE CATALOG. libraries.excalidraw.com serves its whole index as
 *     public JSON (libraries.json — 232 packs) plus per-pack download
 *     stats (stats.json) and CORS-open assets; the SAME URLs the site's
 *     own script.js builds. Nothing is scraped, nothing is proxied — the
 *     catalog, the previews and the .excalidrawlib files are the site's
 *     own data, read directly and rendered as Padify UI (CSP allows the
 *     host: scripts/build-headers.mjs).
 *  3. THE FACE. One modal in the app's own design language: a search
 *     field over name/description/author, cards with the pack's preview,
 *     and one Install press per pack — fetch → restore → updateLibrary
 *     (merge, no prompt, published) → the vendor's dedupe drops what the
 *     user already holds. The vendor's browse button (the fork's patched
 *     LibraryMenuBrowseButton) opens this on `padify:open-library-browser`
 *     — the same document bus the export and shortcuts rows ride.
 *
 * THE SEAM RULES: the vendor boundary is type-only here (the runtime
 * dependency is the api handle canvas.ts passes); the modal mounts ONCE
 * (the singleton-page rule) and re-renders its grid through innerHTML
 * with delegated activation (the listener-lifecycle rules) — every
 * interpolated string passes escapeHtml first, and the only generated
 * attributes are escaped slices of the catalog's own fields.
 */

import { openModal, closeModal } from '../../ui/behavior/modal';
import { escapeHtml } from '../../lib/escape';
import { showToast } from '../../ui/toast';

import type { ExcalidrawImperativeAPI, LibraryItems } from '@excalidraw/excalidraw/types';

/** The api surface this module needs — the drawing island's live vendor
 * api, parked here by canvas.ts (and cleared on teardown). The type is
 * the vendor's own; only the library members are touched. */
export type LibraryUpdater = Pick<ExcalidrawImperativeAPI, 'updateLibrary'>;

// ---------------------------------------------------------------------------
// The persistence seam — the library survives reloads now
// ---------------------------------------------------------------------------

export const LIBRARY_STORAGE_KEY = 'padify.excalidraw.library';

/** The vendor's stored shape — items ride verbatim (canvas.ts hands the
 * vendor's own array; we never interpret an element). */
export type LibraryItemLike = {
  id: string;
  elements: object[];
  [key: string]: unknown;
};

/** Reads the stored library. A corrupt entry answers null (the library
 * starts empty; storage never breaks the canvas). */
export function readStoredLibrary(): { libraryItems: LibraryItemLike[] } | null {
  try {
    const raw = window.localStorage.getItem(LIBRARY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { libraryItems?: LibraryItemLike[] };
    const items = parsed?.libraryItems;
    if (!Array.isArray(items)) return null;
    return { libraryItems: items };
  } catch {
    return null;
  }
}

/** Rides the stored library into the vendor (canvas.ts, on API ready).
 * The boundary cast is the island's one vendor crossing: the stored
 * shape rides back as the vendor's own LibraryItems (the vendor's
 * restore re-validates every field on the way in — the cast only
 * crosses the type seam, never the data). */
export async function loadStoredLibrary(api: LibraryUpdater): Promise<void> {
  const stored = readStoredLibrary();
  if (!stored || stored.libraryItems.length === 0) return;
  await api.updateLibrary({
    libraryItems: stored.libraryItems as unknown as LibraryItems,
    merge: false,
    prompt: false,
    defaultStatus: 'published',
  });
}

/** The write path (canvas.ts's onLibraryChange). Locked behind the
 * canvas's libraryReady gate — see there for why the init load can
 * never race a save. */
export function saveLibrary(items: readonly object[]): void {
  try {
    window.localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify({ libraryItems: items }));
  } catch {
    // Quota or privacy mode: the session keeps its library in memory;
    // persistence resumes when storage frees up. Honest degradation.
  }
}

// ---------------------------------------------------------------------------
// The catalog — the site's own public JSON
// ---------------------------------------------------------------------------

const CATALOG_URL = 'https://libraries.excalidraw.com/libraries.json';
const STATS_URL = 'https://libraries.excalidraw.com/stats.json';
const ASSETS_BASE = 'https://libraries.excalidraw.com/libraries/';

export interface CatalogEntry {
  id: string;
  name: string;
  description: string;
  authors: Array<{ name: string; url?: string }>;
  source: string;
  preview: string;
  created: string;
  updated: string;
  version: number;
  itemNames?: string[];
  downloads?: { total: number; week: number };
}

/** The exact URL the site's own script.js builds for a pack's file. */
export function buildLibraryFileUrl(source: string): string {
  return `${ASSETS_BASE}${source}`;
}

/** The preview image URL (same base the site uses). */
export function buildLibraryPreviewUrl(preview: string): string {
  return `${ASSETS_BASE}${preview}`;
}

/** Fetches the catalog + stats (one session cache — the catalog is a
 * curated index; a reload within the session reads the same list). */
let catalogCache: Promise<CatalogEntry[]> | null = null;

export function fetchLibraryCatalog(): Promise<CatalogEntry[]> {
  if (catalogCache) return catalogCache;
  catalogCache = (async () => {
    const [catalogRes, statsRes] = await Promise.all([
      fetch(CATALOG_URL),
      fetch(STATS_URL).catch(() => null),
    ]);
    if (!catalogRes.ok) {
      throw new Error(`The catalog answered ${catalogRes.status}`);
    }
    const entries = (await catalogRes.json()) as CatalogEntry[];
    if (statsRes?.ok) {
      try {
        mergeStats(entries, (await statsRes.json()) as StatsMap);
      } catch {
        // Stats are a garnish — a bad payload costs the counts, not the
        // browser.
      }
    }
    return entries;
  })();
  return catalogCache;
}

type StatsMap = Record<string, { total?: number; week?: number }>;

/** Merges the site's download stats onto the catalog entries. The stat
 * key is the site's own derivation (script.js): the source path lower-
 * cased, the directory slash bent to a dash, the .excalidrawlib suffix
 * stripped — "jumpingrivers/r.excalidrawlib" → "jumpingrivers-r". */
export function mergeStats(entries: CatalogEntry[], stats: StatsMap): void {
  for (const entry of entries) {
    const key = entry.source
      .toLowerCase()
      .replace(/\/|.excalidrawlib/g, (match) => (match === '/' ? '-' : ''));
    const stat = stats[key];
    if (stat) {
      entry.downloads = { total: stat.total ?? 0, week: stat.week ?? 0 };
    }
  }
}

/** The search filter: case-folded AND over every whitespace-separated
 * term, against name, description and author names — the workspace
 * palette's own query grammar. */
export function filterCatalog(entries: CatalogEntry[], query: string): CatalogEntry[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term !== '');
  if (terms.length === 0) return entries.slice();
  return entries.filter((entry) => {
    const haystack = [entry.name, entry.description, ...entry.authors.map((author) => author.name)]
      .join(' ')
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

/** The default sort: most-downloaded first (the site's own default),
 * packs without stats last, ties by name. */
export function sortCatalog(entries: CatalogEntry[]): CatalogEntry[] {
  return entries.slice().sort((a, b) => {
    const at = a.downloads?.total ?? -1;
    const bt = b.downloads?.total ?? -1;
    if (at !== bt) return bt - at;
    return a.name.localeCompare(b.name);
  });
}

/** Parses a fetched .excalidrawlib payload into items — the current v2
 * envelope ({type:'excalidrawlib', libraryItems}), the legacy v1 envelope
 * ({type:'excalidrawlib', library}) — most catalog packs still ship v1 —
 * or the bare array. Answers null when neither shape appears. */
export function parseLibraryPayload(payload: unknown): LibraryItemLike[] | null {
  if (Array.isArray(payload)) return payload as LibraryItemLike[];
  if (payload && typeof payload === 'object') {
    // The same both-keys acceptance the vendor's own loader speaks
    // (data/blob.ts parseLibraryJSON: data.libraryItems || data.library).
    const items =
      (payload as { libraryItems?: unknown }).libraryItems ??
      (payload as { library?: unknown }).library;
    if (Array.isArray(items)) return items as LibraryItemLike[];
  }
  return null;
}

/** Installs one pack into the user's library: fetch the .excalidrawlib,
 * restore it vendor-side (merge, no prompt — the sidebar is right there;
 * the vendor's own dedupe drops items the user already holds), and
 * answer the pack's item count for the toast. */
export async function installLibraryPack(
  entry: CatalogEntry,
  api: LibraryUpdater,
): Promise<number> {
  const response = await fetch(buildLibraryFileUrl(entry.source));
  if (!response.ok) {
    throw new Error(`The pack answered ${response.status}`);
  }
  const payload = parseLibraryPayload(await response.json());
  if (!payload) {
    throw new Error("The pack's shape is not a library file");
  }
  await api.updateLibrary({
    // The boundary cast (see loadStoredLibrary): the vendor's restore
    // re-validates the pack on the way in.
    libraryItems: payload as unknown as LibraryItems,
    merge: true,
    prompt: false,
    defaultStatus: 'published',
  });
  return payload.length;
}

// ---------------------------------------------------------------------------
// The face — one modal, the app's own design language
// ---------------------------------------------------------------------------

const INSTALLED_SESSION_KEY = 'padify.libraryBrowser.installed';

function readInstalledSet(): Set<string> {
  try {
    const raw = window.sessionStorage.getItem(INSTALLED_SESSION_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as string[];
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

function markInstalled(catalogId: string): void {
  const installed = readInstalledSet();
  installed.add(catalogId);
  try {
    window.sessionStorage.setItem(INSTALLED_SESSION_KEY, JSON.stringify([...installed]));
  } catch {
    // Session-only tracking — a refusal costs the checkmark, not the
    // install (the dedupe keeps repeated presses harmless).
  }
}

let modal: HTMLElement | null = null;
let grid: HTMLElement | null = null;
let searchField: HTMLInputElement | null = null;
let statusLine: HTMLElement | null = null;
let entries: CatalogEntry[] = [];
let catalogState: 'loading' | 'ready' | 'error' = 'loading';
let catalogError = '';
/** The drawing island's live api — canvas.ts parks it here (and clears
 * it on unmount), the modal installs through it. */
let activeApi: LibraryUpdater | null = null;

/** Called by canvas.ts on API arrival and island teardown. */
export function setActiveLibraryApi(api: LibraryUpdater | null): void {
  activeApi = api;
}

/** The install press — shared by click and keyboard (delegated). */
async function installFromPress(catalogId: string): Promise<void> {
  const entry = entries.find((candidate) => candidate.id === catalogId);
  if (!entry) return;
  if (!activeApi) {
    showToast('Open a drawing first — the library belongs to its canvas.');
    return;
  }
  const card = grid?.querySelector<HTMLElement>(`[data-library-id="${escapeAttr(catalogId)}"]`);
  const button = card?.querySelector<HTMLButtonElement>('.library-card-install');
  if (button) {
    button.disabled = true;
    button.textContent = 'Installing…';
  }
  try {
    const count = await installLibraryPack(entry, activeApi);
    markInstalled(entry.id);
    showToast(
      `Installed ${count} item${count === 1 ? '' : 's'} — duplicates are skipped automatically.`,
    );
    renderGrid();
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'The install failed — try again.');
    if (button) {
      button.disabled = false;
      button.textContent = 'Install';
    }
  }
}

/** Escapes a string for safe attribute interpolation — a missing catalog
 * field (a hand-maintained JSON has gaps) coerces to '', never a crash. */
function escapeAttr(value: unknown): string {
  return escapeHtml(String(value ?? ''));
}

function downloadsLabel(entry: CatalogEntry): string {
  const total = entry.downloads?.total ?? 0;
  if (total >= 1000) return `${(total / 1000).toFixed(total >= 10000 ? 0 : 1)}k installs`;
  return `${total} install${total === 1 ? '' : 's'}`;
}

function renderGrid(): void {
  if (!grid || !statusLine) return;
  if (catalogState === 'loading') {
    statusLine.hidden = false;
    statusLine.textContent = 'Loading the catalog…';
    modal?.classList.remove('is-error');
    grid.innerHTML = '';
    return;
  }
  if (catalogState === 'error') {
    statusLine.hidden = false;
    statusLine.textContent = catalogError;
    modal?.classList.add('is-error');
    grid.innerHTML = '';
    return;
  }
  const query = searchField?.value ?? '';
  const visible = sortCatalog(filterCatalog(entries, query));
  const installed = readInstalledSet();
  if (visible.length === 0) {
    statusLine.hidden = false;
    statusLine.textContent =
      query.trim() === ''
        ? 'The catalog came back empty — try again in a moment.'
        : 'Nothing matches that search.';
    grid.innerHTML = '';
    return;
  }
  statusLine.hidden = true;
  statusLine.textContent = '';
  modal?.classList.remove('is-error');
  // Rows ride innerHTML with delegated activation below; every field is
  // an escaped slice of the catalog's own data before it meets markup.
  grid.innerHTML = visible
    .map((entry) => {
      const isInstalled = installed.has(entry.id);
      const authors = escapeHtml(
        entry.authors
          .map((a) => a.name)
          .filter(Boolean)
          .join(', '),
      );
      const previewUrl = entry.preview ? escapeAttr(buildLibraryPreviewUrl(entry.preview)) : '';
      const previewTag = previewUrl
        ? `<img class="library-card-preview" src="${previewUrl}" alt="" loading="lazy" />`
        : `<div class="library-card-preview library-card-preview--blank" aria-hidden="true"></div>`;
      return (
        `<div class="library-card${isInstalled ? ' is-installed' : ''}" data-library-id="${escapeAttr(entry.id)}">` +
        previewTag +
        `<div class="library-card-body">` +
        `<div class="library-card-name">${escapeHtml(String(entry.name ?? 'Untitled pack'))}</div>` +
        `<div class="library-card-meta">${authors}</div>` +
        `<div class="library-card-meta">${escapeHtml(downloadsLabel(entry))}</div>` +
        (entry.description
          ? `<div class="library-card-desc">${escapeHtml(entry.description)}</div>`
          : '') +
        `</div>` +
        `<button type="button" class="library-card-install"${isInstalled ? ' disabled' : ''} data-install-id="${escapeAttr(entry.id)}">` +
        (isInstalled ? 'In your library' : 'Install') +
        `</button>` +
        `</div>`
      );
    })
    .join('');
}

function buildModal(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'modal fade library-browser-modal';
  el.setAttribute('tabindex', '-1');
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-label', 'Excalidraw libraries');

  const dialog = document.createElement('div');
  dialog.className = 'modal-dialog modal-lg library-browser-dialog';

  const content = document.createElement('div');
  content.className = 'modal-content';

  const head = document.createElement('div');
  head.className = 'library-browser-head';
  const title = document.createElement('h3');
  title.className = 'library-browser-title';
  title.textContent = 'Libraries';
  const sub = document.createElement('p');
  sub.className = 'library-browser-sub';
  sub.textContent =
    'The community catalog, inside Padify. One press installs a pack into your library — duplicates are skipped.';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'library-browser-close';
  closeBtn.setAttribute('data-dismiss', 'modal');
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.textContent = '×';
  head.append(title, closeBtn);

  const search = document.createElement('div');
  search.className = 'library-browser-search';
  const searchIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  searchIcon.setAttribute('viewBox', '0 0 24 24');
  searchIcon.setAttribute('width', '15');
  searchIcon.setAttribute('height', '15');
  searchIcon.setAttribute('fill', 'none');
  searchIcon.setAttribute('stroke', 'currentColor');
  searchIcon.setAttribute('stroke-width', '2');
  searchIcon.setAttribute('stroke-linecap', 'round');
  searchIcon.setAttribute('aria-hidden', 'true');
  const searchCircle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  searchCircle.setAttribute('cx', '11');
  searchCircle.setAttribute('cy', '11');
  searchCircle.setAttribute('r', '7');
  const searchArrow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  searchArrow.setAttribute('d', 'm21 21-4.3-4.3');
  searchIcon.append(searchCircle, searchArrow);
  searchField = document.createElement('input');
  searchField.type = 'search';
  searchField.className = 'library-browser-input';
  searchField.placeholder = 'Search the catalog — name, author, what it draws…';
  searchField.setAttribute('aria-label', 'Search libraries');
  searchField.spellcheck = false;
  searchField.autocomplete = 'off';
  search.append(searchIcon, searchField);

  statusLine = document.createElement('p');
  statusLine.className = 'library-browser-status';
  statusLine.hidden = true;

  grid = document.createElement('div');
  grid.className = 'library-browser-grid';

  content.append(head, search, statusLine, grid);
  dialog.append(content);
  el.append(dialog);

  // The one-time bindings (the singleton-page rule).
  searchField.addEventListener('input', renderGrid);
  grid.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
      '.library-card-install',
    );
    const catalogId = button?.dataset.installId;
    if (catalogId) void installFromPress(catalogId);
  });
  // A retry affordance on the error face: the status line itself is the
  // button when the catalog failed.
  statusLine.addEventListener('click', () => {
    if (catalogState !== 'error') return;
    catalogState = 'loading';
    renderGrid();
    void openCatalog();
  });
  el.addEventListener('hidden.bs.modal', () => {
    // The modal kit's hidden event: park the face, keep the DOM (the
    // next open repaints from the session cache).
  });

  document.body.append(el);
  return el;
}

async function openCatalog(): Promise<void> {
  try {
    entries = await fetchLibraryCatalog();
    catalogState = 'ready';
    catalogError = '';
  } catch (error) {
    catalogState = 'error';
    catalogError =
      error instanceof Error
        ? `The catalog is unreachable — ${error.message}. Click to retry.`
        : 'The catalog is unreachable. Click to retry.';
  }
  renderGrid();
}

/** The one open path (canvas.ts's browse button dispatches here). */
function open(): void {
  if (!modal) {
    modal = buildModal();
  }
  catalogState = entries.length > 0 ? 'ready' : 'loading';
  renderGrid();
  if (entries.length === 0) {
    void openCatalog();
  }
  if (searchField) {
    searchField.value = '';
  }
  openModal(modal);
}

let wired = false;

/**
 * Wires the document bus once (app.ts, the composition root). Safe to
 * call twice.
 */
export function initLibraryBrowser(): void {
  if (wired) return;
  wired = true;
  document.addEventListener('padify:open-library-browser', () => {
    open();
  });
}

/** The close path (the modal kit's data-dismiss handles Escape and the
 * backdrop; this closes programmatically). */
export function closeLibraryBrowser(): void {
  if (modal) closeModal(modal);
}
