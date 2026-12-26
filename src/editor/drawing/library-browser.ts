/**
 * The native libraries browser — libraries.excalidraw.com, INSIDE Padify.
 *
 * THE THREE PIECES THIS MODULE OWNS:
 *  1. THE PERSISTENCE SEAM. loadStoredLibrary() rides stored items into the
 *     vendor's atom on every mount; saveLibrary() writes every change back
 *     under padify.excalidraw.library. Installed catalog pack IDs persist
 *     in localStorage (padify.libraryBrowser.installed) across reloads.
 *  2. THE CATALOG. libraries.excalidraw.com serves its whole index as
 *     public JSON (libraries.json — 232 packs) plus per-pack download
 *     stats (stats.json) and CORS-open assets. 56 entries in libraries.json
 *     omit `id`, so getLibraryEntryId(entry) falls back to `entry.source`
 *     (unique on every entry) ensuring all 232 packs are shippable.
 *  3. THE FACE. Search over name/description/author/itemNames, category
 *     pills, All/Installed filter, sort modes (Popular, Trending, Newest,
 *     Recently updated, A–Z), live count, Refresh from upstream, and one
 *     Install press per pack.
 */

import { openModal, closeModal } from '../../ui/behavior/modal';
import { escapeHtml } from '../../lib/escape';
import { showToast } from '../../ui/toast';

import type { ExcalidrawImperativeAPI, LibraryItems } from '@excalidraw/excalidraw/types';

export type LibraryUpdater = Pick<ExcalidrawImperativeAPI, 'updateLibrary'>;

// ---------------------------------------------------------------------------
// The persistence seam — the library survives reloads now
// ---------------------------------------------------------------------------

export const LIBRARY_STORAGE_KEY = 'padify.excalidraw.library';

export type LibraryItemLike = {
  id: string;
  elements: object[];
  [key: string]: unknown;
};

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

export function saveLibrary(items: readonly object[]): void {
  try {
    window.localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify({ libraryItems: items }));
  } catch {
    // Quota or privacy mode: the session keeps its library in memory.
  }
}

// ---------------------------------------------------------------------------
// The catalog — the site's own public JSON
// ---------------------------------------------------------------------------

const CATALOG_URL = 'https://libraries.excalidraw.com/libraries.json';
const STATS_URL = 'https://libraries.excalidraw.com/stats.json';
const ASSETS_BASE = 'https://libraries.excalidraw.com/libraries/';

export interface CatalogEntry {
  id?: string;
  name: string;
  description: string;
  authors: Array<{ name: string; url?: string }>;
  source: string;
  preview: string;
  created: string;
  updated: string;
  version?: number;
  itemNames?: string[];
  downloads?: { total: number; week: number };
}

/** Stable identifier for every catalog pack. Note: ~56 packs in Excalidraw's
 *  public libraries.json omit `id`; `source` is present and unique on all 232
 *  entries, so every single pack can be tracked and installed. */
export function getLibraryEntryId(entry: Pick<CatalogEntry, 'id' | 'source'>): string {
  const id = typeof entry.id === 'string' ? entry.id.trim() : '';
  return id !== '' ? id : entry.source;
}

export function buildLibraryFileUrl(source: string): string {
  return `${ASSETS_BASE}${source}`;
}

export function buildLibraryPreviewUrl(preview: string): string {
  return `${ASSETS_BASE}${preview}`;
}

let catalogCache: Promise<CatalogEntry[]> | null = null;

export function fetchLibraryCatalog(forceRefresh = false): Promise<CatalogEntry[]> {
  if (forceRefresh) {
    catalogCache = null;
  }
  if (catalogCache) return catalogCache;
  // Cache the SUCCESS, never the rejection (COR-11): the first failed
  // fetch used to sit in catalogCache forever, so every later open —
  // online again or not — replayed the same rejection and the browser
  // was dead for the session. Clearing on the way out makes every retry
  // a fresh fetch, the same manners the unicode picker's loader uses.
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
        // Stats are a garnish — a bad payload costs the counts, not the browser.
      }
    }
    return entries;
  })().catch((error: unknown) => {
    catalogCache = null;
    throw error;
  });
  return catalogCache;
}

