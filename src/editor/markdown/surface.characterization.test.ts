/**
 * Characterization suite for the Markdown surface — the safety net under
 * editor/markdown/surface.ts, toolbar.ts and the ModelPort inert switch
 * they ride on.
 *
 * Everything here runs the REAL surface (a textarea + the owned
 * renderer), a real TabManager against the REAL shell markup (read from
 * disk — markup drift fails here, the rich toolbar suite's discipline).
 * The pins that matter most:
 *
 *  • THE CONTRACT — display paints without persisting, capture answers
 *    the markdown source, visibleText answers the RENDERED projection,
 *    commit applies and leaves persistence to the caller, clear empties.
 *  • THE ANNOUNCE DISCIPLINE — opening a note never fires the host
 *    input event; a USER edit (typing, checkbox toggles) always does.
 *    That signal is the app's entire autosave chain.
 *  • THE SECURITY MODEL — the note is data run through the renderer: raw
 *    HTML meets the policy (benign tags rebuilt, everything else
 *    escaped), javascript: hrefs never reach the DOM, and the preview's
 *    only live gestures are the task checkbox and the equation click.
 *  • THE MODES — source is the working mode; preview renders the owned
 *    renderer's output; every new display comes back to the source.
 *  • THE SEAMS — surface insertText (the picker's path), the toolbar's
 *    command dispatch and pressed states, the TabManager autosave chain,
 *    the HTML export's rendered body, and the port parking.
 */
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MarkdownNoteSurface,
  markdownSelectionStateNow,
  markdownSourceActive,
  markdownSyncScrollEnabled,
  markdownSourceTextarea,
  markdownViewMode,
  onMarkdownSelection,
  onMarkdownViewMode,
  setMarkdownViewMode,
} from './surface';
import { removeSetting, setSetting } from '../../state/settings';
// The renderer rides its lazy chunk (render-lazy.ts) — the suite pins
// the RENDERED projection (visibleText, preview, export), so it waits
// for the engine before mounting; the degrade paths are the seam's own
// contract, pinned where they belong.
import { ensureMarkdownRenderer } from './render-lazy';
import {
  initMarkdownToolbar,
  openMarkdownLinkPopover,
  resetMarkdownToolbarForTests,
  runMarkdownToolbarAction,
} from './toolbar';
import { noteSurfaceForKind } from '../surface';
import {
  getActiveNoteExportBody,
  getTabManager,
  insertTextIntoActiveNote,
  setTabManager,
  TabManager,
} from '../../tabs';
import { resetStorageForTests, storageReady } from '../../storage';
import { $ } from '../../lib/q';
import { ModelPort } from '../model-port';
import { sanitizeNoteHtml } from '../storage-subset';

const surface = new MarkdownNoteSurface();

// The renderer rides its lazy chunk (render-lazy.ts) — every RENDERED
// pin below (visibleText, the preview, the export body) waits for the
// engine once, up front; the degrade paths are the seam's own contract.
beforeAll(async () => {
  await ensureMarkdownRenderer();
});
const noteSurface = noteSurfaceForKind('text');

// jsdom lacks scrollIntoView (rendering-dependent); the manager calls it
// on every tab switch — shim it the tabs suite's way.
if (typeof Element.prototype.scrollIntoView !== 'function') {
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: () => undefined,
  });
}

/** The REAL shell markup — TabManager and the toolbar both need it. */
function mountShell(): void {
  document.body.innerHTML = readFileSync(
    resolve(process.cwd(), 'src/ui/editor-shell.html'),
    'utf-8',
  );
  const toast = document.createElement('div');
  toast.id = 'toast';
  document.body.append(toast);
}

// Same cross-test hazard as tabs.characterization.test.ts: a manager left
// behind with an armed 400ms debounced persist lets the stale save fire
// inside the next test's boot window and resurrect old rows. Track and
// cancel in afterEach.
const liveManagers: TabManager[] = [];
function trackManager(manager: TabManager): TabManager {
  liveManagers.push(manager);
  return manager;
}

async function bootedManager(): Promise<TabManager> {
  const hostEl = document.getElementById('note') as HTMLElement;
  const manager = trackManager(new TabManager($(hostEl)));
  setTabManager(manager);
  await manager.init();
  manager.addTab(true, 'markdown');
  return manager;
}

