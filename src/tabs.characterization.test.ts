/**
 * Characterization suite for the note pipeline in tabs.ts — the safety net
 * the editor revamp will run on.
 *
 * Unlike tabs.test.ts (spec-style: what the functions SHOULD do), this file
 * pins what the functions ACTUALLY do today, quirk for quirk, so any
 * refactor (EditorPort extraction, ProseMirror/TipTap adapter, storage
 * reshapes) that changes observable behaviour fails loudly here.
 *
 * Everything in this file was written against the behaviour of the live app
 * at commit 44e8b11. If a test here fails after an intentional behaviour
 * change, update the test in the same commit and say why in the message.
 */
import 'fake-indexeddb/auto';
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { $ } from './lib/q';

import {
  deriveTabTitle,
  escapeHtml,
  getActiveNoteExportBody,
  setTabManager,
  htmlToText,
  legacyTextToHtml,
  sanitizeNoteHtml,
  TabManager,
  type NoteTab,
} from './tabs';
import {
  flushPendingWrites,
  loadNotes,
  resetStorageForTests,
  saveNotes,
  storageReady,
  whenNotesIdle,
  type StoredNoteTab,
} from './storage';

// The confirm dialog is modal UI — mocked so close-with-content paths
// can be driven.
vi.mock('./ui/dialog', () => ({
  confirmDialog: vi.fn(() => Promise.resolve(false)),
}));

import { confirmDialog } from './ui/dialog';
// The surface registry's type-keyed layer — the remote-apply tests
// register throwaway surfaces for probe note types (never the drawing's:
// its real surface mounts the vendor, and the vendor is pinned by the
// drawing suites).
import { opaqueNoteSurface, registerNoteSurfaceForType } from './editor/surface';
// The markdown renderer rides its lazy chunk (editor/markdown/
// render-lazy.ts); the suite's rendered-body and type-conversion pins
// assert synchronously, so the engine is preloaded once up front —
// exactly the loaded state the app's displays and idle warm produce.
import { ensureMarkdownRenderer } from './editor/markdown/render-lazy';
import './testing/jsdom-shims';

beforeAll(async () => {
  await ensureMarkdownRenderer();
});

// A booted manager can leave a 400ms debounced persist (schedulePersist)
// armed when its test ends. That trailing save can fire inside the NEXT
// test's boot window, where resetNotesForTests has just wiped the diff
// index — the stale snapshot then re-writes every row it holds as if new,
// resurrecting the previous test's tabs into the fresh store (the CI
// duplicateNote flake: 4 tabs instead of 3). Track every manager here and
// cancel the pending write in the afterEach below.
const liveManagers: TabManager[] = [];
function trackManager(manager: TabManager): TabManager {
  liveManagers.push(manager);
  return manager;
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

function mountEditorDom(): void {
  document.body.innerHTML = `
    <div id="tabStripTabs"></div>
    <div id="addTab"></div>
    <div id="tabRailCount"></div>
    <div id="note" contenteditable="true"></div>
    <div id="toast"></div>
  `;
}

/** Deletes the padify database so every test starts from an empty store. */
async function deleteDatabase(): Promise<void> {
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase('padify');
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
}

async function freshBoot(): Promise<void> {
  resetStorageForTests();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await deleteDatabase();
  localStorage.clear();
  await storageReady();
}

/**
 * Flush write-behind persists to IndexedDB, then re-hydrate the storage
 * layer. loadNotes() deliberately serves the BOOT-time snapshot (it never
 * re-reads the store), so reading back what the app persisted requires a
 * re-boot — exactly what storage.test.ts does.
 */
async function flushAndReboot(): Promise<void> {
  flushPendingWrites();
  // Settle every in-flight IndexedDB write BEFORE the reset drops the
  // await-handles — a transaction still committing at hydrate time is
  // indistinguishable from a stale cross-test write.
  await whenNotesIdle();
  resetStorageForTests();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await storageReady();
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mountEditorDom();
  await freshBoot();
});