type StatsMap = Record<string, { total?: number; week?: number }>;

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

export type LibraryCategory =
  'all' | 'cloud' | 'architecture' | 'ui' | 'icons' | 'diagrams' | 'illustrations' | 'science';

export const LIBRARY_CATEGORIES: ReadonlyArray<{ id: LibraryCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'cloud', label: 'Cloud & Infra' },
  { id: 'architecture', label: 'Architecture' },
  { id: 'ui', label: 'UI & UX' },
  { id: 'icons', label: 'Icons & Logos' },
  { id: 'diagrams', label: 'Diagrams' },
  { id: 'illustrations', label: 'Illustrations' },
  { id: 'science', label: 'Science & Math' },
];

const CATEGORY_PATTERNS: Record<Exclude<LibraryCategory, 'all'>, RegExp> = {
  cloud:
    /\b(aws|azure|gcp|google cloud|cloud|kubernetes|k8s|docker|container|terraform|devops|oracle|alibaba|ibm|vmware|cilium|istio|helm|openshift|pod|ingress)\b/i,
  architecture:
    /\b(architecture|system|network|server|database|infra|microservice|datacenter|rack|cisco|topology|hardware|iot|security|circuit|cnc|microservice)\b/i,
  ui: /\b(ui|ux|wireframe|mockup|interface|component|mobile|ios|android|web|browser|form|design system|dashboard|tailwind|shadcn|material|apple|macos|windows|phone|tablet|screen)\b/i,
  icons:
    /\b(icon|icons|logo|logos|badge|badges|emoji|flag|flags|brand|tech stack|programming|language|symbols)\b/i,
  diagrams:
    /\b(flowchart|diagram|uml|erd|sequence|bpmn|chart|graph|mindmap|mind map|timeline|funnel|kanban|matrix|gantt|plot|process|state|workflow)\b/i,
  illustrations:
    /\b(illustration|illustrations|sketch|character|characters|people|person|avatar|avatars|sticker|stickers|doodle|hand|animal|nature|plant|office|furniture|scene|comic|face|cartoon|human)\b/i,
  science:
    /\b(science|chemistry|biology|physics|math|mathematics|equation|electronics|circuit|logic gate|lab|medical|anatomy|dna|molecule|periodic|astronomy|optics|mechanical|geometry)\b/i,
};

function entrySearchHaystack(entry: CatalogEntry): string {
  return [
    entry.name ?? '',
    entry.description ?? '',
    ...(entry.authors ?? []).map((author) => author?.name ?? ''),
    ...(entry.itemNames ?? []).filter((n): n is string => typeof n === 'string'),
  ]
    .join(' ')
    .toLowerCase();
}

export function entryMatchesCategory(entry: CatalogEntry, category: LibraryCategory): boolean {
  if (category === 'all') return true;
  const pattern = CATEGORY_PATTERNS[category];
  return pattern.test(entrySearchHaystack(entry));
}

export type LibraryStatusFilter = 'all' | 'installed';

/** Case-folded AND filter across name, description, authors, source, and itemNames. */
export function filterCatalog(entries: CatalogEntry[], query: string): CatalogEntry[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term !== '');
  if (terms.length === 0) return entries.slice();
  return entries.filter((entry) => {
    const haystack = entrySearchHaystack(entry);
    return terms.every((term) => haystack.includes(term));
  });
}

export function filterCatalogAdvanced(
  entries: CatalogEntry[],
  opts: {
    query?: string;
    category?: LibraryCategory;
    status?: LibraryStatusFilter;
    installedIds?: ReadonlySet<string>;
  },
): CatalogEntry[] {
  let list = opts.query ? filterCatalog(entries, opts.query) : entries.slice();
  if (opts.category && opts.category !== 'all') {
    list = list.filter((entry) => entryMatchesCategory(entry, opts.category!));
  }
  if (opts.status === 'installed') {
    const installed = opts.installedIds ?? new Set<string>();
    list = list.filter((entry) => installed.has(getLibraryEntryId(entry)));
  }
  return list;
}

