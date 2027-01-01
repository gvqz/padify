/**
 * Note surfaces — the presentation seam for note kinds.
 *
 * The registry in note-types.ts says what a note's content IS (its
 * contentKind); this module says what the user SEES for it. Every kind
 * maps to one NoteSurface which owns the editor host while a note of that
 * kind is open: it paints the note (display — the RENDER half that never
 * persists), reads the live surface back (capture), projects it to plain
 * text (visibleText), replaces it wholesale (commit — the COMMIT half),
 * and empties it (clear).
 *
 * TabManager delegates here instead of branching on note types itself, so
 * a new kind is one surface + one registry entry — the manager, the strip,
 * the persistence and the sync layer never learn about it. Today the
 * registry carries two entries: the HTML surface (the contenteditable +
 * EditorPort pipeline — the only editing surface this build has) and the
 * opaque fallback (the read-only "this Padify can't open it yet" card for
 * unknown types and not-yet-shipped kinds). 'text' and 'json' notes
 * currently render through the opaque fallback; when the Markdown or
 * Kanban surface ships it calls registerNoteSurface('text'/'json', …) and
 * every consumer follows without a single call site changing.
 *
 * KIND surfaces serve many note types — but two types can share a kind
 * and still need different surfaces ('tasks' and 'drawing' are both
 * 'json'), so the registry has a second, TYPE-keyed layer consulted
 * FIRST: registerNoteSurfaceForType('drawing', …) claims a note type
 * outright, ahead of its kind's surface. The kind layer stays the
 * default path (and the fallback for everything else), so a type-keyed
 * claim is the exception mechanism, not a second registry to keep in
 * sync — one type, one surface, one kind each.
 *
 * Architecture notes:
 *  - Surfaces are STATELESS singletons: the host element is a parameter,
 *    not constructor state, so the same surface serves any host (the main
 *    editor, tests' jsdom hosts) and nothing can capture a stale element.
 *  - The HTML surface speaks ONLY through EditorPort (editor/port.ts) —
 *    never the engine, never execCommand; the bare-DOM fallbacks mirror
 *    the pre-port code paths for tests and pre-boot moments exactly.
 *  - commit() returns true when the change was applied AND persisted
 *    through the surface's own channel (the port's onDocumentReplaced
 *    wiring); false means the caller owns the persist — either the bare
 *    fallback painted and the manager must save, or nothing was applied.
 */

import { renderMathIn } from './math';
import { captureOffsets, placeRange, streamLengthOf } from './model/selection';
import { getEditorPort } from './port';
import { migrateMarginIndentsToTabs } from './plain-indent';
import { htmlToText } from './note-content';
import { sanitizeNoteHtml } from './storage-subset';
import { gateAttachmentAudioPreload } from './model/document';
import { noteRenderedForTheme } from './theme-colors';
import { contentKindFor, DEFAULT_NOTE_TYPE, noteTypeLabel, type ContentKind } from './note-types';

/**
 * The note data a surface presents. `NoteTab` (tabs.ts) satisfies this
 * structurally; the shape is declared here so surfaces never import the
 * tab model (tabs imports this module — a cycle otherwise).
 */
export interface SurfaceNote {
  /** The note's content, in its type's format. */
  content: string;
  /** The note kind — absent means the default (standard). */
  noteType?: string;
  /** The theme the note's inline colors were last written under. */
  colorTheme?: 'light' | 'dark';
  /**
   * The note's tab id + name, when the caller has them (NoteTab carries
   * both). The tasks surface uses them: its page title IS the note name
   * (renaming it renames the note), and its move menus need the id.
   */
  id?: string;
  name?: string | null;
}

/** A surface's viewport — what a tab switch must carry across so the
 *  note reopens where its reader left it (#163): the caret/selection and
 *  the pane's scroll. Opaque, per-surface meaning: the html surface
 *  speaks stream offsets and the editor host's scrollTop; the markdown
 *  surface speaks the textarea's selectionStart/End and BOTH split
 *  panes. Tasks and drawing own their state — they never answer. */