afterEach(() => {
  // A debounced persist must never outlive its test — see liveManagers.
  liveManagers.splice(0).forEach((manager) => manager.cancelPendingPersist());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// sanitizeNoteHtml — the security + content boundary
// ---------------------------------------------------------------------------

describe('sanitizeNoteHtml (characterization)', () => {
  it('passes every tag of the editor formatting subset through', () => {
    const subset =
      '<b>b</b><strong>s</strong><i>i</i><em>e</em><u>u</u><s>s</s>' +
      '<strike>k</strike><del>d</del><span>n</span><p>p</p><div>v</div>';
    expect(sanitizeNoteHtml(subset)).toBe(subset);
  });

  it('keeps br as a void element', () => {
    expect(sanitizeNoteHtml('a<br>b')).toBe('a<br>b');
  });

  it('strips every attribute from surviving tags — classes, styles, handlers', () => {
    expect(sanitizeNoteHtml('<b class="x" id="y" style="color:red" onclick="evil()">hi</b>')).toBe(
      '<b>hi</b>',
    );
    expect(sanitizeNoteHtml('<div data-note="7">v</div>')).toBe('<div>v</div>');
  });

  it('a javascript: href cannot survive — the link is kept, the target is not', () => {
    // Policy change (rich text notes): the anchor is now part of the allowed
    // subset (the link button creates it), but its href is gated to safe
    // schemes. A hostile scheme loses the attribute, not the text.
    expect(sanitizeNoteHtml('<a href="javascript:alert(1)">click</a>')).toBe('<a>click</a>');
  });

  it('unwraps unknown tags to their text content', () => {
    expect(sanitizeNoteHtml('<custom-el>hey</custom-el>')).toBe('hey');
    expect(sanitizeNoteHtml('<h4>too deep</h4>')).toBe('too deep');
  });

  it('passes the rich text block subset through (h1-h3, lists, quote, pre)', () => {
    const rich =
      '<h1>Title</h1><h2>Sub</h2><h3>Subsub</h3>' +
      '<ul><li>one</li><li>two</li></ul><ol><li>first</li></ol>' +
      '<blockquote>quoted</blockquote><pre>code()</pre>';
    expect(sanitizeNoteHtml(rich)).toBe(rich);
  });

  it('keeps a[href] only for safe schemes and no other attributes', () => {
    expect(sanitizeNoteHtml('<a href="https://padify.app">ok</a>')).toBe(
      '<a href="https://padify.app">ok</a>',
    );
    expect(sanitizeNoteHtml('<a href="mailto:x@y.z">mail</a>')).toBe(
      '<a href="mailto:x@y.z">mail</a>',
    );
    expect(sanitizeNoteHtml('<a href="#anchor">local</a>')).toBe('<a href="#anchor">local</a>');
    expect(sanitizeNoteHtml('<a href="/relative">rel</a>')).toBe('<a href="/relative">rel</a>');
    expect(sanitizeNoteHtml('<a href="data:text/html,evil">data</a>')).toBe('<a>data</a>');
    expect(
      sanitizeNoteHtml('<a href="https://x" target="_blank" class="c" onclick="evil()">t</a>'),
    ).toBe('<a href="https://x">t</a>');
  });

  it('script content vanishes whole — a program is never the note’s words', () => {
    // Was pinned as “unwraps to inert text” — the styled-paste path now
    // feeds foreign markup through the sanitizer, and unwrapping would
    // paste the program text itself into the note. The element AND its
    // content drop.
    expect(sanitizeNoteHtml('<script>alert(1)</script>')).toBe('');
  });

  it('drills into unknown wrappers and rescues allowed children', () => {
    // Policy update (tables, 2026-09): table markup is now part of the
    // stored subset, so the drill-down behavior moves to a genuinely
    // unknown wrapper — <section> is unwrapped, the <b> inside is kept.
    expect(sanitizeNoteHtml('<section><b>kept</b></section>')).toBe('<b>kept</b>');
    expect(sanitizeNoteHtml('<table><tr><td><b>kept</b></td></tr></table>')).toBe(
      '<table><tbody><tr><td><b>kept</b></td></tr></tbody></table>',
    );
  });

  it('iframe content drops whole (it is a raw-text element — never note words)', () => {
    // Was pinned as “comes back escaped” — same policy change as script:
    // embed/metadata elements drop with their content now that paste
    // feeds foreign markup through the sanitizer.
    expect(sanitizeNoteHtml('<iframe><b>inner</b></iframe>')).toBe('');
  });

  it('drops HTML comments entirely', () => {
    expect(sanitizeNoteHtml('a<!-- hidden -->b')).toBe('ab');
  });

  it('preserves nesting among allowed tags', () => {
    expect(sanitizeNoteHtml('<div><b>bold <i>both</i></b></div>')).toBe(
      '<div><b>bold <i>both</i></b></div>',
    );
  });

  it('keeps entity-escaped text escaped (no double-decoding round trip)', () => {
    expect(sanitizeNoteHtml('a &amp; b &lt;tag&gt;')).toBe('a &amp; b &lt;tag&gt;');
  });

  it('normalizes uppercase tags to lowercase serialization', () => {
    expect(sanitizeNoteHtml('<B>x</B><DIV>y</DIV>')).toBe('<b>x</b><div>y</div>');
  });

  it('returns the empty string for empty input', () => {
    expect(sanitizeNoteHtml('')).toBe('');
  });

  it('is idempotent — sanitizing twice equals sanitizing once', () => {
    const dirty =
      '<div class="row"><b style="x">keep</b><script>bad()</script><table><tr><td><i>deep</i></td></tr></table><!--c--></div>';
    const once = sanitizeNoteHtml(dirty);
    expect(sanitizeNoteHtml(once)).toBe(once);
  });

  it('survives deeply hostile nesting without throwing', () => {
    const hostile =
      '<div><div><div>' + '<b onclick=alert(1)>x</b>' + '</div></div></div><svg><circle/></svg>';
    expect(() => sanitizeNoteHtml(hostile)).not.toThrow();
    expect(sanitizeNoteHtml(hostile)).toBe('<div><div><div><b>x</b></div></div></div>');
  });
});

// ---------------------------------------------------------------------------
// htmlToText — titles, statistics, voice, share links all read through this
// ---------------------------------------------------------------------------

describe('htmlToText (characterization)', () => {
  it('joins block divs with a newline and never emits a leading one', () => {
    expect(htmlToText('<div>a</div><div>b</div>')).toBe('a\nb');
    expect(htmlToText('<div>only</div>')).toBe('only');
  });

  it('reads br as a newline inside a block', () => {
    expect(htmlToText('<div>line1<br>line2</div>')).toBe('line1\nline2');
  });

  it('emits a newline for an empty div (blank line in the note)', () => {
    expect(htmlToText('<div>a</div><div></div><div>b</div>')).toBe('a\n\nb');
  });

  it('keeps inline formatting tags invisible to the text', () => {
    expect(htmlToText('<b>a</b><i>b</i>c')).toBe('abc');
  });

  it('decodes entities', () => {
    expect(htmlToText('fish &amp; chips')).toBe('fish & chips');
  });

  it('includes text hidden inside unknown elements (incl. script bodies)', () => {
    // Quirk pinned on purpose: htmlToText has no notion of "non-visible"
    // elements. sanitizeNoteHtml is what defuses markup upstream.
    expect(htmlToText('<script>hidden()</script>visible')).toBe('hidden()visible');
  });

  it('treats rich block tags as line boundaries (h1-h3, li, blockquote, pre)', () => {
    expect(htmlToText('<h1>Title</h1><p>body</p>')).toBe('Title\nbody');
    expect(htmlToText('<ul><li>one</li><li>two</li></ul>')).toBe('one\ntwo');
    expect(htmlToText('<blockquote>quote</blockquote><p>end</p>')).toBe('quote\nend');
    expect(htmlToText('<pre>a()</pre><pre>b()</pre>')).toBe('a()\nb()');
  });
});

// ---------------------------------------------------------------------------
// deriveTabTitle — rail labels, share links, snapshots
// ---------------------------------------------------------------------------

describe('deriveTabTitle (characterization)', () => {
  const tab = (content: string, name: string | null = null): NoteTab => ({
    id: 't',
    name,
    content,
    createdAt: 0,
    updatedAt: 0,
  });

  it('treats a whitespace-only name as unnamed', () => {
    expect(deriveTabTitle(tab('<div>real</div>', '   '))).toBe('real');
  });

  it('skips blank and whitespace-only lines when deriving', () => {
    expect(deriveTabTitle(tab('<div><br></div><div>   </div><div>third</div>'))).toBe('third');
  });

  it('keeps a 42-char line whole and ellipsises a 43-char one to 42', () => {
    const line42 = 'x'.repeat(42);
    const line43 = 'y'.repeat(43);
    expect(deriveTabTitle(tab(`<div>${line42}</div>`))).toBe(line42);
    expect(deriveTabTitle(tab(`<div>${line43}</div>`))).toBe('y'.repeat(41) + '…');
  });

  it('trims the derived line before measuring', () => {
    expect(deriveTabTitle(tab('<div>   padded heading   </div>'))).toBe('padded heading');
  });
});

// ---------------------------------------------------------------------------
// legacyTextToHtml — one-time `note` key migration
// ---------------------------------------------------------------------------

describe('legacyTextToHtml (characterization)', () => {
  it('converts bold before italic on the same line', () => {
    expect(legacyTextToHtml('**bold** and *ital*')).toBe('<b>bold</b> and <i>ital</i>');
  });

  it('converts underline and strikethrough wrappers', () => {
    expect(legacyTextToHtml('__u__ ~~s~~')).toBe('<u>u</u> <s>s</s>');
  });

  it('leaves unclosed markers as literal text', () => {
    expect(legacyTextToHtml('**nope nope')).toBe('**nope nope');
  });

  it('quirk: a stray * pairs with a later one, even after an unclosed **', () => {
    // Pinned verbatim: '**nope *also nope' — the italic regex pairs the
    // second bold star with the star before "also". Documented here so the
    // editor revamp can decide whether to keep or fix it.
    expect(legacyTextToHtml('**nope *also nope')).toBe('*<i>nope </i>also nope');
  });

  it('never lets raw html through — it is escaped first', () => {
    expect(legacyTextToHtml('<img src=x onerror=alert(1)>')).toBe(
      escapeHtml('<img src=x onerror=alert(1)>'),
    );
  });

  it('markers do not match across newlines', () => {
    expect(legacyTextToHtml('**a\nb**')).toBe('**a\nb**');
  });
});

// ---------------------------------------------------------------------------
// TabManager — model, editor sync, strip, tombstones
// ---------------------------------------------------------------------------

describe('TabManager (characterization)', () => {
  const stored = (
    id: string,
    content: string,
    overrides: Partial<StoredNoteTab> = {},
  ): StoredNoteTab => ({
    id,
    name: null,
    content,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  });

  async function bootedManager(): Promise<TabManager> {
    const manager = trackManager(new TabManager($('#note')));
    await manager.init();
    return manager;
  }

  it('bootstraps a blank tab into empty storage and paints the editor', async () => {
    const manager = await bootedManager();

    expect(manager.getActive()).not.toBeNull();
    expect(document.getElementById('note')!.innerHTML).toBe('');
    expect(document.getElementById('tabRailCount')!.textContent).toBe('1');

    await flushAndReboot();
    const persisted = await loadNotes();
    expect(persisted.tabs).toHaveLength(1);
    expect(persisted.tabs[0].content).toBe('');
  });

  it('rehydrates stored tabs and sanitizes their html on the way in', async () => {
    saveNotes(
      {
        tabs: [stored('t1', '<b>clean</b>'), stored('t2', '<script>bad()</script><i>ok</i>')],
        trashed: [],
      },
      't1',
    );
    await flushAndReboot();

    const manager = await bootedManager();

    expect(manager.getActive()!.id).toBe('t1');
    const tabs = manager.exportForSync().tabs;
    // script content vanishes with the tag (never note words) — matches
    // the sanitizeNoteHtml characterization above.
    expect(tabs.find((t) => t.id === 't2')!.content).toBe('<i>ok</i>');
    expect(tabs).toHaveLength(2);
  });

  it('falls back to the first tab when the saved active id is unknown', async () => {
    saveNotes(
      { tabs: [stored('t1', '<b>one</b>'), stored('t2', '<b>two</b>')], trashed: [] },
      'gone',
    );
    await flushAndReboot();

    const manager = await bootedManager();
    expect(manager.getActive()!.id).toBe('t1');
  });

  it('switchTo writes the outgoing editor content back into its tab', async () => {
    saveNotes(
      { tabs: [stored('t1', '<b>one</b>'), stored('t2', '<b>two</b>')], trashed: [] },
      't1',
    );
    await flushAndReboot();
    const manager = await bootedManager();

    $('#note').html('<b>one edited</b>');
    manager.switchTo('t2', false);

    expect(manager.getActive()!.id).toBe('t2');
    expect(manager.exportForSync().tabs.find((t) => t.id === 't1')!.content).toBe(
      '<b>one edited</b>',
    );
    expect(document.getElementById('note')!.innerHTML).toBe('<b>two</b>');
  });

  it('addTab appends an empty active tab and resets the editor', async () => {
    const manager = await bootedManager();
    const before = manager.exportForSync().tabs.length;

    manager.addTab(false);

    expect(manager.exportForSync().tabs).toHaveLength(before + 1);
    expect(manager.getActive()!.content).toBe('');
    expect(document.getElementById('note')!.innerHTML).toBe('');
    expect(document.getElementById('tabRailCount')!.textContent).toBe(String(before + 1));
  });

  it('closes an empty tab immediately with no confirm dialog', async () => {
    const manager = await bootedManager();
    manager.addTab(false);
    const emptyId = manager.getActive()!.id;

    manager.switchTo(manager.exportForSync().tabs[0].id, false);
    // (fire the close through the public path via strip click simulation)
    $(`#tabStripTabs .tab-strip-tab[data-tab-id="${emptyId}"] .tab-strip-close`).trigger('click');

    expect(confirmDialog).not.toHaveBeenCalled();
    expect(manager.exportForSync().tabs.some((t) => t.id === emptyId)).toBe(false);
    // The untouched tab closes like a window: no VISIBLE grave (nothing
    // the trash could give back), but the sync's delete row still rides —
    // an emptied note must die remotely too, or a merge resurrects it.
    expect(manager.getTrashed().some((entry) => entry.id === emptyId)).toBe(false);
    const row = manager.exportForSync().trashed.find((entry) => entry.id === emptyId);
    expect(row?.purged).toBe(true);
  });

  it('trashes a content tab with NO confirm — the trash is the undo path', async () => {
    const manager = await bootedManager();
    const contentId = manager.getActive()!.id;
    $('#note').html('<b>precious words</b>');

    $(`#tabStripTabs .tab-strip-tab[data-tab-id="${contentId}"] .tab-strip-close`).trigger('click');

    // The pre-trash flow asked "Close this tab?" because closing was
    // destructive; a restorable delete makes the ask theater.
    expect(confirmDialog).not.toHaveBeenCalled();
    expect(manager.exportForSync().tabs.some((t) => t.id === contentId)).toBe(false);
    const grave = manager.getTrashed().find((entry) => entry.id === contentId);
    expect(grave).toBeDefined();
    expect(grave?.content).toContain('precious words');
  });

  it('closing the last tab leaves a fresh empty one active', async () => {
    const manager = await bootedManager();
    const onlyId = manager.getActive()!.id;
    $('#note').html(''); // make it empty so no confirm is needed

    $(`#tabStripTabs .tab-strip-tab[data-tab-id="${onlyId}"] .tab-strip-close`).trigger('click');

    const tabs = manager.exportForSync().tabs;
    expect(tabs).toHaveLength(1);
    expect(tabs[0].id).not.toBe(onlyId);
    expect(manager.getActive()!.content).toBe('');
  });

  it('records a trash entry on close and restores it under the same id', async () => {
    const manager = await bootedManager();
    manager.addTab(false);
    const extraId = manager.getActive()!.id;
    // The trash+restore round trip needs a grave with bytes: an untouched
    // tab now closes ephemerally (no visible grave, no restore), so this
    // note carries words.
    $('#note').html('<b>restorable words</b>');

    $(`#tabStripTabs .tab-strip-tab[data-tab-id="${extraId}"] .tab-strip-close`).trigger('click');
    const grave = manager.exportForSync().trashed.find((entry) => entry.id === extraId);
    expect(grave).toBeDefined();
    expect(typeof grave!.deletedAt).toBe('number');

    // The restore round trip: same id back in the strip, trash entry gone.
    expect(manager.restoreNote(extraId)).toBe(true);
    expect(manager.exportForSync().tabs.some((t) => t.id === extraId)).toBe(true);
    expect(manager.exportForSync().trashed.some((entry) => entry.id === extraId)).toBe(false);
  });

  it('rename commits on Enter and updates the strip label', async () => {
    const manager = await bootedManager();
    const tabId = manager.getActive()!.id;

    manager.switchTo(tabId, false); // ensure active strip element exists
    // The strip binds NATIVE listeners, so dispatch a real bubbling event.
    $(`#tabStripTabs .tab-strip-tab[data-tab-id="${tabId}"]`)
      .get(0)!
      .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));

    const input = $('#tabStripTabs .tab-strip-rename');
    expect(input).toHaveLength(1);

    input.val('My recipe');
    input.get(0)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    expect(manager.getActive()!.name).toBe('My recipe');
    expect($(`#tabStripTabs .tab-strip-tab[data-tab-id="${tabId}"] .tab-strip-title`).text()).toBe(
      'My recipe',
    );
  });

  it('cycles forward and backward with wraparound', async () => {
    saveNotes(
      {
        tabs: [stored('t1', 'one'), stored('t2', 'two'), stored('t3', 'three')],
        trashed: [],
      },
      't2',
    );
    await flushAndReboot();
    const manager = await bootedManager();
    expect(manager.getActive()!.id).toBe('t2');

    manager.cycle(1);
    expect(manager.getActive()!.id).toBe('t3');
    manager.cycle(1);
    expect(manager.getActive()!.id).toBe('t1');
    manager.cycle(-1);
    expect(manager.getActive()!.id).toBe('t3');
    manager.cycle(-1);
    expect(manager.getActive()!.id).toBe('t2');
  });

  it('marks changed tabs dirty for the sync payload and unmarks nothing silently', async () => {
    saveNotes({ tabs: [stored('t1', 'one'), stored('t2', 'two')], trashed: [] }, 't1');
    await flushAndReboot();
    const manager = await bootedManager();

    expect(manager.exportForSync().dirty).toEqual([]);

    $('#note').html('new words');
    manager.saveActiveFromEditor();

    expect(manager.exportForSync().dirty).toEqual(['t1']);
  });

  it('saveActiveFromEditor is a no-op when the editor content is unchanged', async () => {
    saveNotes({ tabs: [stored('t1', '<b>same</b>')], trashed: [] }, 't1');
    await flushAndReboot();
    const manager = await bootedManager();

    $('#note').html('<b>same</b>');
    manager.saveActiveFromEditor();

    expect(manager.exportForSync().dirty).toEqual([]);
  });

  it('debounces typing persistence — two keystrokes inside 400ms persist once', async () => {
    vi.useFakeTimers();
    const manager = await bootedManager();
    const fired: string[] = [];
    manager.addPersistListener((payload) => fired.push(String(payload.tabs.length)));

    $('#note').html('keystroke one');
    manager.saveActiveFromEditor();
    $('#note').html('keystroke one two');
    manager.saveActiveFromEditor();

    vi.advanceTimersByTime(399);
    expect(fired).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(fired).toEqual(['1']);
  });

  it('notifies persist listeners with a full sync snapshot on every persist', async () => {
    const manager = await bootedManager();
    const payloads: ReturnType<typeof manager.exportForSync>[] = [];
    manager.addPersistListener((payload) => payloads.push(payload));

    manager.addTab(false);

    expect(payloads.length).toBeGreaterThanOrEqual(1);
    const last = payloads[payloads.length - 1];
    expect(last.tabs).toHaveLength(2);
    expect(last.tabs[1].content).toBe('');
  });

  it('getActiveText reads the editor surface and normalizes nbsp to spaces', async () => {
    const manager = await bootedManager();
    $('#note').html('a&nbsp;b');

    const text = manager.getActiveText();
    expect(text).toContain('a');
    expect(text).toContain('b');
    expect(text).not.toContain('\u00a0');
  });

  it('getActiveText treats a whitespace-only surface as empty (no phantom character)', async () => {
    const manager = await bootedManager();

    // The empty states a delete-all leaves behind: a bare <br>, a block
    // skeleton, whitespace-only text and the styled-caret zero-width run.
    $('#note').html('<br>');
    expect(manager.getActiveText()).toBe('');
    $('#note').html('<div><br></div>');
    expect(manager.getActiveText()).toBe('');
    $('#note').html('<div>   </div>');
    expect(manager.getActiveText()).toBe('');
    $('#note').html('<span>\u200B</span>');
    expect(manager.getActiveText()).toBe('');

    // Real content keeps its newlines.
    $('#note').html('line one\nline two');
    expect(manager.getActiveText()).toBe('line one\nline two');
  });

  it('applyExternalMerge replaces the model, re-sanitizes, and repaints a FOCUSED editor on the same note', async () => {
    // Changed 2026-12-31 (the sync-engine audit): this test used to pin
    // "editor not clobbered: user was focused" — the model held the cloud's
    // bytes while the focused editor kept its pre-merge bytes. Those two
    // could not both be true for long: the next capture read the editor's
    // stale bytes back into the model as a NEWER edit, the push landed, and
    // the other device's words were reverted everywhere with no record
    // anywhere (e7ad4be fixed exactly this mechanism for parked conflicts;
    // the plain remote-won case kept it). A content change on the open
    // note now repaints under the caret — the cycle captured the typist's
    // words before the merge, so the repaint costs the caret its place,
    // never a word.
    const manager = await bootedManager();
    const activeId = manager.getActive()!.id;
    $('#note').trigger('focus');
    $('#note').html('<b>user is typing here</b>');

    manager.applyExternalMerge([
      stored(activeId, '<div>fresh from the cloud</div>', { updatedAt: 999 }),
    ]);

    expect(manager.exportForSync().tabs).toHaveLength(1);
    // The model holds the merged (sanitized) row…
    expect(manager.getActive()!.content).toBe('<div>fresh from the cloud</div>');
    // …and so does the editor — the stale bytes are gone from the DOM.
    expect(document.getElementById('note')!.innerHTML).toContain('fresh from the cloud');
    expect(document.getElementById('note')!.innerHTML).not.toContain('user is typing here');
    // The capture that follows (the 500ms input debounce, the next cycle's
    // pre-merge capture) finds nothing to write: the cloud's words stand.
    manager.saveActiveFromEditor();
    expect(manager.getActive()!.content).toBe('<div>fresh from the cloud</div>');
    expect(manager.exportForSync().dirty).toEqual([]);
  });

  it('applyExternalMerge repaints a same-note change while a DESCENDANT holds focus (markdown/PiP shape)', async () => {
    // The Markdown host never holds the caret itself — the caret lives in a
    // nested editing root (a textarea child, structurally identical to the
    // PiP window's moved container). Focus INSIDE #note is still a typist:
    // the old guard deferred the repaint to it and let the next capture
    // revert the cloud's words (see the test above).
    const manager = await bootedManager();
    const activeId = manager.getActive()!.id;
    $('#note').html('<div>surface</div>');
    const nested = document.createElement('textarea');
    document.getElementById('note')!.appendChild(nested);
    nested.focus(); // focus is INSIDE #note, not on it

    manager.applyExternalMerge([
      stored(activeId, '<div>fresh from the cloud</div>', { updatedAt: 999 }),
    ]);

    expect(document.getElementById('note')!.innerHTML).toContain('fresh from the cloud');
    expect(manager.getActive()!.content).toBe('<div>fresh from the cloud</div>');
  });

  it('applyExternalMerge leaves the editor alone when the open note’s bytes did not move', async () => {
    // The deferral's honest residue: a merge that changed OTHER notes (or
    // only the open note’s title) must not disturb the typist — the
    // editor’s bytes already equal the model’s, so there is nothing to
    // paint and the caret keeps its place.
    const manager = await bootedManager();
    const activeId = manager.getActive()!.id;
    $('#note').trigger('focus');
    $('#note').html('<b>user is typing here</b>');
    manager.saveActiveFromEditor();
    const htmlBefore = document.getElementById('note')!.innerHTML;

    manager.applyExternalMerge([
      stored(activeId, '<b>user is typing here</b>', { updatedAt: 999, name: 'Renamed elsewhere' }),
    ]);

    expect(document.getElementById('note')!.innerHTML).toBe(htmlBefore);
    expect(manager.getActive()!.name).toBe('Renamed elsewhere');
  });

  it('applyExternalMerge recreates a blank tab when the merge empties the list', async () => {
    const manager = await bootedManager();

    manager.applyExternalMerge([]);

    const tabs = manager.exportForSync().tabs;
    expect(tabs).toHaveLength(1);
    expect(tabs[0].content).toBe('');
  });

  it('applyExternalMerge repaints the editor on an identity change even while focused', async () => {
    // The active note was closed on another device: the merge removed it and
    // fell back to another tab. The stale editor DOM (the deleted note's
    // words) must NOT survive to be captured into the newly-active tab —
    // that was cross-note contamination. The repaint is forced, typing or
    // not, because the merge already rescued the unpushed words.
    const manager = await bootedManager();
    const first = manager.getActive()!;
    manager.addTab(false);
    const second = manager.getActive()!;
    manager.switchTo(first.id, false);
    $('#note').html('<b>typing into the doomed note</b>');
    $('#note').trigger('focus'); // the typist holds the caret

    manager.applyExternalMerge([stored(second.id, '<div>the survivor</div>')]);

    // The survivor is active and the editor paints IT — not the stale DOM.
    expect(manager.getActive()!.id).toBe(second.id);
    expect(document.getElementById('note')!.innerHTML).toContain('the survivor');
  });

  it('applyExternalMerge lands a same-note change through the surface’s quiet remote path', async () => {
    // The drawing canvas (and any surface that offers applyRemote) takes
    // another device's change without the note-switch repaint — no history
    // wipe, no viewport jump — even while the user holds focus inside it.
    // The focus rule exists to protect a typist from a repaint; the quiet
    // path has nothing to protect against, so focus no longer defers it.
    const remoteType = 'remote-merge-probe';
    const applied: string[] = [];
    registerNoteSurfaceForType(remoteType, {
      kind: 'json',
      editable: true,
      display: vi.fn(),
      capture: vi.fn(() => null),
      visibleText: () => '',
      commit: () => false,
      clear: () => undefined,
      applyRemote: (_host, note) => {
        applied.push(note.content);
        return true;
      },
    });
    try {
      const manager = await bootedManager();
      manager.addTab(false, remoteType as never);
      const id = manager.getActive()!.id;
      manager.switchTo(id, false);
      $('#note').trigger('focus'); // the user is inside the surface

      manager.applyExternalMerge([stored(id, 'remote v2', { noteType: remoteType })]);

      expect(applied).toEqual(['remote v2']);
      expect(manager.getActive()!.content).toBe('remote v2');
    } finally {
      registerNoteSurfaceForType(remoteType, opaqueNoteSurface);
    }
  });

  it('a surface that declines the quiet path gets the repaint it always got', async () => {
    const remoteType = 'remote-merge-decliner';
    const display = vi.fn();
    registerNoteSurfaceForType(remoteType, {
      kind: 'json',
      editable: true,
      display,
      capture: vi.fn(() => null),
      visibleText: () => '',
      commit: () => false,
      clear: () => undefined,
      applyRemote: () => false,
    });
    try {
      const manager = await bootedManager();
      manager.addTab(false, remoteType as never);
      const id = manager.getActive()!.id;
      manager.switchTo(id, false);
      display.mockClear();

      manager.applyExternalMerge([stored(id, 'remote v2', { noteType: remoteType })]);

      expect(display).toHaveBeenCalledTimes(1);
    } finally {
      registerNoteSurfaceForType(remoteType, opaqueNoteSurface);
    }
  });

  it('applyExternalMerge repaints a FOCUSED editor when a conflict parks on the note', async () => {
    // The losing tab went on showing its pre-park bytes while the model
    // held the winning row; the next capture wrote them back as a NEWER
    // edit and the push reverted the winner on every device — its words
    // survived only inside this note's record. The cycle captured the
    // typist's bytes before the merge, so the record holds them; the
    // editor paints the row that won, under the badge.
    const manager = await bootedManager();
    const activeId = manager.getActive()!.id;
    $('#note').html('<b>user is typing here</b>');
    $('#note').trigger('focus'); // the typist holds the caret

    manager.applyExternalMerge([
      stored(activeId, 'the row that won', {
        updatedAt: 999,
        conflict: {
          kind: 'edit',
          detectedAt: 1,
          mine: { name: null, content: '<b>user is typing here</b>' },
          theirs: { name: null, content: 'the row that won', updatedAt: 999 },
        },
      }),
    ]);

    expect(manager.syncLedger.conflictOf(activeId)?.mine.content).toBe(
      '<b>user is typing here</b>',
    );
    expect(manager.getActive()!.content).toBe('the row that won');
    expect(document.getElementById('note')!.textContent).toContain('the row that won');
  });

  it('a merged-away active tab leaves no dirty id behind', async () => {
    const manager = await bootedManager();
    const first = manager.getActive()!;
    $('#note').html('<b>never confirmed</b>');
    manager.saveActiveFromEditor(); // first is now dirty

    manager.applyExternalMerge([]);

    expect(manager.exportForSync().dirty).not.toContain(first.id);
  });

  it('a merged-away tab leaves no dirty id, but a TRASHED one keeps its delete queued', async () => {
    const manager = await bootedManager();
    $('#note').html('<b>doomed words</b>');
    const goneId = manager.getActive()!.id;
    manager.requestCloseTab(goneId);
    expect(manager.exportForSync().dirty).toContain(goneId);

    // Any later merge (a remote change to some other note) must not drain
    // the delete from the dirty set: the durable unpushed flag on the
    // grave is what survives a reload that happens before the push lands.
    // The old cleanup built "alive" from the live tabs only, so the very
    // next merge un-durability'd every pending delete.
    manager.applyExternalMerge([stored('remote', '<b>their words</b>')]);

    expect(manager.exportForSync().dirty).toContain(goneId);
    expect(manager.exportForSync().trashed.find((entry) => entry.id === goneId)?.unpushed).toBe(
      true,
    );
  });

  it('the trash round-trips the merge base — a restored note can still three-way merge', async () => {
    // syncBase names the last version the cloud agreed to. It used to die
    // at the trash door (never persisted on graves, never rebuilt on
    // restore), so a restored note's next cross-device divergence parked a
    // review conflict instead of auto-merging — manufactured conflict
    // noise for exactly the notes people delete and restore.
    const base = { content: '<p>cloud agreed</p>', name: 'Kept name' };
    saveNotes(
      {
        tabs: [stored('t1', '<p>local edit</p>', { syncSeq: 7, syncBase: base })],
        trashed: [],
      },
      't1',
    );
    await flushAndReboot();

    const manager = await bootedManager();
    expect(manager.exportForSync().tabs.find((tab) => tab.id === 't1')?.syncBase).toEqual(base);
    manager.requestCloseTab('t1');
    await flushAndReboot();

    const second = await bootedManager();
    const grave = second.exportForSync().trashed.find((entry) => entry.id === 't1');
    expect(grave?.syncBase).toEqual(base); // survived the trash round trip

    expect(second.restoreNote('t1')).toBe(true);
    expect(second.exportForSync().tabs.find((tab) => tab.id === 't1')?.syncBase).toEqual(base);
  });

  it('closing an untouched tab closes it — no visible grave, no flash, an honest receipt', async () => {
    const manager = await bootedManager();
    const tab = manager.getActive()!;
    const flash = vi.fn();
    manager.addTrashListener(flash);

    manager.requestCloseTab(tab.id);

    // Nothing arrived in the trash (the placeholder is invisible), the
    // History button kept its clock, and the receipt says CLOSED.
    expect(flash).not.toHaveBeenCalled();
    expect(manager.getTrashed().find((grave) => grave.id === tab.id)).toBeUndefined();
    expect($('#toast').text()).toContain('closed.');
    expect($('#toast .toast-action')).toHaveLength(0); // nothing to undo
    // ...but the sync half ran: the delete row rides (a synced-but-emptied
    // note must die remotely, or the merge resurrects it).
    const row = manager.exportForSync().trashed.find((grave) => grave.id === tab.id);
    expect(row?.purged).toBe(true);
    expect(manager.exportForSync().dirty).toContain(tab.id);
    // And the never-empty mint holds: a fresh tab took the stage.
    expect(manager.getActive()!.id).not.toBe(tab.id);
  });

  it('a named-but-empty note is user data — the trash is still its door', async () => {
    const manager = await bootedManager();
    const tab = manager.getActive()!;
    manager.renameTab(tab.id, 'someday notes');
    const flash = vi.fn();
    manager.addTrashListener(flash);

    manager.requestCloseTab(tab.id);

    expect(flash).toHaveBeenCalledTimes(1);
    const grave = manager.getTrashed().find((entry) => entry.id === tab.id);
    expect(grave).toBeDefined();
    expect(grave?.name).toBe('someday notes');
    expect($('#toast').text()).toContain('moved to trash');
    expect($('#toast .toast-action')).toHaveLength(1); // the Undo offer
  });

  it('a parked conflict record survives a reload', async () => {
    // The review's payload is the record: if it fell out of the storage
    // round trip, every reload would forget the divergence and the badge
    // (and the review sheet's version of events) with it.
    const manager = await bootedManager();
    const base = manager.getActive()!;
    const conflicted: StoredNoteTab = {
      ...base,
      conflict: {
        kind: 'edit',
        detectedAt: 3,
        mine: { name: 'The plan', content: '<p>the losing words</p>' },
        theirs: { name: null, content: '<p>the winning words</p>', updatedAt: 2 },
      },
    };
    manager.applyExternalMerge([conflicted]);

    await flushAndReboot();
    const persisted = await loadNotes();
    const restored = persisted.tabs.find((entry) => entry.id === base.id);
    expect(restored?.conflict?.mine.content).toBe('<p>the losing words</p>');
    expect(restored?.conflict?.theirs.content).toBe('<p>the winning words</p>');
  });

  it('the strip badges a note with a parked conflict — and only that note', async () => {
    const manager = await bootedManager();
    const base = manager.getActive()!;
    const conflicted: StoredNoteTab = {
      ...base,
      conflict: {
        kind: 'edit',
        detectedAt: 3,
        mine: { name: 'The plan', content: '<p>the losing words</p>' },
        theirs: { name: null, content: '<p>the winning words</p>', updatedAt: 2 },
      },
    };

    manager.applyExternalMerge([conflicted]);

    const badge = document.querySelector(
      '.tab-strip-tab[data-tab-id="' + base.id + '"] .tab-strip-conflict',
    );
    expect(badge).not.toBeNull();
    // Resolving the review (keeping the current version) retires the badge.
    expect(manager.resolveConflict(base.id, 'theirs')).toBe(true);
    expect(
      document.querySelector('.tab-strip-tab[data-tab-id="' + base.id + '"] .tab-strip-conflict'),
    ).toBeNull();
  });

  it('resolveConflict — restoring my version re-applies the parked words', async () => {
    const manager = await bootedManager();
    const base = manager.getActive()!;
    const conflicted: StoredNoteTab = {
      ...base,
      content: '<p>their words</p>',
      conflict: {
        kind: 'edit',
        detectedAt: 3,
        mine: { name: 'Mine', content: '<p>my words</p>' },
        theirs: { name: null, content: '<p>their words</p>', updatedAt: 2 },
      },
    };
    manager.applyExternalMerge([conflicted]);

    expect(manager.resolveConflict(base.id, 'mine')).toBe(true);
    const after = manager.getTabs().find((entry) => entry.id === base.id)!;
    expect(after.content).toBe('<p>my words</p>');
    expect(after.name).toBe('Mine');
    expect(manager.syncLedger.conflictOf(base.id)).toBeUndefined();
    expect(manager.exportForSync().dirty).toContain(base.id); // re-pushes
  });
});

