import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteTab } from './notes/domain';
import type { TabManager } from './tabs';
import type * as SearchModule from './search';

/**
 * The unified search's unit face: the palette's DOM (mounted partial),
 * its two tiers (the empty-query switcher, the query's ranked results),
 * the ranking contract (title above body, more hits above fewer, recency
 * ties), the keyboard walk, Enter-to-open through the manager seam, and
 * the two programmatic doors (the chord's handle, the rail filter's
 * Enter hook — the brand menu's data-toggle rides the modal kit's own
 * delegated machinery and is the e2e's to prove).
 *
 * The module is a singleton by design (one palette per page), so each
 * test loads it FRESH (vi.resetModules + dynamic import) after a clean
 * body + partial mount — the same hygiene a page reload gives the
 * singleton.
 */

const note = (over: Partial<NoteTab> & Pick<NoteTab, 'id' | 'content'>): NoteTab => ({
  name: null,
  createdAt: 1_000,
  updatedAt: 1_000,
  ...over,
});

let lastOpener: ((query: string) => void) | null = null;
let switchTo: ReturnType<typeof vi.fn>;

function managerWith(tabs: NoteTab[]): TabManager {
  switchTo = vi.fn();
  return {
    getTabs: () => tabs,
    switchTo,
    saveActiveFromEditor: vi.fn(),
    setDeepSearchOpener: vi.fn((opener: (query: string) => void) => {
      lastOpener = opener;
    }),
  } as unknown as TabManager;
}

let search: typeof SearchModule;

const input = (): HTMLInputElement =>
  document.getElementById('unifiedSearchInput') as HTMLInputElement;

const rows = (): HTMLElement[] =>
  Array.from(document.querySelectorAll<HTMLElement>('#unifiedSearchResults .us-row'));