export interface SurfaceViewport {
  /** The caret or selection's anchor offset. */
  caretAnchor?: number;
  /** The caret or selection's focus offset. */
  caretFocus?: number;
  /** The editor pane's own scrollTop. */
  scrollTop?: number;
  /** Markdown's split panes, as a pair (the source leads the sync). */
  sourceScrollTop?: number;
  previewScrollTop?: number;
}

/** What one note kind shows in the editor host. */
export interface NoteSurface {
  /** The content kind this surface serves (the registry key). */
  readonly kind: ContentKind;
  /**
   * True when edits flow from this surface back into the note — i.e. the
   * note is editable in this build. False means display-only; capture()
   * answers null and the manager never writes from the host.
   */
  readonly editable: boolean;
  /**
   * Paints a note into the host for DISPLAY ONLY — the render half of the
   * port discipline: nothing persists, no autosave is announced, the
   * caller owns when (and whether) the note is written. `note` null means
   * "no note open" (the empty-editor paint).
   */
  display(host: HTMLElement, note: SurfaceNote | null): void;
  /**
   * The note's live content from the surface — what a save should write.
   * Null when this surface holds nothing worth saving (a display-only
   * card; the note's content never entered the host).
   */
  capture(host: HTMLElement | null): string | null;
  /**
   * Plain-text projection of the note as currently presented — what the
   * word count, statistics, exports and the close-tab prompt read. The
   * host matters for editing surfaces (they read the live DOM); a
   * display-only surface reads the model's content and may ignore it.
   */
  visibleText(host: HTMLElement | null, note: SurfaceNote): string;
  /**
   * Replaces the note wholesale (snapshot restore, external edits) — the
   * commit half of the port discipline. Returns true when the surface
   * applied it AND the change was persisted through its own channel (the
   * port fires onDocumentReplaced, which the shell wires to the manager's
   * save); false when the caller must persist (the bare fallback painted
   * the sanitized content) or nothing was applied at all.
   */
  commit(host: HTMLElement | null, content: string): boolean;
  /**
   * Optional: the note's bytes changed ELSEWHERE while this surface paints
   * the host — a sync merge landed on the open note, another device's edit
   * arrived. Show them WITHOUT taking the stage: no history wipe, no
   * viewport jump, nothing the user is in the middle of replaced away.
   * Returns false when the surface could not apply them (no live
   * instance, bytes it cannot read); the caller then repaints through
   * display() exactly as it did before this seam existed. Absent means
   * the surface has no quieter path than a repaint.
   */
  applyRemote?(host: HTMLElement, note: SurfaceNote): boolean;
  /**
   * Optional: captures the live viewport — the switch path stores the
   * answer per tab and replays it after the note's next paint (#163).
   * Null/absent means "nothing worth carrying" (a display-only card).
   */
  captureViewport?(host: HTMLElement | null): SurfaceViewport | null;
  /**
   * Optional: restores a captured viewport into the freshly painted
   * surface. The content may have changed while the note was away — a
   * restore clamps (and a hopeless clamp leaves the surface's own
   * default, usually the start).
   */
  restoreViewport?(host: HTMLElement | null, viewport: SurfaceViewport): void;
  /**
   * Optional: inserts plain text at the live caret — the seam voice typing
   * and the unicode picker use so they serve EVERY editing surface instead
   * of hard-wiring the html port. Absent (or a false answer) means this
   * surface cannot take the insertion and the caller's fallbacks stand.
   */
  insertText?(host: HTMLElement | null, text: string): boolean;
  /**
   * Optional: the element that should take focus when the shell focuses
   * the editor (a tab switch, the same-tab click, a rename commit). The
   * html host IS the editable; surfaces that mount their own editor inside
   * a non-editable host answer their inner editable instead. Absent (or a
   * null answer) → the host, exactly like before this existed.
   */
  focusTarget?(host: HTMLElement): HTMLElement | null;
  /**
   * Optional: stands the surface DOWN before another surface paints the
   * host — the shell calls it exactly when the painter is about to change.
   * The host is a shared stage: a surface that mounts its own editor inside
   * it, or parks UI outside it (floating overlays, body-attached widgets),
   * must release all of that here — what happens in one note must stay in
   * that note, never bleed into the next kind's. Absent = the surface
   * leaves nothing behind when it loses the host (the plain paint kinds).
   */
  dismiss?(host: HTMLElement): void;
  /** Empties the surface (the clear-note flow). */
  clear(host: HTMLElement): void;
}