// ---------------------------------------------------------------------------
// Note types — the noteType field (absent = standard, no migration)
// ---------------------------------------------------------------------------

describe('note types (characterization)', () => {
  const stored = (
    id: string,
    content: string,
    overrides: Partial<StoredNoteTab> = {},
  ): StoredNoteTab => ({
    id,
    name: null,
    content,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  });

  async function bootedManager(): Promise<TabManager> {
    const manager = trackManager(new TabManager($('#note')));
    await manager.init();
    return manager;
  }

  it('addTab defaults to a standard note — noteType stays absent', async () => {
    const manager = await bootedManager();

    manager.addTab(false);

    const active = manager.getActive()!;
    expect(active.noteType).toBeUndefined();
    // absent stays absent on the wire: standard notes keep the old row shape
    expect('noteType' in active).toBe(false);
  });

  it('addTab creates a rich note and the rail badge marks it', async () => {
    const manager = await bootedManager();

    manager.addTab(false, 'rich');

    expect(manager.getActive()!.noteType).toBe('rich');
    const badge = document.querySelector('#tabStripTabs .tab-strip-tab.active .tab-strip-type');
    expect(badge).not.toBeNull();
    // the earlier standard tab carries no badge
    const firstTab = document.querySelector('#tabStripTabs .tab-strip-tab:not(.active)');
    expect(firstTab?.querySelector('.tab-strip-type')).toBeNull();
  });

  it('noteType persists through the storage round trip', async () => {
    const manager = await bootedManager();
    manager.addTab(false, 'rich');
    const richId = manager.getActive()!.id;

    await flushAndReboot();
    const persisted = await loadNotes();
    expect(persisted.tabs.find((t) => t.id === richId)!.noteType).toBe('rich');

    const rebooted = await bootedManager();
    expect(rebooted.getActive()!.noteType).toBe('rich');
  });

  it('rehydrates a stored rich note and keeps unknown types for the ride home', async () => {
    // Updated with the typed content model: an unknown type (a newer
    // Padify's note) must survive rehydration VERBATIM — normalizing it to
    // standard is how a note ends up edited as the wrong format.
    saveNotes(
      {
        tabs: [
          stored('t1', '<b>rich</b>', { noteType: 'rich' }),
          stored('t2', '<b>plain</b>', { noteType: 'standard' as StoredNoteTab['noteType'] }),
          stored('t3', '# alien markdown', { noteType: 'markdown' as StoredNoteTab['noteType'] }),
          stored('t4', '<b>junk</b>', { noteType: 'NOT A TYPE' as StoredNoteTab['noteType'] }),
        ],
        trashed: [],
      },
      't1',
    );
    await flushAndReboot();

    const manager = await bootedManager();
    const tabs = manager.exportForSync().tabs;
    expect(tabs.find((t) => t.id === 't1')!.noteType).toBe('rich');
    expect(tabs.find((t) => t.id === 't2')!.noteType).toBeUndefined();
    // Unknown-but-well-formed: kept, so the note round-trips to a newer
    // build untouched.
    expect(tabs.find((t) => t.id === 't3')!.noteType).toBe('markdown');
    // Malformed junk (fails the id pattern): reads as the default.
    expect(tabs.find((t) => t.id === 't4')!.noteType).toBeUndefined();
  });

  it('applyExternalMerge rides noteType along with the merged rows', async () => {
    const manager = await bootedManager();
    const localRichId = manager.getActive()!.id;

    // (the sync layer's mergeRemote is what keeps a local type through a
    // remote update — at this seam the rows arrive already merged)
    manager.applyExternalMerge([
      stored(localRichId, 'updated', { updatedAt: 999, noteType: 'rich' }),
      stored('remote-1', '<b>from afar</b>', { noteType: 'rich' }),
    ]);

    const tabs = manager.exportForSync().tabs;
    expect(tabs.find((t) => t.id === localRichId)!.noteType).toBe('rich');
    expect(tabs.find((t) => t.id === 'remote-1')!.noteType).toBe('rich');
  });
});

