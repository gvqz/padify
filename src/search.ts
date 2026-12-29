/**
 * The unified search — ONE palette over every note's words.
 *
 * THE QUESTION IT ANSWERS: one search surface across every note type,
 * entered by chord (Ctrl/Cmd+P, or Ctrl/Cmd+Shift+F), from the left
 * rail's search trigger, or from the brand menu.
 *
 * THE SEAM (the architecture test's own rule — "the shell reads note
 * content through the projection seam, not kind models"): the search
 * never parses a kind's format. Every note's body is read through
 * notePlainText(content, noteType) — html kinds project their text,
 * markdown answers its source, the task list projects its rows, a
 * drawing projects its text elements — exactly the projection the
 * snapshots, share gate and export body already speak. A kind born
 * after this file is searchable the day it registers a projection.
 *
 * THE FACES:
 *   - empty query = the SWITCHER: every note, newest first, the type
 *     icon leading. The palette is a jump list before it is a search.
 *   - a query = title matches first (the note's own name is the
 *     strongest signal), body matches after, each with one highlighted
 *     snippet. All whitespace-separated terms must hit (AND — the
 *     narrower the query, the narrower the list).
 *
 * THE DISCIPLINES (the repo's own): the face binds ONCE and reads the
 * live manager at event time (no per-open closures — the accumulation
 * bug's cure); results rebuild through innerHTML with delegated
 * activation (no per-node listeners — the listener-lifecycle rules);
 * every interpolated string passes escapeHtml before it meets markup
 * (the match highlight is the ONLY generated tag, and its content is
 * escaped slices of the note's own text); the modal opens through the
 * one modal kit (openModal) so Escape, the backdrop and focus restore
 * ride the same machinery every other room uses.
 */

import { openModal, closeModal, closeAllModals } from './ui/behavior/modal';
import { notePlainText } from './editor/note-projections';
import { deriveTabTitle } from './editor/note-content';
import {
  NOTE_TYPE_ICONS,
  normalizeNoteType,
  type KnownNoteType,
  type NoteType,
} from './editor/note-types';
import { escapeHtml } from './lib/escape';
import type { NoteTab } from './notes/domain';
import type { TabManager } from './tabs';

export interface UnifiedSearchDeps {
  tabManager: TabManager;
}

interface SearchHit {
  tab: NoteTab;
  title: string;
  /** Where the match landed — the badge's word. */
  where: 'title' | 'body';
  /** The snippet around the first body hit (title hits carry none). */
  snippetHtml?: string;
  /** Number of term hits inside the body (ranking within the body tier). */
  bodyHits: number;
}

const MAX_RESULTS = 60;
/** The snippet's half-width either side of the match (the row stays one
 * line at the palette's width; ellipses carry the rest honestly). */
const SNIPPET_MARGIN = 60;
const SEARCH_DEBOUNCE_MS = 120;

/** The type's icon and word — unknown-but-well-formed kinds (a newer
 * build's type) answer the plain-note face, the same read
 * normalizeNoteType speaks. */
function typeIcon(noteType: NoteType | undefined): string {
  const key = normalizeNoteType(noteType);
  const known: KnownNoteType = key && key in NOTE_TYPE_ICONS ? (key as KnownNoteType) : 'standard';
  return NOTE_TYPE_ICONS[known](14);
}

function typeLabel(noteType: NoteType | undefined): string {
  const key = normalizeNoteType(noteType);
  switch (key) {
    case 'rich':
      return 'Rich text';
    case 'markdown':
      return 'Markdown';
    case 'tasks':
      return 'Task list';
    case 'drawing':
      return 'Drawing';
    default:
      return 'Plain note';
  }
}

/** Lowercase fold that never throws on exotic input (the unicode
 * picker's own defensive read). */
function fold(text: string): string {
  return text.toLowerCase();
}

/** Builds one highlighted snippet around the FIRST occurrence of any
 * term (the row is one line; the match is the anchor). The slices are
 * escaped BEFORE the <mark> is added, so the note's own bytes can
 * never become markup. */
function snippetFor(text: string, lowerText: string, terms: string[]): string | undefined {
  let anchor = -1;
  let matchLen = 0;
  if (lowerText.length === text.length) {
    for (const term of terms) {
      const at = lowerText.indexOf(term);
      if (at !== -1 && (anchor === -1 || at < anchor)) {
        anchor = at;
        matchLen = term.length;
      }
    }
  } else {
    for (const term of terms) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = new RegExp(escaped, 'i').exec(text);
      if (match && (anchor === -1 || match.index < anchor)) {
        anchor = match.index;
        matchLen = match[0].length;
      }
    }
  }
  if (anchor === -1 || matchLen === 0) return undefined;
  const start = Math.max(0, anchor - SNIPPET_MARGIN);
  const end = Math.min(text.length, anchor + matchLen + SNIPPET_MARGIN);
  const head = start > 0 ? '…' : '';
  const tail = end < text.length ? '…' : '';
  const before = escapeHtml(text.slice(start, anchor));
  const hit = escapeHtml(text.slice(anchor, anchor + matchLen));
  const after = escapeHtml(text.slice(anchor + matchLen, end));
  return `${head}${before}<mark>${hit}</mark>${after}${tail}`;
}