function host(): HTMLElement {
  const el = document.getElementById('note');
  if (!el) {
    throw new Error('no #note host');
  }
  return el;
}

function source(): HTMLTextAreaElement {
  const ta = host().querySelector<HTMLTextAreaElement>('textarea.markdown-source');
  if (!ta) {
    throw new Error('no source pane mounted');
  }
  return ta;
}

function preview(): HTMLElement {
  const el = host().querySelector<HTMLElement>('.markdown-preview');
  if (!el) {
    throw new Error('no preview pane mounted');
  }
  return el;
}

beforeEach(async () => {
  resetStorageForTests();
  resetMarkdownToolbarForTests();
  document.body.innerHTML = '<div id="note" contenteditable="true"></div>';
  await new Promise((resolveTimeout) => setTimeout(resolveTimeout, 0));
  localStorage.clear();
  await storageReady();
});

afterEach(() => {
  liveManagers.splice(0).forEach((manager) => manager.cancelPendingPersist());
});

// ---------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------

describe('the Markdown surface (characterization)', () => {
  it('is the registered surface for the text content kind', () => {
    expect(noteSurface).toBeInstanceOf(MarkdownNoteSurface);
  });

  it('display mounts a textarea + preview; capture answers the source; display never announces', () => {
    const events: string[] = [];
    host().addEventListener('input', () => events.push('input'));

    surface.display(host(), { content: '# Hello\n\nworld **bold**' });
    expect(source().value).toBe('# Hello\n\nworld **bold**');
    // Split is the default mode now (issue #168): both panes visible on
    // a fresh mount; the preview's render rides the lazy engine.
    expect(preview().hidden).toBe(false);
    expect(markdownViewMode()).toBe('split');
    expect(events).toEqual([]);

    expect(surface.capture(host())).toBe('# Hello\n\nworld **bold**');
  });

  it('typing announces through the host (the autosave chain)', () => {
    surface.display(host(), { content: '' });
    const events: Event[] = [];
    host().addEventListener('input', (e) => events.push(e));

    source().focus();
    source().value = 'typed';
    source().dispatchEvent(new Event('input', { bubbles: true }));

    expect(events).toHaveLength(1);
    expect(surface.capture(host())).toBe('typed');
  });

  it('visibleText answers the RENDERED projection', () => {
    surface.display(host(), { content: '# Heading\n\nsome *emphasis* and `code`' });
    const text = surface.visibleText(host(), {
      content: '# Heading\n\nsome *emphasis* and `code`',
    });
    expect(text).toContain('Heading');
    expect(text).toContain('some emphasis and code');
    expect(text).not.toContain('*');
    expect(text).not.toContain('`');
  });

  it('commit applies wholesale and leaves persistence to the caller', () => {
    surface.display(host(), { content: 'first' });
    expect(surface.commit(host(), 'second')).toBe(false);
    expect(surface.capture(host())).toBe('second');
  });

  it('clear empties the editor; a fresh pane per wholesale change resets undo isolation', () => {
    surface.display(host(), { content: 'note one words' });
    const first = source();
    surface.clear(host());
    expect(surface.capture(host())).toBe('');
    expect(source()).not.toBe(first); // fresh textarea, fresh native undo
  });

  it('insertText rides the textarea path (the picker / dictation seam)', () => {
    surface.display(host(), { content: 'hello' });
    const ta = source();
    ta.focus();
    ta.setSelectionRange(5, 5);
    expect(surface.insertText(host(), ' world')).toBe(true);
    expect(surface.capture(host())).toBe('hello world');
  });

  it('focusTarget is the textarea in the working modes, null in preview', () => {
    surface.display(host(), { content: 'x' });
    expect(surface.focusTarget(host())).toBe(source());
    setMarkdownViewMode('split');
    expect(surface.focusTarget(host())).toBe(source());
    setMarkdownViewMode('preview');
    expect(surface.focusTarget(host())).toBeNull();
    setMarkdownViewMode('source');
  });

  it('dismiss tears the surface down (the next note repaints the host)', () => {
    surface.display(host(), { content: 'x' });
    expect(markdownSourceTextarea()).not.toBeNull();
    surface.dismiss(host());
    expect(markdownSourceTextarea()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The modes
// ---------------------------------------------------------------------------

describe('the source / split / preview modes', () => {
  it('preview renders the owned renderer output; the textarea hides but keeps its value', () => {
    surface.display(host(), { content: '# Title\n\n- [ ] task' });
    setMarkdownViewMode('preview');

    expect(markdownViewMode()).toBe('preview');
    expect(preview().hidden).toBe(false);
    expect(source().hidden).toBe(true);
    expect(preview().innerHTML).toContain('<h1 id="title">Title</h1>');
    expect(preview().innerHTML).toContain('checkbox');
    // The textarea stays mounted with its value — the flip back is free.
    expect(source().value).toBe('# Title\n\n- [ ] task');

    setMarkdownViewMode('source');
    expect(preview().hidden).toBe(true);
    expect(source().hidden).toBe(false);
    expect(markdownViewMode()).toBe('source');
  });

  it('every new display comes back to the last WORKING mode (preview is a reading gesture)', () => {
    surface.display(host(), { content: 'one' });
    setMarkdownViewMode('preview');
    surface.display(host(), { content: 'two' });
    expect(markdownViewMode()).toBe('source');
    expect(source().value).toBe('two');

    // Split is a working mode: it survives note switches, and a preview
    // detour returns to it.
    setMarkdownViewMode('split');
    surface.display(host(), { content: 'three' });
    expect(markdownViewMode()).toBe('split');
    expect(source().value).toBe('three');
    setMarkdownViewMode('preview');
    surface.display(host(), { content: 'four' });
    expect(markdownViewMode()).toBe('split');
    expect(source().value).toBe('four');
    setMarkdownViewMode('source');
  });

  it('the mode listener follows every flip (and every display re-applies the mode)', () => {
    const seen: string[] = [];
    const unlisten = onMarkdownViewMode((mode) => seen.push(mode));
    surface.display(host(), { content: '' });
    setMarkdownViewMode('preview');
    setMarkdownViewMode('source');
    unlisten();
    setMarkdownViewMode('preview');
    // The leading 'source' is the fresh mount's own mode pass — a display
    // always re-applies the working mode (the panes ride it), and the
    // chrome follows the announcement for free.
    expect(seen).toEqual(['source', 'preview', 'source']);
    setMarkdownViewMode('source');
  });

  it('markdownSourceActive answers the working modes only', () => {
    surface.display(host(), { content: '' });
    expect(markdownSourceActive()).toBe(true);
    setMarkdownViewMode('split');
    expect(markdownSourceActive()).toBe(true);
    setMarkdownViewMode('preview');
    expect(markdownSourceActive()).toBe(false);
    setMarkdownViewMode('source');
  });

  it('split shows both panes: the textarea edits, the render follows live', async () => {
    surface.display(host(), { content: '# Title\n\nsome **bold**' });
    setMarkdownViewMode('split');

    expect(markdownViewMode()).toBe('split');
    expect(source().hidden).toBe(false);
    expect(preview().hidden).toBe(false);
    expect(
      host().querySelector('.markdown-surface')!.classList.contains('markdown-split-mode'),
    ).toBe(true);
    // Split renders with the data-sl source-line anchors (the scroll
    // sync's truth); the export/share renders never carry them.
    expect(preview().innerHTML).toContain('<h1 data-sl="0" id="title">Title</h1>');
    expect(preview().innerHTML).toContain('<b>bold</b>');

    // The render settles a beat behind the typing (the 250ms debounce).
    source().value = '# Changed';
    source().dispatchEvent(new Event('input', { bubbles: true }));
    expect(preview().innerHTML).toContain('<h1 data-sl="0" id="title">Title</h1>');
    await new Promise((resolveTimeout) => setTimeout(resolveTimeout, 320));
    expect(preview().innerHTML).toContain('<h1 data-sl="0" id="changed">Changed</h1>');
    expect(source().value).toBe('# Changed');
    setMarkdownViewMode('source');
  });

  it('the mode machine walks the full ring and the panes agree at every stop', () => {
    surface.display(host(), { content: 'x' });
    for (const mode of ['split', 'preview', 'split', 'source'] as const) {
      setMarkdownViewMode(mode);
      expect(markdownViewMode()).toBe(mode);
      expect(source().hidden).toBe(mode === 'preview');
      expect(preview().hidden).toBe(mode !== 'split' && mode !== 'preview');
      expect(
        host().querySelector('.markdown-surface')!.classList.contains('markdown-split-mode'),
      ).toBe(mode === 'split');
    }
  });
});

// ---------------------------------------------------------------------------
// The security model
// ---------------------------------------------------------------------------

describe('the security model (preview)', () => {
  it('raw HTML meets the policy: benign tags render rebuilt, declined tags stay text', () => {
    surface.display(host(), {
      content: '<ruby>x<rt>y</rt></ruby> and <script>alert(1)</script>',
    });
    setMarkdownViewMode('preview');
    expect(preview().innerHTML).toContain('<ruby>x<rt>y</rt></ruby>');
    expect(preview().innerHTML).not.toContain('<script>');
    expect(preview().innerHTML).toContain('&lt;script&gt;');
    setMarkdownViewMode('source');
  });

  it('hostile hrefs never reach the DOM as targets', () => {
    surface.display(host(), {
      content: '[x](javascript:alert(1)) <a href="javascript:alert(1)">y</a>',
    });
    setMarkdownViewMode('preview');
    const hrefs = [...preview().querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).not.toContain('javascript:alert(1)');
    setMarkdownViewMode('source');
  });

  it('the task checkbox toggle writes back into the source and announces', () => {
    const events: Event[] = [];
    surface.display(host(), { content: '- [ ] open item' });
    host().addEventListener('input', (e) => events.push(e));
    setMarkdownViewMode('preview');

    preview()
      .querySelector('li')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

    expect(surface.capture(host())).toBe('- [x] open item');
    expect(events).toHaveLength(1);
    expect(preview().querySelector('input')!.hasAttribute('checked')).toBe(true);
    setMarkdownViewMode('source');
  });

  it('the checkbox toggle stays aligned when the source carries a code-block lookalike (C7)', () => {
    // Eight leading spaces render as an indented code block — NO
    // checkbox — but the old scan regex matched the line anyway, so the
    // SECOND rendered checkbox's click flipped the CODE line's marker
    // and left the real one untouched.
    const content = '        - [ ] not a checkbox, code\n\n- [ ] real one\n';
    surface.display(host(), { content });
    setMarkdownViewMode('preview');

    const boxes = preview().querySelectorAll('input[type="checkbox"]');
    expect(boxes).toHaveLength(1); // the renderer shows exactly one
    boxes[0]!.parentElement!.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
    );

    expect(surface.capture(host())).toBe('        - [ ] not a checkbox, code\n\n- [x] real one\n');
    setMarkdownViewMode('source');
  });

  it('the checkbox toggle sees tab-padded items the renderer shows (C7)', () => {
    // A tab after the list marker is honest marker padding (the
    // reference rule the renderer mirrors): the item renders a checkbox
    // the old scan regex skipped, shifting every later click one line
    // off.
    const content = '-\t[ ] tabbed first\n- [ ] second\n';
    surface.display(host(), { content });
    setMarkdownViewMode('preview');

    const boxes = preview().querySelectorAll('input[type="checkbox"]');
    expect(boxes).toHaveLength(2);
    boxes[0]!.parentElement!.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
    );

    expect(surface.capture(host())).toBe('-\t[x] tabbed first\n- [ ] second\n');
    setMarkdownViewMode('source');
  });

  it('an equation click in the preview asks for the math bubble with its source', () => {
    const seen: Array<Record<string, unknown>> = [];
    const listener = (event: Event): void => {
      seen.push((event as CustomEvent).detail);
    };
    document.addEventListener('padify:md-math-click', listener);
    surface.display(host(), { content: '$x^2$ and\n\n$$\\sum$$' });
    setMarkdownViewMode('preview');

    preview()
      .querySelector('.padify-math')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(seen[0]).toMatchObject({ latex: 'x^2', kind: 'inline' });

    preview()
      .querySelector('.md-math-block .padify-math')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(seen[1]).toMatchObject({ kind: 'block' });

    document.removeEventListener('padify:md-math-click', listener);
    setMarkdownViewMode('source');
  });
});

// ---------------------------------------------------------------------------
// The toolbar + the pressed states (real shell markup)
// ---------------------------------------------------------------------------

describe('the toolbar (real shell markup)', () => {
  beforeEach(async () => {
    mountShell();
    await bootedManager();
    surface.display(host(), { content: '' });
    initMarkdownToolbar(getTabManager()!);
  });

  it('boots against the real markup and hides for non-markdown notes', () => {
    const manager = getTabManager()!;
    expect(document.getElementById('markdownToolbar')!.hidden).toBe(false);

    manager.addTab(true);
    expect(document.getElementById('markdownToolbar')!.hidden).toBe(true);
    manager.addTab(true, 'markdown');
    expect(document.getElementById('markdownToolbar')!.hidden).toBe(false);
  });

  it('the command buttons dispatch through the source primitives', () => {
    const ta = source();
    ta.focus();
    ta.value = 'plain words';
    ta.setSelectionRange(6, 11);
    ta.dispatchEvent(new Event('focus', { bubbles: true }));

    expect(runMarkdownToolbarAction('bold')).toBe(true);
    expect(surface.capture(host())).toBe('plain **words**');
    expect(document.activeElement).toBe(ta);
  });

  it('the link chip hands the href to the browser only through the scheme gate', () => {
    // The chip's href is raw note source — everything else that consumes
    // it (applyLink, the renderer, storage) runs it through sanitizeHref;
    // the Open button must not be the one path that skips the gate.
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      const ta = source();
      ta.focus();
      ta.value = 'see [docs](https://example.dev/guide) now';
      ta.setSelectionRange(7, 7); // inside the link span
      openMarkdownLinkPopover();
      const popover = document.getElementById('markdownLinkPopover')!;
      expect(popover.hidden).toBe(false);

      document.getElementById('markdownLinkOpen')!.click();
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith(
        'https://example.dev/guide',
        '_blank',
        'noopener,noreferrer',
      );
      expect(popover.hidden).toBe(true);

      // A hostile scheme typed in the source never reaches window.open.
      ta.value = 'see [trap](javascript:alert(1)) now';
      ta.setSelectionRange(7, 7);
      openMarkdownLinkPopover();
      expect(popover.hidden).toBe(false);
      document.getElementById('markdownLinkOpen')!.click();
      expect(open).toHaveBeenCalledTimes(1); // still exactly one — refused
      expect(popover.hidden).toBe(true);
    } finally {
      open.mockRestore();
    }
  });

  it('the pressed states follow the caret through the selection state', () => {
    const ta = source();
    ta.value = 'a **bold** run';
    ta.setSelectionRange(4, 8); // 'bold', inside the ** pair
    ta.dispatchEvent(new Event('keyup', { bubbles: true }));

    const bold = document.querySelector('[data-md-action="bold"]')!;
    expect(bold.getAttribute('aria-pressed')).toBe('true');
    expect(markdownSelectionStateNow()?.bold).toBe(true);
  });

  it('the view toggle flips the surface; preview parks the command chrome', () => {
    document
      .querySelector('[data-md-view="preview"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(markdownViewMode()).toBe('preview');
    expect(preview().hidden).toBe(false);
    const bold = document.querySelector('[data-md-action="bold"]') as HTMLButtonElement;
    expect(bold.disabled).toBe(true);

    document
      .querySelector('[data-md-view="source"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(markdownViewMode()).toBe('source');
    expect(bold.disabled).toBe(false);
  });

  it('the block dropdown writes heading levels', () => {
    const ta = source();
    ta.value = 'a line to headline';
    ta.setSelectionRange(0, 0);
    ta.focus();

    document
      .querySelector('[data-md-menu="block"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    document
      .querySelector('[data-md-block="h2"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(surface.capture(host())).toBe('## a line to headline');
  });
});

// ---------------------------------------------------------------------------
// The TabManager integration — the seam end to end
// ---------------------------------------------------------------------------

describe('TabManager + markdown notes — the seam end to end', () => {
  it('creating a markdown note paints the surface, typing autosaves the SOURCE', async () => {
    mountShell();
    const manager = await bootedManager();

    expect(host().getAttribute('contenteditable')).toBe('false');
    expect(host().querySelector('.markdown-surface')).not.toBeNull();

    const ta = source();
    ta.focus();
    ta.value = '# My markdown note';
    ta.dispatchEvent(new Event('input', { bubbles: true }));

    // The app's debounced autosave (app.ts binds input → save): driven
    // directly here, exactly what the wiring calls.
    manager.saveActiveFromEditor();
    const active = manager.getActive();
    expect(active?.noteType).toBe('markdown');
    expect(active?.content).toContain('# My markdown note');
    expect(active?.content).not.toContain('<'); // source, never markup
  });

  it('HTML export ships the RENDERED body, not the source', async () => {
    mountShell();
    await bootedManager();

    surface.display(host(), { content: '# Exported heading' });
    surface.commit(host(), '# Exported heading');

    const body = await getActiveNoteExportBody();
    expect(body).toContain('<h1 id="exported-heading">Exported heading</h1>');
    expect(body).not.toContain('# Exported heading');
  });

  it('insertTextIntoActiveNote routes to the markdown surface', async () => {
    mountShell();
    await bootedManager();

    expect(insertTextIntoActiveNote('inserted via seam')).toBe(true);
    expect(surface.capture(host())).toContain('inserted via seam');
  });
});

// ---------------------------------------------------------------------------
// The port parking + the selection refresh
// ---------------------------------------------------------------------------

describe('the ModelPort inert switch', () => {
  it('the html engine parks while the markdown surface owns the host', async () => {
    mountShell();
    await bootedManager();
    const port = new ModelPort(host(), { sanitize: sanitizeNoteHtml });
    expect(port.setInert(true)).toBeUndefined();

    surface.display(host(), { content: 'md words' });
    // The parked port's html never absorbs the markdown wrapper:
    expect(host().querySelector('textarea.markdown-source')).not.toBeNull();
    expect(sanitizeNoteHtml(port.getHtml())).not.toContain('markdown-source');
  });
});

describe('refreshMarkdownSelectionState', () => {
  it('notifies the current state to every listener', async () => {
    surface.display(host(), { content: 'a **bold** run' });
    const seen: Array<boolean | undefined> = [];
    const unlisten = onMarkdownSelection((state) => seen.push(state.bold));

    const ta = source();
    ta.focus();
    ta.setSelectionRange(4, 8); // 'bold', inside the ** pair
    // Direct call — the toolbar's post-command pass.
    const mod = await import('./surface');
    mod.refreshMarkdownSelectionState();

    expect(seen).toContain(true);
    unlisten();
  });
});

// ---------------------------------------------------------------------------
// split scroll sync v2 — anchored, setting-gated (issue #168)
// ---------------------------------------------------------------------------

describe('the split scroll sync', () => {
  it('the sync setting reads ON unless the user said No', () => {
    expect(markdownSyncScrollEnabled()).toBe(true);
    setSetting('userChosenMarkdownSyncScroll', 'No');
    expect(markdownSyncScrollEnabled()).toBe(false);
    removeSetting('userChosenMarkdownSyncScroll');
    expect(markdownSyncScrollEnabled()).toBe(true);
  });

  it('the render settles with data-sl anchors on the preview blocks', async () => {
    surface.display(host(), { content: 'short\n\na longer line\n\nlast' });
    setMarkdownViewMode('split');
    // The mirror rides the render path — the split render answers with
    // anchors on the preview's blocks (the sync's truth).
    await ensureMarkdownRenderer();
    setMarkdownViewMode('split');
    expect(preview().innerHTML).toContain('data-sl=');
    // The sync itself runs against jsdom's flat layout without throwing
    // (the boundary clamps and the fallback both answer).
    source().scrollTop = 10;
    source().dispatchEvent(new Event('scroll'));
    expect(preview().scrollTop).toBeGreaterThanOrEqual(0);
    setMarkdownViewMode('source');
  });
});