describe('unseenChange (changed while you were away)', () => {
  const stored = (
    id: string,
    content: string,
    overrides: Partial<StoredNoteTab> = {},
  ): StoredNoteTab => ({
    id,
    name: null,
    content,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  });

  async function bootedManager(): Promise<TabManager> {
    const manager = trackManager(new TabManager($('#note')));
    await manager.init();
    return manager;
  }

  /** Two notes in the model: t1 active, t2 sitting unopened in the strip. */
  async function bootedTwoNoteManager(): Promise<TabManager> {
    saveNotes(
      {
        tabs: [stored('t1', '<p>the one you read</p>'), stored('t2', '<p>the background one</p>')],
        trashed: [],
      },
      't1',
    );
    await flushAndReboot();
    return bootedManager();
  }

  it('a merge that repaints an UNOPENED note parks what this device last had', async () => {
    const manager = await bootedTwoNoteManager();

    manager.applyExternalMerge([
      stored('t1', '<p>the one you read</p>'),
      stored('t2', '<p>the background one, plus remote words</p>', { updatedAt: 999 }),
    ]);

    const t2 = manager.exportForSync().tabs.find((t) => t.id === 't2')!;
    expect(t2.unseenChange).toEqual({ from: '<p>the background one</p>', fromName: null });
    // The active note never gains one — the merge toast already speaks for
    // a change the user watched land.
    const t1 = manager.exportForSync().tabs.find((t) => t.id === 't1')!;
    expect(t1.unseenChange).toBeUndefined();
  });

  it('a parked conflict owns the note — no unseen stamp beside the review badge', async () => {
    const manager = await bootedTwoNoteManager();
    const conflict = {
      kind: 'edit' as const,
      detectedAt: 1,
      mine: { name: null, content: '<p>mine</p>' },
      theirs: { name: null, content: '<p>theirs</p>', updatedAt: 2 },
    };

    manager.applyExternalMerge([
      stored('t1', '<p>the one you read</p>'),
      stored('t2', '<p>the winning words</p>', { updatedAt: 999, conflict }),
    ]);

    const t2 = manager.exportForSync().tabs.find((t) => t.id === 't2')!;
    expect(t2.conflict).toBeDefined();
    expect(t2.unseenChange).toBeUndefined();
  });

  it('consecutive merges while the note stays unopened keep the FIRST baseline', async () => {
    const manager = await bootedTwoNoteManager();

    manager.applyExternalMerge([
      stored('t1', '<p>the one you read</p>'),
      stored('t2', '<p>first remote edit</p>', { updatedAt: 999 }),
    ]);
    manager.applyExternalMerge([
      stored('t1', '<p>the one you read</p>'),
      stored('t2', '<p>second remote edit</p>', { updatedAt: 1000 }),
    ]);

    const t2 = manager.exportForSync().tabs.find((t) => t.id === 't2')!;
    expect(t2.unseenChange).toEqual({ from: '<p>the background one</p>', fromName: null });
  });

  it('an idempotent re-pull keeps the parked baseline — the peek survives the cycles between the change and the open', async () => {
    const manager = await bootedTwoNoteManager();

    manager.applyExternalMerge([
      stored('t1', '<p>the one you read</p>'),
      stored('t2', '<p>remote words arrived</p>', { updatedAt: 999 }),
    ]);
    // The reconnect burst alone queues a second cycle, and the 30s tick
    // can land any time before the note opens — every one re-pulls rows
    // identical to the model. The parked delta must ride them all: the
    // Node 26 CI timing lined the second merge up between the e2e probe
    // and the click, the baseline died with the row swap, and the peek
    // never opened (sync-conflicts, four straight reds, 2026-12-18).
    manager.applyExternalMerge([
      stored('t1', '<p>the one you read</p>'),
      stored('t2', '<p>remote words arrived</p>', { updatedAt: 999 }),
    ]);

    const t2 = manager.exportForSync().tabs.find((t) => t.id === 't2')!;
    expect(t2.unseenChange).toEqual({ from: '<p>the background one</p>', fromName: null });

    // And the open still answers with the peek, not a silent repaint.
    const peeks: Array<{ id: string; from: string; fromName: string | null }> = [];
    manager.onUnseenPeek = (tab, baseline) => peeks.push({ id: tab.id, ...baseline });
    manager.switchTo('t2');
    expect(peeks).toEqual([{ id: 't2', from: '<p>the background one</p>', fromName: null }]);
  });

  it('switching to the note consumes the marker and peeks exactly once', async () => {
    const manager = await bootedTwoNoteManager();
    manager.applyExternalMerge([
      stored('t1', '<p>the one you read</p>'),
      stored('t2', '<p>remote words arrived</p>', { updatedAt: 999, name: 'Renamed afar' }),
    ]);
    const peeks: Array<{ id: string; from: string; fromName: string | null }> = [];
    manager.onUnseenPeek = (tab, baseline) => peeks.push({ id: tab.id, ...baseline });

    manager.switchTo('t2');
    expect(peeks).toEqual([{ id: 't2', from: '<p>the background one</p>', fromName: null }]);
    expect(manager.exportForSync().tabs.find((t) => t.id === 't2')!.unseenChange).toBeUndefined();

    // The peek is a once-per-change affordance: away and back never re-fires.
    manager.switchTo('t1');
    manager.switchTo('t2');
    expect(peeks).toHaveLength(1);
  });

  it('the peek defers to a parked conflict — the marker dies silently, the badge speaks', async () => {
    const manager = await bootedTwoNoteManager();
    // A stamp from an earlier, non-conflicting change…
    manager.applyExternalMerge([
      stored('t1', '<p>the one you read</p>'),
      stored('t2', '<p>first remote edit</p>', { updatedAt: 999 }),
    ]);
    // …then a true race parks a conflict on the same note. The incoming
    // row is the production shape: mergeRemote's payload spreads the
    // stamped tab, so the old marker RIDES through the merge machinery
    // (applyExternalMerge only declines to mint a NEW one beside a
    // conflict — the badge is the surface that speaks).
    const conflict = {
      kind: 'edit' as const,
      detectedAt: 1,
      mine: { name: null, content: '<p>first remote edit</p>' },
      theirs: { name: null, content: '<p>the race winner</p>', updatedAt: 2 },
    };
    manager.applyExternalMerge([
      stored('t1', '<p>the one you read</p>'),
      stored('t2', '<p>the race winner</p>', {
        updatedAt: 1000,
        conflict,
        unseenChange: { from: '<p>the background one</p>', fromName: null },
      }),
    ]);
    const peeks: unknown[] = [];
    manager.onUnseenPeek = () => peeks.push('peek');

    manager.switchTo('t2');

    expect(peeks).toEqual([]);
    expect(manager.exportForSync().tabs.find((t) => t.id === 't2')!.unseenChange).toBeUndefined();
  });

  it('the stamp rides storage — a reload still peeks on the next open', async () => {
    const manager = await bootedTwoNoteManager();
    manager.applyExternalMerge([
      stored('t1', '<p>the one you read</p>'),
      stored('t2', '<p>remote words arrived</p>', { updatedAt: 999 }),
    ]);

    await flushAndReboot();
    const persisted = await loadNotes();
    expect(persisted.tabs.find((t) => t.id === 't2')!.unseenChange).toEqual({
      from: '<p>the background one</p>',
      fromName: null,
    });

    // And the rebooted manager still peeks when the note opens.
    const rebooted = await bootedManager();
    const peeks: string[] = [];
    rebooted.onUnseenPeek = (tab) => peeks.push(tab.id);
    rebooted.switchTo('t2');
    expect(peeks).toEqual(['t2']);
  });
});