// ---------------------------------------------------------------------------
// The HTML surface — the contenteditable + EditorPort pipeline
// ---------------------------------------------------------------------------

/**
 * The surface for 'html' notes (the classic and rich types): the
 * contenteditable host driven through EditorPort. This is the only
 * EDITING surface this build ships; it is the template for future kinds.
 * Module-private: the runtime surface everyone consumes is the stateless
 * htmlNoteSurface singleton below (and the registry it feeds).
 */
/** Replaces host contents while pre-gating padify-att audio tags to preload="none". */
function replaceHtmlGated(host: HTMLElement, html: string): void {
  if (!html.includes('<audio')) {
    host.innerHTML = html;
    return;
  }
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  gateAttachmentAudioPreload(tpl.content);
  host.replaceChildren(tpl.content);
}

class HtmlNoteSurface implements NoteSurface {
  readonly kind = 'html' as const;
  readonly editable = true;

  display(host: HTMLElement, note: SurfaceNote | null): void {
    // html notes own an editable surface — restore it in case a
    // display-only card parked here before.
    host.setAttribute('contenteditable', 'true');

    // Plain notes carry their indent as TEXT now (the Tab key writes tab
    // characters — a margin never paints inside the selection highlight).
    // The one-time rewrite of the legacy margin steps happens on display:
    // it changes nothing for rich notes (the Docs-style block property is
    // their model) and is a no-op once a note has migrated.
    let content = note ? note.content : '';
    if (note && (note.noteType ?? DEFAULT_NOTE_TYPE) === DEFAULT_NOTE_TYPE) {
      content = migrateMarginIndentsToTabs(content);
    }

    const port = getEditorPort();
    if (port) {
      // The port's display-only entry: sanitized, math rendered, empty
      // state collapsed — and nothing persists, because opening a note
      // must not write on its own.
      port.renderHtml(content);
    } else {
      // Bare fallback (tests, pre-boot): the same paint, by hand — and
      // the SAME sanitizer the port path runs. The raw content is
      // whatever the local store or a cloud pull carried, and a synced
      // device can hold bytes this build never wrote (a hostile client
      // pushing through the raw API, a compromised peer); the commit
      // fallback below already sanitizes, and a paint that skips the
      // wall is the one path where hostile markup ever reached a live
      // DOM in this app. One rule, every branch.
      replaceHtmlGated(host, sanitizeNoteHtml(content));
      renderMathIn(host);
    }
    host.scrollTop = 0;
    // A note whose stored colors were written under the other theme is
    // re-inked for display right away (visual only — storage catches up on
    // the next edit, so opening a note never writes on its own).
    noteRenderedForTheme(host, note?.colorTheme);
  }

  capture(host: HTMLElement | null): string {
    // Through the port: sanitized, and math shells stored as their LaTeX
    // source (the rendered KaTeX markup lives only in the editing DOM).
    const port = getEditorPort();
    if (port) {
      return port.getHtml();
    }
    // Bare fallback (pre-boot, tests): the painted host's markup back
    // through the SAME wall the paint used. A raw innerHTML read was the
    // one path hostile bytes could ride back into storage — the paint is
    // sanitized, but what stands in the host afterwards (a math paint
    // pass, half-mounted chrome, anything a degraded boot let near the
    // DOM) has no such guarantee, and every other bare path in this
    // module sanitizes. One rule, every branch.
    return host ? sanitizeNoteHtml(host.innerHTML) : '';
  }