/** Runs the search over the manager's live notes. Title matches rank
 * above body matches; within a tier, more term hits rank higher and
 * ties break by recency. */
function runSearch(tabs: readonly NoteTab[], rawQuery: string): SearchHit[] {
  const query = rawQuery.trim().replace(/\s+/g, ' ').toLowerCase();
  if (query === '') return [];
  const terms = query.split(' ').filter((term) => term !== '');
  if (terms.length === 0) return [];

  const hits: SearchHit[] = [];
  for (const tab of tabs) {
    // getTabs() answers LIVE notes only — the trash's graves ride their
    // own store, so a deleted note's words never surface here.
    const title = deriveTabTitle(tab);
    const lowerTitle = fold(title);
    const body = notePlainText(tab.content, tab.noteType);
    const lowerBody = fold(body);

    const allHit = terms.every((term) => lowerTitle.includes(term) || lowerBody.includes(term));
    if (!allHit) continue;
    const titleHits = terms.filter((term) => lowerTitle.includes(term)).length;
    const bodyHits = terms.filter((term) => lowerBody.includes(term)).length;

    if (titleHits === terms.length) {
      hits.push({ tab, title, where: 'title', bodyHits });
      continue;
    }
    const snippetHtml = snippetFor(body, lowerBody, terms);
    hits.push({ tab, title, where: 'body', snippetHtml, bodyHits });
  }

  hits.sort((a, b) => {
    if (a.where !== b.where) return a.where === 'title' ? -1 : 1;
    if (b.bodyHits !== a.bodyHits) return b.bodyHits - a.bodyHits;
    return b.tab.updatedAt - a.tab.updatedAt;
  });
  return hits.slice(0, MAX_RESULTS);
}

/** The empty-query face: every live note, newest first — the palette's
 * switcher tier. */
function allNotes(tabs: readonly NoteTab[]): NoteTab[] {
  return tabs
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_RESULTS);
}

let wired = false;

/**
 * Wires the unified search palette. Called once by app.ts (the
 * composition root) after the tab manager exists. Safe to call twice:
 * the second call is a no-op.
 */