describe('non-html content (the typed content model)', () => {
  const stored = (
    id: string,
    content: string,
    overrides: Partial<StoredNoteTab> = {},
  ): StoredNoteTab => ({
    id,
    name: null,
    content,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  });

  async function bootedManager(): Promise<TabManager> {
    const manager = trackManager(new TabManager($('#note')));
    await manager.init();
    return manager;
  }

  it('stores and reloads a non-html note byte-exact — the sanitizer never touches it', async () => {
    const json =
      '{"columns":[{"title":"Todo"},{"title":"Doing"}],"cards":[{"col":0,"text":"a <b>bold</b> item"}]}';
    saveNotes(
      {
        tabs: [stored('board', json, { noteType: 'kanban' as StoredNoteTab['noteType'] })],
        trashed: [],
      },
      'board',
    );
    await flushAndReboot();

    const manager = await bootedManager();
    const board = manager.exportForSync().tabs.find((t) => t.id === 'board')!;

    // Byte-exact: angle brackets, quotes and ampersands all survive. The
    // pre-content-model pipeline sanitized this row on load and silently
    // rewrote the data.
    expect(board.content).toBe(json);
    expect(board.noteType).toBe('kanban');
  });

  it('shows a read-only card for a note this build cannot edit', async () => {
    saveNotes(
      {
        tabs: [
          stored('plain', '<p>hello</p>'),
          stored('board', '{"cards":[]}', { noteType: 'kanban' as StoredNoteTab['noteType'] }),
        ],
        trashed: [],
      },
      'board',
    );
    await flushAndReboot();

    const manager = await bootedManager();
    const surface = document.getElementById('note')!;

    // The card is present and the surface is not editable — no input
    // event can fire, so nothing can dirty the note from here.
    expect(surface.getAttribute('contenteditable')).toBe('false');
    expect(surface.querySelector('.unsupported-note')).not.toBeNull();
    expect(surface.querySelector('.unsupported-note-title')!.textContent).toContain('kanban');

    // Switching back to an html note restores the editable surface.
    const plain = manager.exportForSync().tabs.find((t) => t.id === 'plain')!;
    manager.switchTo(plain.id, false);
    expect(surface.getAttribute('contenteditable')).toBe('true');
    expect(surface.querySelector('.unsupported-note')).toBeNull();
    expect(surface.innerHTML).toBe('<p>hello</p>');
  });

  it('getActiveText reads the raw content, never the placeholder card', async () => {
    saveNotes(
      {
        tabs: [
          stored('src', '# Heading\n\nbody text', {
            noteType: 'markdown' as StoredNoteTab['noteType'],
          }),
        ],
        trashed: [],
      },
      'src',
    );
    await flushAndReboot();

    const manager = await bootedManager();
    expect(manager.getActiveText()).toBe('# Heading\n\nbody text');
  });

  it('an unknown-typed note titles from its type label, never its raw content', async () => {
    // 'kanban' is a NEWER build's type: this build treats it as opaque,
    // and the strip shows the type id instead of guessing at the content
    // (the first line of an unknown format could be anything).
    saveNotes(
      {
        tabs: [
          stored('src', '# Heading\n\nbody text', {
            noteType: 'kanban' as StoredNoteTab['noteType'],
          }),
        ],
        trashed: [],
      },
      'src',
    );
    await flushAndReboot();

    await bootedManager();
    const title = document.querySelector('#tabStripTabs .tab-strip-title')!.textContent;
    expect(title).toBe('kanban');
  });
});