  visibleText(host: HTMLElement | null): string {
    if (!host) {
      return '';
    }
    // Read through the canonical plain-text reader instead of innerText:
    // the LIVE host carries KaTeX's rendering, whose accessibility clone
    // (.katex-mathml) is clipped rather than display:none — innerText
    // included it, so every equation counted ~3x (rendered glyphs + raw
    // LaTeX + annotation) in the word pill and the statistics modal.
    // htmlToText reads a math shell as its LaTeX source, exactly once.
    const text = htmlToText(host.innerHTML)
      .replace(/\u00a0/g, ' ')
      // The styled-caret run (U+200B) is formatting, not content.
      .replace(/\u200B/g, '');
    // A bare <br> — the empty state a delete-all leaves — reports "\n"
    // through the reader too. Whitespace-only means empty for every
    // consumer of this text (count pill, statistics, share cards).
    return text.trim() === '' ? '' : text;
  }

  commit(host: HTMLElement | null, content: string): boolean {
    const port = getEditorPort();
    if (port) {
      // Sanitized on entry inside the port, persisted exactly once via the
      // onDocumentReplaced callback the shell wired to the manager.
      port.setHtml(content);
      return true;
    }
    // Bare-DOM fallback (pre-boot paths): same write, by hand — the caller
    // persists (the manager's save reads the capture right back).
    if (host) {
      replaceHtmlGated(host, sanitizeNoteHtml(content));
    }
    return false;
  }

  clear(host: HTMLElement): void {
    host.innerHTML = '';
  }

  captureViewport(host: HTMLElement | null): SurfaceViewport | null {
    if (!host) {
      return null;
    }
    const viewport: SurfaceViewport = { scrollTop: host.scrollTop };
    const offsets = captureOffsets(host);
    if (offsets) {
      viewport.caretAnchor = offsets.anchor;
      viewport.caretFocus = offsets.focus;
    }
    return viewport;
  }

  restoreViewport(host: HTMLElement | null, viewport: SurfaceViewport): void {
    if (!host) {
      return;
    }
    if (typeof viewport.scrollTop === 'number') {
      host.scrollTop = viewport.scrollTop;
    }
    if (typeof viewport.caretAnchor === 'number' && typeof viewport.caretFocus === 'number') {
      // The content may have changed while the note was away (another
      // device's sync, a merge adoption) — clamp to the new stream and
      // let a hopeless restore keep the display's own default start.
      const max = streamLengthOf(host);
      const anchor = Math.min(viewport.caretAnchor, max);
      const focus = Math.min(viewport.caretFocus, max);
      placeRange(host, anchor, focus);
    }
  }