export type LibrarySortMode = 'popular' | 'trending' | 'newest' | 'updated' | 'name';

function dateScore(value: string | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

/** Sorts catalog entries by the chosen mode (default: 'popular', most-downloaded first). */
export function sortCatalog(
  entries: CatalogEntry[],
  sortBy: LibrarySortMode = 'popular',
): CatalogEntry[] {
  return entries.slice().sort((a, b) => {
    if (sortBy === 'trending') {
      const aw = a.downloads?.week ?? -1;
      const bw = b.downloads?.week ?? -1;
      if (aw !== bw) return bw - aw;
      const at = a.downloads?.total ?? -1;
      const bt = b.downloads?.total ?? -1;
      if (at !== bt) return bt - at;
      return a.name.localeCompare(b.name);
    }
    if (sortBy === 'newest') {
      const ac = dateScore(a.created);
      const bc = dateScore(b.created);
      if (ac !== bc) return bc - ac;
      return a.name.localeCompare(b.name);
    }
    if (sortBy === 'updated') {
      const au = dateScore(a.updated);
      const bu = dateScore(b.updated);
      if (au !== bu) return bu - au;
      return a.name.localeCompare(b.name);
    }
    if (sortBy === 'name') {
      return a.name.localeCompare(b.name);
    }
    const at = a.downloads?.total ?? -1;
    const bt = b.downloads?.total ?? -1;
    if (at !== bt) return bt - at;
    return a.name.localeCompare(b.name);
  });
}

export function parseLibraryPayload(payload: unknown): LibraryItemLike[] | null {
  if (Array.isArray(payload)) return payload as LibraryItemLike[];
  if (payload && typeof payload === 'object') {
    const items =
      (payload as { libraryItems?: unknown }).libraryItems ??
      (payload as { library?: unknown }).library;
    if (Array.isArray(items)) return items as LibraryItemLike[];
  }
  return null;
}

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

export const INSTALLED_CATALOG_KEY = 'padify.libraryBrowser.installed';

function readInstalledSet(): Set<string> {
  try {
    const raw =
      window.localStorage.getItem(INSTALLED_CATALOG_KEY) ??
      window.sessionStorage.getItem(INSTALLED_CATALOG_KEY);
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
    window.localStorage.setItem(INSTALLED_CATALOG_KEY, JSON.stringify([...installed]));
  } catch {
    // Storage refusal costs the checkmark, not the install.
  }
}

let modal: HTMLElement | null = null;
let grid: HTMLElement | null = null;
let searchField: HTMLInputElement | null = null;
let clearSearchBtn: HTMLButtonElement | null = null;
let statusSelect: HTMLButtonElement[] = [];
let sortSelect: HTMLSelectElement | null = null;
let categoryButtons: HTMLButtonElement[] = [];
let countLine: HTMLElement | null = null;
let resetFiltersBtn: HTMLButtonElement | null = null;
let refreshBtn: HTMLButtonElement | null = null;
let statusLine: HTMLElement | null = null;

let activeCategory: LibraryCategory = 'all';
let activeStatus: LibraryStatusFilter = 'all';
let activeSort: LibrarySortMode = 'popular';
let entries: CatalogEntry[] = [];
let catalogState: 'loading' | 'ready' | 'error' = 'loading';
let catalogError = '';
let activeApi: LibraryUpdater | null = null;

export function setActiveLibraryApi(api: LibraryUpdater | null): void {
  activeApi = api;
}

function escapeAttr(value: unknown): string {
  return escapeHtml(String(value ?? ''));
}

async function installFromPress(catalogId: string): Promise<void> {
  const entry = entries.find((candidate) => getLibraryEntryId(candidate) === catalogId);
  if (!entry) return;
  if (!activeApi) {
    showToast('Open a drawing first — the library belongs to its canvas.');
    return;
  }
  const card = Array.from(grid?.querySelectorAll<HTMLElement>('.library-card') ?? []).find(
    (el) => el.dataset.libraryId === catalogId,
  );
  const button = card?.querySelector<HTMLButtonElement>('.library-card-install');
  if (button) {
    button.disabled = true;
    button.textContent = 'Installing…';
  }
  try {
    const count = await installLibraryPack(entry, activeApi);
    markInstalled(catalogId);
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

function downloadsLabel(entry: CatalogEntry): string {
  const total = entry.downloads?.total ?? 0;
  const parts: string[] = [];
  if (total >= 1000) {
    parts.push(`${(total / 1000).toFixed(total >= 10000 ? 0 : 1)}k installs`);
  } else {
    parts.push(`${total} install${total === 1 ? '' : 's'}`);
  }
  const itemCount = entry.itemNames?.length ?? 0;
  if (itemCount > 0) {
    parts.push(`${itemCount} item${itemCount === 1 ? '' : 's'}`);
  }
  return parts.join(' · ');
}

function hasActiveFilters(): boolean {
  return (
    (searchField?.value.trim() ?? '') !== '' || activeCategory !== 'all' || activeStatus !== 'all'
  );
}

function resetFilters(): void {
  if (searchField) searchField.value = '';
  activeCategory = 'all';
  activeStatus = 'all';
  syncFilterControls();
  renderGrid();
}

function syncFilterControls(): void {
  if (clearSearchBtn) {
    clearSearchBtn.hidden = (searchField?.value ?? '') === '';
  }
  for (const btn of categoryButtons) {
    const active = btn.dataset.category === activeCategory;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
  for (const btn of statusSelect) {
    const active = btn.dataset.status === activeStatus;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
  if (sortSelect) {
    sortSelect.value = activeSort;
  }
}

function renderGrid(): void {
  if (!grid || !statusLine) return;
  syncFilterControls();

  if (catalogState === 'loading') {
    statusLine.hidden = false;
    statusLine.textContent = 'Loading the catalog…';
    modal?.classList.remove('is-error');
    if (countLine) countLine.textContent = 'Fetching live catalog…';
    if (resetFiltersBtn) resetFiltersBtn.hidden = true;
    grid.innerHTML = '';
    return;
  }
  if (catalogState === 'error') {
    statusLine.hidden = false;
    statusLine.textContent = catalogError;
    modal?.classList.add('is-error');
    if (countLine) countLine.textContent = 'Catalog unavailable';
    if (resetFiltersBtn) resetFiltersBtn.hidden = true;
    grid.innerHTML = '';
    return;
  }

  const query = searchField?.value ?? '';
  const installed = readInstalledSet();
  const visible = sortCatalog(
    filterCatalogAdvanced(entries, {
      query,
      category: activeCategory,
      status: activeStatus,
      installedIds: installed,
    }),
    activeSort,
  );

  const filtering = hasActiveFilters();
  if (countLine) {
    const installedCount = entries.filter((e) => installed.has(getLibraryEntryId(e))).length;
    const baseText = filtering
      ? `Showing ${visible.length} of ${entries.length} packs`
      : `${entries.length} packs`;
    countLine.textContent =
      installedCount > 0 ? `${baseText} · ${installedCount} installed` : baseText;
  }
  if (resetFiltersBtn) {
    resetFiltersBtn.hidden = !filtering;
  }

  if (visible.length === 0) {
    statusLine.hidden = false;
    statusLine.textContent = filtering
      ? 'No library packs match those filters.'
      : 'The catalog came back empty — try refreshing.';
    modal?.classList.remove('is-error');
    grid.innerHTML = '';
    return;
  }

  statusLine.hidden = true;
  statusLine.textContent = '';
  modal?.classList.remove('is-error');

  grid.innerHTML = visible
    .map((entry) => {
      const entryId = getLibraryEntryId(entry);
      const isInstalled = installed.has(entryId);
      const authors = escapeHtml(
        (entry.authors ?? [])
          .map((a) => a?.name)
          .filter(Boolean)
          .join(', '),
      );
      const previewUrl = entry.preview ? escapeAttr(buildLibraryPreviewUrl(entry.preview)) : '';
      const previewTag = previewUrl
        ? `<img class="library-card-preview" src="${previewUrl}" alt="" loading="lazy" />`
        : `<div class="library-card-preview library-card-preview--blank" aria-hidden="true"></div>`;
      return (
        `<div class="library-card${isInstalled ? ' is-installed' : ''}" data-library-id="${escapeAttr(entryId)}">` +
        previewTag +
        `<div class="library-card-body">` +
        `<div class="library-card-name" title="${escapeAttr(entry.name ?? 'Untitled pack')}">${escapeHtml(String(entry.name ?? 'Untitled pack'))}</div>` +
        `<div class="library-card-meta">${authors || 'Community contributor'}</div>` +
        `<div class="library-card-meta">${escapeHtml(downloadsLabel(entry))}</div>` +
        (entry.description
          ? `<div class="library-card-desc">${escapeHtml(entry.description)}</div>`
          : '') +
        `</div>` +
        `<button type="button" class="library-card-install"${isInstalled ? ' disabled' : ''} data-install-id="${escapeAttr(entryId)}">` +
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
  const headCopy = document.createElement('div');
  headCopy.className = 'library-browser-head-copy';
  const title = document.createElement('h3');
  title.className = 'library-browser-title';
  title.textContent = 'Libraries';
  const sub = document.createElement('p');
  sub.className = 'library-browser-sub';
  sub.textContent =
    'Live catalog from libraries.excalidraw.com — browse, filter, and install packs with automatic duplicate skipping.';
  headCopy.append(title, sub);

  const headActions = document.createElement('div');
  headActions.className = 'library-browser-head-actions';

  refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'library-browser-refresh';
  refreshBtn.title = 'Refresh catalog from libraries.excalidraw.com';
  refreshBtn.setAttribute('aria-label', 'Refresh catalog');
  refreshBtn.textContent = 'Refresh';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'library-browser-close';
  closeBtn.setAttribute('data-dismiss', 'modal');
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.textContent = '×';
  headActions.append(refreshBtn, closeBtn);
  head.append(headCopy, headActions);

  const toolbar = document.createElement('div');
  toolbar.className = 'library-browser-toolbar';

  const controls = document.createElement('div');
  controls.className = 'library-browser-controls';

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
  searchField.type = 'text';
  searchField.className = 'library-browser-input';
  searchField.placeholder = 'Search by pack, author, or shape name…';
  searchField.setAttribute('aria-label', 'Search libraries');
  searchField.spellcheck = false;
  searchField.autocomplete = 'off';

  clearSearchBtn = document.createElement('button');
  clearSearchBtn.type = 'button';
  clearSearchBtn.className = 'library-browser-clear';
  clearSearchBtn.setAttribute('aria-label', 'Clear search');
  clearSearchBtn.title = 'Clear search';
  clearSearchBtn.textContent = '×';
  clearSearchBtn.hidden = true;
  search.append(searchIcon, searchField, clearSearchBtn);

  const statusGroup = document.createElement('div');
  statusGroup.className = 'library-browser-status-toggle';
  statusGroup.setAttribute('role', 'group');
  statusGroup.setAttribute('aria-label', 'Filter by install status');
  statusSelect = (['all', 'installed'] as const).map((status) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'library-browser-seg-btn';
    btn.dataset.status = status;
    btn.textContent = status === 'all' ? 'All' : 'Installed';
    btn.setAttribute('aria-pressed', String(status === activeStatus));
    btn.addEventListener('click', () => {
      activeStatus = status;
      renderGrid();
    });
    return btn;
  });
  statusGroup.append(...statusSelect);

  sortSelect = document.createElement('select');
  sortSelect.className = 'library-browser-select';
  sortSelect.setAttribute('aria-label', 'Sort libraries');
  const sortOptions: ReadonlyArray<{ value: LibrarySortMode; label: string }> = [
    { value: 'popular', label: 'Most popular' },
    { value: 'trending', label: 'Trending this week' },
    { value: 'newest', label: 'Newest' },
    { value: 'updated', label: 'Recently updated' },
    { value: 'name', label: 'Name (A–Z)' },
  ];
  for (const opt of sortOptions) {
    const optionEl = document.createElement('option');
    optionEl.value = opt.value;
    optionEl.textContent = opt.label;
    sortSelect.append(optionEl);
  }
  sortSelect.value = activeSort;

  controls.append(search, statusGroup, sortSelect);

  const catsRow = document.createElement('div');
  catsRow.className = 'library-browser-cats';
  catsRow.setAttribute('role', 'group');
  catsRow.setAttribute('aria-label', 'Library categories');
  categoryButtons = LIBRARY_CATEGORIES.map((cat) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'library-browser-cat';
    btn.dataset.category = cat.id;
    btn.textContent = cat.label;
    btn.setAttribute('aria-pressed', String(cat.id === activeCategory));
    btn.addEventListener('click', () => {
      activeCategory = cat.id;
      renderGrid();
    });
    return btn;
  });
  catsRow.append(...categoryButtons);

  const metaRow = document.createElement('div');
  metaRow.className = 'library-browser-meta-row';
  countLine = document.createElement('span');
  countLine.className = 'library-browser-count';
  resetFiltersBtn = document.createElement('button');
  resetFiltersBtn.type = 'button';
  resetFiltersBtn.className = 'library-browser-reset';
  resetFiltersBtn.textContent = 'Reset filters';
  resetFiltersBtn.hidden = true;
  metaRow.append(countLine, resetFiltersBtn);

  toolbar.append(controls, catsRow, metaRow);

  statusLine = document.createElement('p');
  statusLine.className = 'library-browser-status';
  statusLine.hidden = true;

  grid = document.createElement('div');
  grid.className = 'library-browser-grid';

  content.append(head, toolbar, statusLine, grid);
  dialog.append(content);
  el.append(dialog);

  // Debounced: every keystroke used to rebuild 200+ cards of innerHTML
  // immediately (COR-11) — the whole grid re-rendered per character.
  let searchDebounce = 0;
  searchField.addEventListener('input', () => {
    window.clearTimeout(searchDebounce);
    searchDebounce = window.setTimeout(renderGrid, 160);
  });
  clearSearchBtn.addEventListener('click', () => {
    if (!searchField) return;
    searchField.value = '';
    renderGrid();
    searchField.focus();
  });
  sortSelect.addEventListener('change', () => {
    if (!sortSelect) return;
    activeSort = sortSelect.value as LibrarySortMode;
    renderGrid();
  });
  resetFiltersBtn.addEventListener('click', resetFilters);
  refreshBtn.addEventListener('click', () => {
    catalogState = 'loading';
    renderGrid();
    void openCatalog(true);
  });
  grid.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest<HTMLButtonElement>('.library-card-install');
    const catalogId = button?.dataset.installId;
    if (catalogId) void installFromPress(catalogId);
  });
  statusLine.addEventListener('click', () => {
    if (catalogState === 'error') {
      catalogState = 'loading';
      renderGrid();
      void openCatalog(true);
    } else if (hasActiveFilters()) {
      resetFilters();
    }
  });

  document.body.append(el);
  return el;
}

async function openCatalog(forceRefresh = false): Promise<void> {
  if (refreshBtn) refreshBtn.disabled = true;
  try {
    entries = await fetchLibraryCatalog(forceRefresh);
    catalogState = 'ready';
    catalogError = '';
  } catch (error) {
    catalogState = 'error';
    catalogError =
      error instanceof Error
        ? `The catalog is unreachable — ${error.message}. Click to retry.`
        : 'The catalog is unreachable. Click to retry.';
  } finally {
    if (refreshBtn) refreshBtn.disabled = false;
  }
  renderGrid();
}

function open(): void {
  if (!modal) {
    modal = buildModal();
  }
  catalogState = entries.length > 0 ? 'ready' : 'loading';
  if (searchField) {
    searchField.value = '';
  }
  activeCategory = 'all';
  activeStatus = 'all';
  renderGrid();
  if (entries.length === 0) {
    void openCatalog();
  }
  openModal(modal);
}

let wired = false;

export function initLibraryBrowser(): void {
  if (wired) return;
  wired = true;
  document.addEventListener('padify:open-library-browser', () => {
    open();
  });
}

export function closeLibraryBrowser(): void {
  if (modal) closeModal(modal);
}