describe('snapshots of typed notes', () => {
  async function bootedManager(): Promise<TabManager> {
    const manager = trackManager(new TabManager($('#note')));
    await manager.init();
    return manager;
  }

  it('restoring a non-html snapshot switches the note to that type, byte-exact', async () => {
    const manager = await bootedManager();

    // The active note is a plain html note; the snapshot holds a board.
    const board = '{"columns":["Todo","Done"],"cards":[]}';
    manager.applySnapshotToActive(board, 'kanban');

    const active = manager.getActive()!;
    expect(active.noteType).toBe('kanban');
    expect(active.content).toBe(board); // byte-exact, never sanitized
    // The surface explains itself instead of editing the data.
    const surface = document.getElementById('note')!;
    expect(surface.getAttribute('contenteditable')).toBe('false');
    expect(surface.querySelector('.unsupported-note')).not.toBeNull();
  });

  it('restoring an html snapshot keeps the editor path', async () => {
    const manager = await bootedManager();

    manager.applySnapshotToActive('<p>an html snapshot</p>', undefined);

    const active = manager.getActive()!;
    expect(active.noteType).toBeUndefined();
    expect(active.content).toContain('an html snapshot');
    expect(document.getElementById('note')!.innerHTML).toContain('an html snapshot');
  });
});