  insertText(host: HTMLElement | null, text: string): boolean {
    // The port carries it through the model (history, canonical output);
    // before the port exists the native command is the honest fallback.
    const port = getEditorPort();
    if (port) {
      return port.insertText(text);
    }
    if (host && typeof document.execCommand === 'function') {
      host.focus({ preventScroll: true });
      return document.execCommand('insertText', false, text);
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// The opaque surface — kinds this build cannot edit
// ---------------------------------------------------------------------------

/**
 * The display-only surface: a note whose type this build doesn't edit (a
 * non-html format, or a type from a newer Padify) gets a read-only
 * explanation instead of a surface. The content itself never enters the
 * editor DOM — it is kept byte-exact in the model and syncs untouched.
 *
 * Serves 'opaque' and, until they ship their own surfaces, the known
 * 'text'/'json' kinds too — the fallback is what makes an unregistered
 * kind degrade safely instead of crashing.
 */
export class OpaqueNoteSurface implements NoteSurface {
  readonly kind = 'opaque' as const;
  readonly editable = false;

  display(host: HTMLElement, note: SurfaceNote | null): void {
    host.setAttribute('contenteditable', 'false');
    // Non-editable: no input events can fire, so nothing can dirty the
    // note through the host.
    host.textContent = '';

    if (note) {
      host.append(this.buildUnsupportedCard(note));
    }
    host.scrollTop = 0;
  }

  capture(): null {
    // Nothing on this surface belongs to the note — the note's real
    // content lives in the model, byte-exact.
    return null;
  }

  visibleText(_host: HTMLElement | null, note: SurfaceNote): string {
    // Non-html formats read as their raw content — statistics and exports
    // must never report the placeholder card's copy as the note's text.
    return note.content.trim() === '' ? '' : note.content;
  }

  commit(): false {
    // No surface to write through — the manager writes the model directly.
    return false;
  }

  clear(host: HTMLElement): void {
    // The note is empty now; the honest presentation of an empty note this
    // build can't edit is the card itself, not a void.
    this.display(host, { content: '' });
  }

  private buildUnsupportedCard(note: SurfaceNote): HTMLElement {
    const card = document.createElement('div');
    card.className = 'unsupported-note';
    card.dataset.noteType = note.noteType ?? DEFAULT_NOTE_TYPE;

    const title = document.createElement('p');
    title.className = 'unsupported-note-title';
    title.textContent = `${noteTypeLabel(note.noteType ?? DEFAULT_NOTE_TYPE)} — this Padify can't open it yet`;

    const body = document.createElement('p');
    body.className = 'unsupported-note-body';
    body.textContent =
      'The note is stored safely and syncs untouched. Open it on a device with a newer Padify to edit it.';

    card.append(title, body);
    return card;
  }
}

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

/** The one HTML surface instance (stateless — see the module docs). */
export const htmlNoteSurface: HtmlNoteSurface = new HtmlNoteSurface();

/** The display-only fallback for everything this build cannot edit. */
export const opaqueNoteSurface: OpaqueNoteSurface = new OpaqueNoteSurface();

const surfaces = new Map<ContentKind, NoteSurface>([
  ['html', htmlNoteSurface],
  ['opaque', opaqueNoteSurface],
]);

/** The type-keyed claims — consulted before the kind layer (see the
 * module docs for why two 'json' types need separate surfaces). */
const surfacesByType = new Map<string, NoteSurface>();

/**
 * Registers the surface for a note kind. New kinds (Markdown's 'text',
 * a board's 'json') call this from their feature module at import time;
 * unregistered kinds keep rendering through the opaque fallback, so an
 * old build meeting a new kind degrades safely.
 */
export function registerNoteSurface(
  kind: Exclude<ContentKind, 'opaque'>,
  surface: NoteSurface,
): void {
  surfaces.set(kind, surface);
}

/**
 * Registers a surface for ONE note type, claiming it ahead of the kind
 * lookup — the mechanism for two types that share a content kind but
 * need different surfaces ('tasks' and 'drawing' are both 'json'). The
 * id should be a registry type (editor/note-types.ts); an unknown id
 * claims nothing since noteSurfaceFor only consults this layer for the
 * note's own type id.
 */
export function registerNoteSurfaceForType(type: string, surface: NoteSurface): void {
  surfacesByType.set(type, surface);
}

/** The surface serving a content kind (unknown/unregistered → opaque). */
export function noteSurfaceForKind(kind: ContentKind): NoteSurface {
  return surfaces.get(kind) ?? opaqueNoteSurface;
}

/** The surface for the note a tab holds (absent type = the html default).
 * A type-keyed claim wins; everything else falls to the kind layer. */
export function noteSurfaceFor(note: SurfaceNote | null | undefined): NoteSurface {
  const type = note?.noteType;
  if (typeof type === 'string' && type !== '' && surfacesByType.has(type)) {
    return surfacesByType.get(type)!;
  }
  return noteSurfaceForKind(contentKindFor(type));
}