export function initUnifiedSearch(deps: UnifiedSearchDeps): void {
  if (wired) return;
  wired = true;
  const { tabManager } = deps;

  const modal = document.getElementById('unifiedSearchModal');
  const input = document.getElementById('unifiedSearchInput') as HTMLInputElement | null;
  const resultsHost = document.getElementById('unifiedSearchResults');
  const emptyState = document.getElementById('unifiedSearchEmpty');
  const emptyText = document.getElementById('unifiedSearchEmptyText');
  const countHost = document.getElementById('unifiedSearchCount');
  if (!modal || !input || !resultsHost || !emptyState || !emptyText || !countHost) {
    return;
  }

  let debounceTimer: number | null = null;
  /** The row the arrows currently name (index into the built rows). */
  let cursor = -1;

  const clearCursor = (): void => {
    const rows = resultsHost.querySelectorAll<HTMLElement>('.us-row');
    rows.forEach((row) => {
      row.classList.remove('is-cursor');
      row.setAttribute('aria-selected', 'false');
    });
    cursor = -1;
  };

  const setCursor = (index: number): void => {
    const rows = Array.from(resultsHost.querySelectorAll<HTMLElement>('.us-row'));
    if (rows.length === 0) return;
    const next = Math.max(0, Math.min(rows.length - 1, index));
    rows.forEach((row, i) => {
      const on = i === next;
      row.classList.toggle('is-cursor', on);
      row.setAttribute('aria-selected', String(on));
    });
    cursor = next;
    // jsdom-grade embeds have no layout to scroll — the guard is for the
    // test runtime; a real browser always has the method.
    rows[cursor].scrollIntoView?.({ block: 'nearest' });
  };

  /** Opens the named note — the row's one action, shared by click and
   * Enter. The manager flushes the live editor first (the whole-pad
   * export's discipline): the search saw the model, the switch lands
   * on the truth. */
  const openHit = (noteId: string): void => {
    // switchTo flushes the live editor itself (its first act), so the
    // search's model view and the landing surface agree.
    tabManager.switchTo(noteId);
    closeModal(modal);
  };

  const buildRow = (
    tab: NoteTab,
    title: string,
    where: 'title' | 'body' | 'none',
    snippetHtml?: string,
    isCurrent = false,
  ): string => {
    const icon = typeIcon(normalizeNoteType(tab.noteType));
    const label = typeLabel(normalizeNoteType(tab.noteType));
    // 'none' is the switcher face — nothing was searched, so only the
    // active note gets a quiet "current" marker.
    const whereBadge =
      where === 'title'
        ? '<span class="us-where us-where--title">in title</span>'
        : where === 'body'
          ? '<span class="us-where">in note</span>'
          : isCurrent
            ? '<span class="us-where us-where--current">current</span>'
            : '';
    const snippet =
      where === 'body' && snippetHtml !== undefined
        ? `<span class="us-snippet">${snippetHtml}</span>`
        : '';
    return (
      `<button type="button" class="us-row${isCurrent ? ' is-current' : ''}" role="option" data-note-id="${escapeHtml(tab.id)}" aria-selected="false">` +
      `<span class="us-row-icon" aria-hidden="true">${icon}</span>` +
      `<span class="us-row-main"><span class="us-row-title">${escapeHtml(title)}</span>${snippet}</span>` +
      `<span class="us-row-meta">${whereBadge}<span class="us-kind">${label}</span></span>` +
      `</button>`
    );
  };

  const activeId = (): string | undefined => tabManager.getActive?.()?.id;

  const paintSwitcher = (): void => {
    const tabs = allNotes(tabManager.getTabs());
    const currentId = activeId();
    clearCursor();
    emptyState.hidden = tabs.length > 0;
    emptyText.textContent =
      tabManager.getTabs().length === 0 ? 'No notes yet — the pad is empty.' : 'No notes match.';
    resultsHost.innerHTML = tabs
      .map((tab) => buildRow(tab, deriveTabTitle(tab), 'none', undefined, tab.id === currentId))
      .join('');
    countHost.textContent =
      tabs.length === 0 ? '' : `${tabs.length} note${tabs.length === 1 ? '' : 's'}`;
  };

  const paintResults = (query: string): void => {
    const hits = runSearch(tabManager.getTabs(), query);
    const currentId = activeId();
    clearCursor();
    if (hits.length === 0) {
      resultsHost.innerHTML = '';
      emptyState.hidden = false;
      emptyText.textContent = `No note contains “${query.trim()}”.`;
      countHost.textContent = '';
      return;
    }
    emptyState.hidden = true;
    resultsHost.innerHTML = hits
      .map((hit) =>
        buildRow(hit.tab, hit.title, hit.where, hit.snippetHtml, hit.tab.id === currentId),
      )
      .join('');
    countHost.textContent = `${hits.length} match${hits.length === 1 ? '' : 'es'}`;
  };

  const runQuery = (): void => {
    const query = input.value;
    if (query.trim() === '') {
      paintSwitcher();
    } else {
      paintResults(query);
    }
  };

  input.addEventListener('input', () => {
    if (debounceTimer !== null) window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      runQuery();
    }, SEARCH_DEBOUNCE_MS);
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setCursor(cursor < 0 ? 0 : cursor + 1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setCursor(cursor <= 0 ? 0 : cursor - 1);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const rows = Array.from(resultsHost.querySelectorAll<HTMLElement>('.us-row'));
      if (rows.length === 0) return;
      const index = cursor >= 0 && cursor < rows.length ? cursor : 0;
      const id = rows[index].dataset.noteId;
      if (id) openHit(id);
    }
  });

  // ONE delegated activation binding for the dynamic rows — the
  // listener-lifecycle rules (innerHTML children carry no listeners).
  resultsHost.addEventListener('click', (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('.us-row');
    const id = row?.dataset.noteId;
    if (id) openHit(id);
  });

  // Every open paints fresh — a stale list from the last session is a
  // lie about the pad's current state. The input keeps its text across
  // opens within a session (the shortcuts sheet's own memory) but the
  // RESULTS always follow it.
  modal.addEventListener('show.bs.modal', () => {
    runQuery();
    setCursor(-1);
  });
  modal.addEventListener('shown.bs.modal', () => {
    input.focus();
    input.select();
  });
  modal.addEventListener('hidden.bs.modal', () => {
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  });

  /** The one open path — prefill optional. A prefill lands in the field
   * and the results follow it immediately. */
  const open = (prefill?: string): void => {
    if (typeof prefill === 'string') {
      input.value = prefill;
    }
    if (modal.classList.contains('in')) {
      runQuery();
      input.focus();
      input.select();
      return;
    }
    const opener =
      document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    closeAllModals();
    openModal(modal, opener);
  };

  const toggle = (): void => {
    if (modal.classList.contains('in')) {
      closeModal(modal);
      return;
    }
    open();
  };

  // The seam the manager exposes (the rail search launcher & callers):
  // the manager owns the hook, this module fills it. No import cycle —
  // tabs.ts knows only the callback shape.
  tabManager.setDeepSearchOpener(open);
  setUnifiedSearchHandle({ open, toggle });
}

/** The palette's handle for the app-global chord dispatcher. */
export interface UnifiedSearchHandle {
  open(prefill?: string): void;
  toggle(): void;
}

let handle: UnifiedSearchHandle | null = null;

/** Registers the singleton handle (composition root only). */
export function setUnifiedSearchHandle(next: UnifiedSearchHandle): void {
  handle = next;
}

/** The chord dispatcher's entry — a no-op before init (a chord that
 * arrives before boot finished is dropped, like every other surface). */
export function openUnifiedSearch(prefill?: string): void {
  handle?.open(prefill);
}

/** Toggles the unified search modal open or closed. */
export function toggleUnifiedSearch(): void {
  handle?.toggle();
}