describe('dirty lifecycle (the sync handshake)', () => {
  async function bootedManager(): Promise<TabManager> {
    const manager = trackManager(new TabManager($('#note')));
    await manager.init();
    return manager;
  }

  it('a note stops announcing as dirty once the cloud stored it', async () => {
    const manager = await bootedManager();
    manager.addTab(false);
    const id = manager.getActive()!.id;

    // Creating a note marks it dirty — the sync layer learns about it.
    expect(manager.exportForSync().dirty).toContain(id);

    // The push succeeded; the manager is told the note is clean now.
    manager.confirmPushed([id]);
    expect(manager.exportForSync().dirty).not.toContain(id);
  });

  it('confirmPushed ignores unknown ids and empty lists', async () => {
    const manager = await bootedManager();

    manager.confirmPushed([]);
    manager.confirmPushed(['never-existed']);
    // No throw, no state change worth asserting beyond survival.
    expect(manager.exportForSync().tabs.length).toBeGreaterThan(0);
  });

  it('a fresh edit re-dirties a note that was already synced', async () => {
    const manager = await bootedManager();
    manager.addTab(false);
    const id = manager.getActive()!.id;
    manager.confirmPushed([id]);
    expect(manager.exportForSync().dirty).not.toContain(id);

    // A real edit — content written into the editor and saved — must
    // announce the note again.
    $('#note').html('<p>edited after sync</p>');
    manager.saveActiveFromEditor();
    expect(manager.exportForSync().dirty).toContain(id);
  });
});

describe('html export of typed notes (the capture rule)', () => {
  const stored = (
    id: string,
    content: string,
    overrides: Partial<StoredNoteTab> = {},
  ): StoredNoteTab => ({
    id,
    name: null,
    content,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  });

  async function bootedManager(): Promise<TabManager> {
    const manager = trackManager(new TabManager($('#note')));
    await manager.init();
    // The export body is a module-level function routed through the
    // singleton, exactly like the app wires it (app.ts calls setTabManager
    // during boot). Without this the function answers null and the test
    // would pass for the wrong reason.
    setTabManager(manager);
    return manager;
  }

  it('an html note exports the live editor surface, sanitized', async () => {
    saveNotes(
      {
        tabs: [stored('src', '<p>hello <b>world</b></p>')],
        trashed: [],
      },
      'src',
    );
    await flushAndReboot();

    await bootedManager();

    // An unsaved keystroke's worth of markup still inside the surface —
    // the export must carry it (live read), but not verbatim: the same
    // sanitizer gate as every other html write applies.
    $('#note').append('<script>alert(1)</script><p>tail</p>');

    const body = await getActiveNoteExportBody();
    expect(body).toBe(sanitizeNoteHtml($('#note').html()));
    expect(body).toContain('<p>tail</p>');
    expect(body).not.toContain('<script');
  });

  it('a non-html note exports its model content, never the placeholder card', async () => {
    const board = '{"columns":["Todo","<b>Done</b>"],"cards":[]}';
    saveNotes(
      {
        tabs: [
          stored('src', board, {
            noteType: 'board' as StoredNoteTab['noteType'],
          }),
        ],
        trashed: [],
      },
      'src',
    );
    await flushAndReboot();

    await bootedManager();

    // The editor surface shows the read-only card; the export must not
    // ship it. The note's real content goes out, escaped, in a <pre>.
    const body = await getActiveNoteExportBody();
    expect(body).toBe(`<pre>${escapeHtml(board)}</pre>`);
    expect(body).toContain('&lt;b&gt;Done&lt;/b&gt;');
  });
});