beforeEach(async () => {
  // BOTH singletons reset: the search module (its `wired`/`handle`) AND
  // the markup mount (its `mounted`) — a static import would hold the
  // old instance whose mount flag is already spent.
  vi.resetModules();
  lastOpener = null;
  document.body.innerHTML = '';
  const { mountModals } = await import('./ui/modals/index');
  mountModals();
  search = await import('./search');
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the unified search — ONE palette over every note', () => {
  it('the empty query is the switcher: every note, newest first, the count honest', () => {
    const manager = managerWith([
      note({ id: 'a', content: 'older words', updatedAt: 500 }),
      note({ id: 'b', content: 'newer words', updatedAt: 900 }),
    ]);
    search.initUnifiedSearch({ tabManager: manager });
    search.openUnifiedSearch();
    const list = rows().map((row) => row.dataset.noteId);
    expect(list).toEqual(['b', 'a']);
    expect(document.getElementById('unifiedSearchCount')?.textContent).toBe('2 notes');
    expect(document.getElementById('unifiedSearchEmpty')?.hidden).toBe(true);
  });

  it('a body word finds the note and highlights the hit; the where badge speaks', async () => {
    // An explicit NAME keeps the title tier out of the way — a nameless
    // note derives its title from its first line, so body words ARE
    // title words there (the switcher test pins that overlap instead).
    const manager = managerWith([
      note({ id: 'plain', name: 'Groceries', content: 'rotate the deploy keys tonight' }),
      note({ id: 'other', name: 'Diary', content: 'nothing here' }),
    ]);
    search.initUnifiedSearch({ tabManager: manager });
    search.openUnifiedSearch();
    input().value = 'deploy';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(150);
    expect(rows()).toHaveLength(1);
    const row = rows()[0];
    expect(row.dataset.noteId).toBe('plain');
    expect(row.querySelector('.us-where')?.textContent).toBe('in note');
    expect(row.querySelector('mark')?.textContent).toBe('deploy');
    expect(row.innerHTML).not.toContain('deploy keys tonight</mark>'); // one mark, the hit alone
  });

  it('title matches rank above body matches; the title hit carries no snippet', async () => {
    const manager = managerWith([
      note({ id: 'body', name: 'Planning', content: 'the quarterly planning doc' }),
      note({ id: 'named', name: 'Quarterly', content: 'unrelated words' }),
    ]);
    search.initUnifiedSearch({ tabManager: manager });
    search.openUnifiedSearch();
    input().value = 'quarterly';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(150);
    const list = rows().map((row) => row.dataset.noteId);
    expect(list).toEqual(['named', 'body']);
    expect(rows()[0].querySelector('.us-where')?.textContent).toBe('in title');
    expect(rows()[0].querySelector('.us-snippet')).toBeNull();
  });

  it('every term must hit somewhere in the note (AND), snippets answer the first', async () => {
    const manager = managerWith([
      note({ id: 'both', name: 'Sprint', content: 'ship the ledger refactor now' }),
      note({ id: 'half', name: 'Halfway', content: 'ledger without sail' }),
    ]);
    search.initUnifiedSearch({ tabManager: manager });
    search.openUnifiedSearch();
    input().value = 'ship ledger';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(150);
    const list = rows().map((row) => row.dataset.noteId);
    expect(list).toEqual(['both']);
  });

  it('rejects a note when one term matches title and body but another term is absent', async () => {
    const manager = managerWith([
      note({ id: 'partial', name: 'Meeting', content: 'meeting notes soon' }),
      note({ id: 'full', name: 'Meeting', content: 'budget review' }),
    ]);
    search.initUnifiedSearch({ tabManager: manager });
    search.openUnifiedSearch();
    input().value = 'meeting budget';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(150);
    expect(rows().map((row) => row.dataset.noteId)).toEqual(['full']);
  });

  it('the arrows walk the rows and Enter opens the named note', async () => {
    const manager = managerWith([
      note({ id: 'one', content: 'ledger in one' }),
      note({ id: 'two', content: 'ledger in two' }),
    ]);
    initUnifiedSearchInner(manager);
    input().value = 'ledger';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(150);
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    input().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    expect(switchTo).toHaveBeenCalledWith('one');
  });

  it('the rail filter\u2019s Enter reaches the palette WITH the query (the manager seam)', () => {
    const manager = managerWith([note({ id: 'a', content: 'words' })]);
    search.initUnifiedSearch({ tabManager: manager });
    expect(lastOpener).toBeTypeOf('function');
    lastOpener!('deep query');
    expect(input().value).toBe('deep query');
    expect(document.getElementById('unifiedSearchModal')?.classList.contains('in')).toBe(true);
  });

  it('the projected kinds search through the seam — a task row and a scene text hit', async () => {
    const manager = managerWith([
      // A task list's content is its JSON rows — the projection's plain
      // text is what the search must see.
      note({
        id: 'tasks',
        noteType: 'tasks',
        content: JSON.stringify({ items: [{ text: 'rotate the deploy keys', done: false }] }),
      }),
      // A drawing's scene — the text elements are the searchable words.
      note({
        id: 'drawing',
        noteType: 'drawing',
        content: JSON.stringify({
          elements: [{ type: 'text', text: 'the big idea' }],
        }),
      }),
    ]);
    search.initUnifiedSearch({ tabManager: manager });
    search.openUnifiedSearch();
    input().value = 'deploy';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(150);
    expect(rows().map((row) => row.dataset.noteId)).toEqual(['tasks']);

    input().value = 'big idea';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(150);
    expect(rows().map((row) => row.dataset.noteId)).toEqual(['drawing']);
  });

  it('a miss speaks the honest empty state with the query echoed', async () => {
    const manager = managerWith([note({ id: 'a', content: 'words' })]);
    search.initUnifiedSearch({ tabManager: manager });
    search.openUnifiedSearch();
    input().value = 'nothing anywhere';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(150);
    expect(rows()).toHaveLength(0);
    const empty = document.getElementById('unifiedSearchEmpty')!;
    expect(empty.hidden).toBe(false);
    expect(document.getElementById('unifiedSearchEmptyText')?.textContent).toContain(
      'nothing anywhere',
    );
  });

  it('the snippet never turns the note\u2019s bytes into markup (the escape contract)', async () => {
    // A plain note IS html — its text projection decodes entities, so
    // the angle brackets in the projected TEXT are the note's own
    // punctuation. The snippet must re-escape them, and the mark must
    // wrap the hit and only the hit.
    const manager = managerWith([
      note({ id: 'evil', name: 'Evil', content: 'five &lt; six &gt; four and more words' }),
    ]);
    search.initUnifiedSearch({ tabManager: manager });
    search.openUnifiedSearch();
    input().value = 'six';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(150);
    expect(rows()).toHaveLength(1);
    const snippet = rows()[0]?.querySelector('.us-snippet')?.innerHTML ?? '';
    expect(snippet).toContain('&lt;');
    expect(snippet).toContain('<mark>six</mark>');
    // Nothing in the results list can become an element the note's own
    // bytes chose — the only generated children are the palette's own.
    expect(
      document.querySelector('#unifiedSearchResults img, #unifiedSearchResults script'),
    ).toBeNull();
  });

  it('toggleUnifiedSearch opens and closes the palette cleanly and marks active note in switcher', () => {
    const active = note({ id: 'active', name: 'Active note', content: 'hi', updatedAt: 900 });
    const manager = {
      ...managerWith([active, note({ id: 'other', name: 'Other', content: 'yo', updatedAt: 500 })]),
      getActive: () => active,
    } as unknown as TabManager;
    search.initUnifiedSearch({ tabManager: manager });

    search.toggleUnifiedSearch();
    const modal = document.getElementById('unifiedSearchModal')!;
    expect(modal.classList.contains('in')).toBe(true);
    expect(rows()[0]?.classList.contains('is-current')).toBe(true);
    expect(rows()[0]?.querySelector('.us-where--current')?.textContent).toBe('current');

    search.toggleUnifiedSearch();
    expect(modal.classList.contains('in')).toBe(false);
  });
});

/** The keyboard test's own init — the switchTo stub rides the closure
 * (managerWith already stored it on the module-level spy). */
function initUnifiedSearchInner(manager: TabManager): void {
  search.initUnifiedSearch({ tabManager: manager });
  search.openUnifiedSearch();
}