// ---------------------------------------------------------------------------
// TabManager.duplicateNote / changeNoteType — the note context menu's engine
// ---------------------------------------------------------------------------

describe('TabManager — the note menu actions', () => {
  const stored = (
    id: string,
    content: string,
    overrides: Partial<StoredNoteTab> = {},
  ): StoredNoteTab => ({
    id,
    name: null,
    content,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  });

  async function bootedManager(): Promise<TabManager> {
    const manager = trackManager(new TabManager($('#note')));
    await manager.init();
    return manager;
  }

  it('duplicateNote clones content, type and name, lands the copy after the source and opens it', async () => {
    saveNotes(
      {
        tabs: [
          stored('src', '<p>original words</p>', { name: 'Field notes' }),
          stored('other', '<p>unrelated</p>'),
        ],
        trashed: [],
      },
      'src',
    );
    await flushAndReboot();

    const manager = await bootedManager();
    manager.switchTo('other'); // duplicate a BACKGROUND note
    manager.duplicateNote('src');

    const ids = manager.getTabs().map((entry) => entry.id);
    expect(ids[0]).toBe('src');
    expect(ids).toContain('other');
    expect(ids).toHaveLength(3);
    const copy = manager.getTabs()[1];
    expect(copy.id).not.toBe('src');
    expect(copy.id).not.toBe('other');
    expect(manager.syncLedger.conflictOf(copy.id)).toBeUndefined();
    expect(copy.name).toBe('Copy of Field notes');
    expect(copy.content).toBe('<p>original words</p>');
    // The copy is now the active note and its content reached storage.
    expect(manager.getActive()?.id).toBe(copy.id);
    await flushAndReboot();
    const persisted = await loadNotes();
    expect(persisted.tabs.map((entry) => entry.id)).toContain(copy.id);
  }, 20000);

  it('duplicateNote cannot grow a name past the limit — the prefix lands on a clamped title', async () => {
    // The name ceiling used to be enforced by the rename path alone, and
    // duplication simply prefixed the copy's own (already prefixed) name:
    // duplicating a duplicate stacked "Copy of Copy of Copy of …" without
    // bound, the server's old 300-char slice silently shortened the note
    // on the next pull, and an export's filename sailed past what the
    // filesystem accepts. The prefix now lands on the SOURCE TITLE,
    // collapsed and clamped to the room the prefix leaves.
    saveNotes(
      { tabs: [stored('src', '<p>words</p>', { name: 'X'.repeat(60) })], trashed: [] },
      'src',
    );
    await flushAndReboot();

    const manager = await bootedManager();
    manager.duplicateNote('src');
    const once = manager.getTabs()[1];
    expect(once.name).toBe(`Copy of ${'X'.repeat(52)}`);
    expect(once.name).toHaveLength(60);

    // Duplicating the duplicate collapses the stacked prefix instead of
    // growing a second one.
    manager.duplicateNote(once.id);
    const twice = manager.getTabs()[2];
    expect(twice.name).toBe(`Copy of ${'X'.repeat(52)}`);
    await flushPendingWrites();
  }, 20000);

  it('renameTab reads the same ceiling — a programmatic rename clamps like the inline one', async () => {
    saveNotes({ tabs: [stored('src', '<p>words</p>')], trashed: [] }, 'src');
    await flushAndReboot();

    const manager = await bootedManager();
    expect(manager.renameTab('src', 'Y'.repeat(500))).toBe(true);
    expect(manager.getTabs()[0].name).toHaveLength(60);
    expect(manager.renameTab('src', '   ')).toBe(false); // blank never wins
    await flushPendingWrites();
  }, 20000);

  it('a debounced persist fires on its own — its model lands in storage after the window', async () => {
    saveNotes(
      { tabs: [stored('src', '<p>one</p>'), stored('other', '<p>two</p>')], trashed: [] },
      'src',
    );
    await flushAndReboot();

    const manager = await bootedManager();
    manager.getTabs()[0].name = 'renamed late'; // dirty the model WITHOUT persisting
    manager.schedulePersist();
    await new Promise((resolve) => setTimeout(resolve, 450)); // the debounce window

    await flushAndReboot();
    const snapshot = await loadNotes();
    expect(snapshot.tabs.find((tab) => tab.id === 'src')?.name).toBe('renamed late');
  }, 20000);

  it('cancelPendingPersist drops that write — a stale save cannot cross a test boundary', async () => {
    saveNotes(
      { tabs: [stored('src', '<p>one</p>'), stored('other', '<p>two</p>')], trashed: [] },
      'src',
    );
    await flushAndReboot();

    const manager = await bootedManager();
    manager.getTabs()[0].name = 'renamed late';
    manager.schedulePersist();
    manager.cancelPendingPersist(); // what the afterEach now guarantees
    await new Promise((resolve) => setTimeout(resolve, 450)); // the debounce window

    await flushAndReboot();
    const snapshot = await loadNotes();
    expect(snapshot.tabs.find((tab) => tab.id === 'src')?.name).toBeNull();
  }, 20000);

  it('duplicateNote of the ACTIVE note captures the unsaved editor state first', async () => {
    saveNotes({ tabs: [stored('src', '<p>model</p>')], trashed: [] }, 'src');
    await flushAndReboot();

    const manager = await bootedManager();
    $('#note').html('<p>typed but not yet committed</p>');
    manager.duplicateNote('src');

    expect(manager.getTabs()[1].content).toBe('<p>typed but not yet committed</p>');
    await flushPendingWrites();
  }, 20000);

  it('changeNoteType re-kinds a note in place — switching to it, content converted, move persisted', async () => {
    saveNotes(
      {
        tabs: [
          stored('md1', '# heading', { noteType: 'markdown' }),
          stored('html1', '<p>rich</p>'),
        ],
        trashed: [],
      },
      'md1',
    );
    await flushAndReboot();

    const manager = await bootedManager();
    expect(manager.getActive()?.id).toBe('md1');
    manager.changeNoteType('html1', 'markdown');

    expect(manager.getActive()?.id).toBe('html1'); // the switch is part of the deal
    const changed = manager.getTabs().find((entry) => entry.id === 'html1');
    expect(changed?.noteType).toBe('markdown');
    // The html walked out as markdown — NOT the verbatim `<p>rich</p>`
    // soup the old re-land dropped into the markdown source.
    expect(changed?.content).toBe('rich');
    await flushAndReboot();
    const persisted = await loadNotes();
    expect(persisted.tabs.find((entry) => entry.id === 'html1')?.noteType).toBe('markdown');
  }, 20000);

  it('changeNoteType to the default clears the type field; a same-type call is a no-op', async () => {
    saveNotes({ tabs: [stored('md1', '# heading', { noteType: 'markdown' })], trashed: [] }, 'md1');
    await flushAndReboot();

    const manager = await bootedManager();
    manager.changeNoteType('md1', 'standard');
    expect(manager.getTabs().find((entry) => entry.id === 'md1')?.noteType).toBeUndefined();
    // The markdown source rendered INTO the note subset — `#` furniture
    // becomes the heading it always meant to be.
    const landed = manager.getTabs().find((entry) => entry.id === 'md1');
    expect(landed?.content).toContain('<h1>heading</h1>');

    // Same type again: nothing moves (no painter swap, no persist churn).
    const before = manager.getTabs().find((entry) => entry.id === 'md1')?.updatedAt;
    manager.changeNoteType('md1', 'standard');
    expect(manager.getTabs().find((entry) => entry.id === 'md1')?.updatedAt).toBe(before);
  }, 20000);
});
