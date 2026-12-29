/**
 * The document-model engine — the EditorPort implementation over the
 * canonical model (see model/).
 *
 * THE ONE DISCIPLINE: typing flows natively through the contenteditable
 * surface (the browser's caret, IME and undo-of-nothing), and every
 * structured change flows through the model — absorb the surface into a
 * canonical tree, run one typed operation on it in stream coordinates,
 * paint the model back onto the surface, restore the caret the operation
 * asked for, and announce. One history covers native edits and commands
 * alike (beforeinput opens a group per burst, commands are a group each);
 * one announce path serves every mutation; one serializer feeds storage.
 *
 * The legacy engine compensated for document.execCommand after the fact —
 * font-tag normalization, collapsed-caret no-ops, caret re-anchoring after
 * list toggles, eight-plus undo-bypassing rewrite paths. Here there is no
 * engine command to compensate for: operations are typed, tested without
 * a browser, and canonical by construction.
 */

import type {
  Alignment,
  BlockFormat,
  EditorCommand,
  EditorPort,
  FormatCommand,
  ListKind,
  ScriptType,
  TableCellContext,
} from './port';
import { normalizeHex, rgbStringToHex } from './color-picker';
import { htmlToText } from './note-content';
import { ensureMathId, MATH_ID_ATTR, renderMathIn } from './math';
import { decorateVoiceNotesWhenPresent } from './voice-notes-gate';
import {
  parse,
  serialize,
  streamLength,
  marginLeftPxOf,
  collapseEmptySurface,
  surfaceIsEmptyForPlaceholder,
  surfaceLooksEmpty,
} from './model/document';
import {
  boundaryToStream,
  captureOffsets,
  nodeAtPath,
  ordered,
  pathTo,
  placeCaretAtSpot,
  placeRange,
  placeRangeAtSpots,
  spotAtStream,
  streamLengthOf,
  type DomSpot,
  type StreamSide,
} from './model/selection';
import {
  applyBlockTag,
  applyPendingMarksOp,
  blockIsTextuallyBlank,
  clearInlineStyle,
  clearStyledCaretRun,
  exitBlockquoteBlock,
  exitPreBlock,
  insertPreLineBreak,
  flipChecklistItem,
  deleteCoveredRange,
  insertPlainText,
  nestListItem,
  plantLink,
  plantMath,
  plantRule,
  plantVoiceCard,
  plantStyledCaret,
  plantTable,
  removeInlineFormatting,
  replaceBeforeCaretOp,
  retargetAnchorAt,
  retargetMath,
  runTableActionAt,
  setBlockStyleProp,
  setInlineStyle,
  shiftBareStreamTabs,
  shiftBlockIndent,
  shiftLineTabs,
  splitScriptChain,
  toggleListKind,
  toggleMark,
  uncheckEmptyItems,
  firstStreamTextNode,
  unindentTabLine,
  unnestListItem,
  unwrapLinkAt,
  wrapLink,
  type OpIntent,
  type OpResult,
} from './model/ops';
import { CHECKLIST_ATTR } from './model/document';
import { gateAttachmentAudioPreload } from './model/document';
import { ModelHistory } from './model/history';

const FORMAT_MARKS: Readonly<Record<FormatCommand, 'b' | 'i' | 'u' | 'strike'>> = {
  bold: 'b',
  italic: 'i',
  underline: 'u',
  // The long spelling: the surface and the specs speak <strike> (the
  // subset admits both; the engine emits one).
  strikeThrough: 'strike',
};

/** The caret-parking gutter the checklist boxes paint (CSS left column). */
const CHECKLIST_GUTTER_PX = 30;

/** Typing bursts that continue the open group instead of opening one. */
const TYPING_INPUT_TYPES = new Set(['insertText', 'insertCompositionText']);

/** The element blocks the caret can open — the same set blockAtCaret
 *  walks (lists and cells included; their owners police their shape). */
const BLOCK_TAGS = /^(DIV|P|H1|H2|H3|BLOCKQUOTE|PRE|LI|TD|TH)$/;

/**
 * The collapsed caret's exact spot in the surface, or null when the
 * selection is ranged, absent, or lives outside the root. This is the
 * one reading of the caret that keeps the SIDE of a block boundary —
 * the numeric stream offset cannot (see insertPlainText's prefer).
 */
function liveCollapsedSpot(root: HTMLElement): DomSpot | null {
  // The view the probe's root lives in (COR-8): a floating-window (PiP)
  // note's selection is the PiP document's, invisible to the main
  // window's getSelection().
  const selection = (root.ownerDocument.defaultView ?? window).getSelection();
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) {
    return null;
  }
  const range = selection.getRangeAt(0);
  const { startContainer, startOffset } = range;
  if (!root.contains(startContainer)) {
    return null;
  }
  return startContainer.nodeType === Node.TEXT_NODE
    ? { kind: 'text', node: startContainer as Text, raw: startOffset }
    : { kind: 'element', node: startContainer as Element, childIndex: startOffset };
}

/**
 * The stream offset of a spot inside root — the document-order sum of
 * stream lengths up to the spot's node, plus the spot's position inside
 * it (raw offsets count their zero-width marker characters out — the
 * same accounting spotAtStream and streamLengthOf keep, so a model-space
 * offset resolves 1:1 on the repainted surface even where the markup
 * parse merged adjacent text runs). Null when the spot's node is not in
 * root's tree.
 */
function streamOffsetOfSpot(root: HTMLElement, spot: DomSpot): number | null {
  let consumed = 0;
  const visit = (element: Node): number | null => {
    for (const child of Array.from(element.childNodes)) {
      if (child === spot.node) {
        if (spot.kind === 'text') {
          const before = (spot.node.nodeValue ?? '').slice(0, spot.raw);
          return consumed + before.replace(/\u200B/g, '').length;
        }
        return consumed;
      }
      if (child.nodeType === Node.TEXT_NODE) {
        consumed += streamLength(child as Text);
      } else if (child instanceof HTMLElement) {
        // Inline atoms (equations, voice cards) hold no stream — nothing to
        // add, and no spot can live inside one.
        if (
          !child.classList.contains('padify-math') &&
          !child.classList.contains('padify-voice') &&
          child.tagName !== 'AUDIO'
        ) {
          const found = visit(child);
          if (found !== null) {
            return found;
          }
        }
      }
    }
    return null;
  };
  return visit(root);
}

/**
 * An operation's selection request, normalized from its intent: a spot
 * (mapped node-for-node onto the repainted surface), or a stream range to
 * keep selected.
 */
interface Placement {
  spot?: DomSpot;
  range?: [number, number];
  spotRange?: [DomSpot, DomSpot];
}

/**
 * A mark armed at a collapsed caret (Docs' typing style): applied to the
 * next inserted text by the input handler, then cleared. State instead of
 * a zero-width marker run — a marker inside the mark would pollute the
 * note's text, and the scripts spec pins that text clean.
 */
type PendingMark = FormatCommand | 'super' | 'sub';

export interface ModelPortDeps {
  /**
   * The storage-format sanitizer (storage-subset.ts). Entry sanitation for
   * setHtml/renderHtml — and the final wall on the way out of getHtml, so
   * a caller can never smuggle a declaration outside the subset into
   * storage through the engine.
   */
  sanitize: (html: string) => string;

  /**
   * Called after setHtml replaces the content — the commit hook. The
   * TabManager wiring persists the replacement and refreshes the tab
   * label. renderHtml never fires it: painting a surface is not an edit.
   */
  onDocumentReplaced?: () => void;
}

export class ModelPort implements EditorPort {
  private readonly element: HTMLElement;
  private readonly deps: ModelPortDeps;

  /** The canonical tree. Lazily absorbed; always fresh on read/command. */
  private model: HTMLElement;
  private readonly history = new ModelHistory();

  private pendingMarks = new Map<PendingMark, 'on' | 'off'>();

  /** Composition guard: no absorbing, painting or normalizing mid-IME. */
  private composing = false;

  /**
   * The stream offset the current composition began at, recorded only
   * while a pending mark is armed — the composition's own input events
   * are invisible to handleInput (composing is set), so the arm wraps
   * the composed phrase here at compositionend instead of leaking to the
   * next plain keystroke.
   */
  private compositionMarkStart: number | null = null;

  /**
   * True while a typing burst's group is open: the first beforeinput of a
   * burst opens the group (snapshotting the pre-burst state); the rest
   * continue it. Closed by any other input type, any command, any undo.
   */
  private typingGroupOpen = false;

  /** Re-entrancy guard for the delete normalization pass. */
  private normalizing = false;

  /**
   * True while ANOTHER surface (Markdown, a future board) owns the host:
   * every listener and mutation below parks so a non-html editor's events
   * never reach this pipeline, and getHtml() serves the parked model
   * instead of absorbing whatever markup the other surface painted. The
   * display entries (renderHtml/setHtml) stay live — they are how the host
   * comes home when an html note opens again.
   */
  private inert = false;

  /** Parks/unparks the engine while another note-kind surface owns the host. */
  setInert(inert: boolean): void {
    this.inert = inert;
    // A parked engine carries no live burst state home: the host changes
    // owners (another note kind's surface) while it is away, so the flag
    // that claims "a beforeinput already opened this burst's group" can
    // only be stale by the time events flow again.
    this.typingGroupOpen = false;
    this.pendingMarks.clear();
    // Same for a composition left open when the host changed hands: a
    // late compositionend while inert returns early (the listener's
    // guard), and a latched 'composing' would silence onBeforeInput/
    // handleInput after the unpark — native typing with no history
    // groups and no delete normalization until the next IME round trip.
    this.composing = false;
    this.compositionMarkStart = null;
    // The placeholder mirror follows the park: a parked engine stops
    // mirroring (the Markdown surface owns the host and carries its own
    // placeholder rules), and coming home re-syncs from the host as it
    // stands — the repaint that follows re-fires the observer anyway.
    this.syncPlaceholderState();
  }

  /**
   * Mirrors the surface's text-aware emptiness onto [data-empty], the
   * attribute #note's placeholder CSS reads. Called from the constructor's
   * MutationObserver (every content mutation, microtask-timed) and from
   * setInert (park/unpark). See surfaceIsEmptyForPlaceholder for the rule
   * and editor-shell.css for the consumer.
   */
  private syncPlaceholderState(): void {
    if (this.inert) {
      this.element.removeAttribute('data-empty');
      return;
    }
    this.element.toggleAttribute('data-empty', surfaceIsEmptyForPlaceholder(this.element));
  }

  constructor(element: HTMLElement, deps: ModelPortDeps) {
    this.element = element;
    this.deps = deps;
    this.model = parse('');

    // Checklist gutter clicks live on the surface itself; link clicks and
    // equation clicks announce themselves for the toolbar's popovers. All
    // three only REPORT — the mutations route through the model.
    element.addEventListener('pointerdown', () => {
      if (this.inert) return;
      this.typingGroupOpen = false;
      this.pendingMarks.clear();
    });
    element.addEventListener('click', (event) => {
      if (this.inert) return;
      this.onSurfaceClick(event as MouseEvent);
    });
    element.addEventListener('keydown', (event) => {
      if (this.inert) return;
      this.onKeyDown(event);
    });
    element.addEventListener('beforeinput', (event) => {
      if (this.inert) return;
      this.onBeforeInput(event as InputEvent);
    });
    element.addEventListener('input', (event) => {
      if (this.inert) return;
      this.handleInput(event as InputEvent);
    });
    element.addEventListener('compositionstart', () => {
      if (this.inert) return;
      this.composing = true;
      // Where the composition begins — the pending marks (when armed)
      // must wrap the phrase the IME is about to produce, so its start
      // is recorded before any composed text lands.
      this.compositionMarkStart = null;
      if (this.pendingMarks.size > 0) {
        const selection = captureOffsets(this.element);
        if (selection) {
          this.compositionMarkStart = Math.min(selection.anchor, selection.focus);
        }
      }
      // Snapshot BEFORE the first composition text lands, joining the
      // open typing burst or opening one: the whole composed phrase is
      // one undo step, and the state to restore on undo is the
      // pre-composition state. Without this the composition's final
      // text arrived after every group boundary — composed input was
      // undo-bypassing, exactly the class of edit the history module
      // claims to have eliminated.
      if (!this.typingGroupOpen) {
        this.typingGroupOpen = true;
        this.absorb();
        this.history.openGroup(serialize(this.model), captureOffsets(this.element));
      }
    });
    element.addEventListener('compositionend', () => {
      if (this.inert) return;
      this.composing = false;
      this.applyPendingMarkToComposition();
    });

    // The placeholder mirror. #note's placeholder CSS keys off
    // [data-empty], which this observer keeps true to the surface's
    // TEXT — the one thing CSS cannot read. The pre-fix selector
    // (:has(> br:only-child)) counted element children only, so a
    // surface holding "text + br" (legacy notes' stored soft breaks)
    // lit the placeholder over the user's typed words. Every mutation
    // path — native typing, IME composition, paste, programmatic
    // paints — lands here once, as a microtask BEFORE the next paint,
    // so the placeholder never lags a frame behind the content. Only
    // childList/characterData are observed: the mirror's own attribute
    // write cannot re-trigger it.
    new MutationObserver(() => this.syncPlaceholderState()).observe(element, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    this.syncPlaceholderState();
  }

  // -------------------------------------------------------------------------
  // The pipeline.
  // -------------------------------------------------------------------------

  /** Absorbs the surface into the model (fresh canonical tree). */
  private absorb(): void {
    this.model = parse(this.element.innerHTML);
  }

  /** Paints markup onto the surface: replace, render math, wire voice cards. */
  private paint(markup: string): void {
    if (markup.includes('<audio')) {
      const tpl = document.createElement('template');
      tpl.innerHTML = markup;
      gateAttachmentAudioPreload(tpl.content);
      this.element.replaceChildren(tpl.content);
    } else {
      this.element.innerHTML = markup;
    }
    renderMathIn(this.element);
    decorateVoiceNotesWhenPresent(this.element);
  }

  /** Announces a model-made edit (autosave, toolbar, indicator follow). */
  private announce(): void {
    this.element.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** Where an operation wants the selection (its intent, normalized). */
  private convert(intent: OpIntent): Placement | null {
    if ('spot' in intent && intent.spot) {
      return { spot: intent.spot };
    }
    if ('spotRange' in intent && intent.spotRange) {
      return { spotRange: intent.spotRange };
    }
    if ('range' in intent && intent.range) {
      return { range: intent.range };
    }
    return null;
  }

  /**
   * The command pipeline: capture selection → absorb → snapshot pre-state
   * → operation → history group → paint → restore the operation's intent
   * → announce. Every port mutation funnels through here, which is what
   * makes undo complete and the output canonical for all of them.
   */
  private command(build: (model: HTMLElement, coverage: [number, number]) => OpResult): boolean {
    if (this.inert) {
      return false;
    }
    const selection = captureOffsets(this.element);
    if (!selection) {
      return false;
    }
    const coverage = ordered(selection);
    this.absorb();
    const pre = serialize(this.model);
    const result = build(this.model, coverage);
    if (!result.changed) {
      // A refused command is not an edit: it must not close the typing
      // burst that happens to be open (the substitution seam probes the
      // model on every typed hyphen — a veto has to leave the burst
      // exactly as it stood, or undo granularity would split at each
      // hyphen a vetoed pair sits behind).
      return false;
    }
    this.typingGroupOpen = false;
    this.pendingMarks.clear();
    const placement = result.intent ? this.convert(result.intent) : null;
    const preserve = result.intent && 'preserve' in result.intent ? selection : null;
    this.history.openGroup(pre, selection);
    this.paint(serialize(this.model));
    this.applyPlacement(placement, preserve, selection);
    this.announce();
    return true;
  }

  /**
   * The same pipeline, without opening a new history group: for the
   * adjustments that belong to the group a beforeinput already opened
   * (the pending mark wrapping its burst's first insertion; the Enter
   * continuation uncheck). One group, one undo step, engine and native
   * edits alike.
   */
  private commandInOpenGroup(
    build: (model: HTMLElement, coverage: [number, number]) => OpResult,
  ): boolean {
    if (this.inert) {
      return false;
    }
    const selection = captureOffsets(this.element);
    if (!selection) {
      return false;
    }
    const coverage = ordered(selection);
    this.absorb();
    const result = build(this.model, coverage);
    if (!result.changed) {
      return false;
    }
    const placement = result.intent ? this.convert(result.intent) : null;
    const preserve = result.intent && 'preserve' in result.intent ? selection : null;
    this.paint(serialize(this.model));
    this.applyPlacement(placement, preserve, selection);
    this.announce();
    return true;
  }

  /**
   * The selectionless pipeline: for mutations that do not address the
   * caret at all (an equation edit from its bubble, where the selection
   * sits in the popover's input, not the note). Absorb → operate →
   * history → paint; the selection is only restored when one exists in
   * the note.
   */
  private mutate(build: (model: HTMLElement) => OpResult): boolean {
    this.typingGroupOpen = false;
    this.pendingMarks.clear();
    // The caret the pre-group state was left with — captured before the
    // operation runs (the selection may sit in a popover input, so a null
    // here is fine; the history entry then restores without one).
    const preCaret = captureOffsets(this.element);
    this.absorb();
    const pre = serialize(this.model);
    const result = build(this.model);
    if (!result.changed) {
      return false;
    }
    const placement = result.intent ? this.convert(result.intent) : null;
    this.history.openGroup(pre, preCaret);
    this.paint(serialize(this.model));
    const selection = captureOffsets(this.element);
    if (selection) {
      this.applyPlacement(placement, null, selection);
    }
    this.announce();
    return true;
  }

  /** Restores the selection after paint: the intent, else the preserved.
   *
   * A spot intent maps node-for-node onto the repainted surface — paint
   * renders the model exactly, so the model tree's child-index paths
   * address the same nodes on the surface. That keeps atom boundaries
   * exact (after a math shell, inside a marker run past its zero-width
   * character), which offsets alone cannot express.
   */
  private applyPlacement(
    placement: Placement | null,
    preserve: {
      anchor: number;
      focus: number;
      anchorSide?: StreamSide;
      focusSide?: StreamSide;
    } | null,
    selection: {
      anchor: number;
      focus: number;
      anchorSide?: StreamSide;
      focusSide?: StreamSide;
    } | null,
  ): void {
    const max = streamLengthOf(this.element);
    if (placement && 'spot' in placement && placement.spot) {
      const mapped = this.mapSpotToSurface(placement.spot);
      if (mapped && placeCaretAtSpot(this.element, mapped)) {
        return;
      }
    } else if (placement && 'spotRange' in placement && placement.spotRange) {
      const [fromSpot, toSpot] = placement.spotRange;
      const mappedFrom = this.mapSpotToSurface(fromSpot);
      const mappedTo = this.mapSpotToSurface(toSpot);
      if (mappedFrom && mappedTo && placeRangeAtSpots(this.element, mappedFrom, mappedTo)) {
        return;
      }
      const fromOff = streamOffsetOfSpot(this.model, fromSpot);
      const toOff = streamOffsetOfSpot(this.model, toSpot);
      if (fromOff !== null && toOff !== null) {
        placeRange(this.element, Math.min(fromOff, max), Math.min(toOff, max));
        return;
      }
    } else if (placement && 'range' in placement && placement.range) {
      const [from, to] = placement.range;
      if (from === to) {
        const spot = spotAtStream(this.element, Math.min(from, max));
        if (placeCaretAtSpot(this.element, spot)) {
          return;
        }
      } else {
        placeRange(this.element, Math.min(from, max), Math.min(to, max));
        return;
      }
    }
    if (preserve || selection) {
      this.reselect((preserve ?? selection)!, max);
    }
  }

  /** A model-space spot, resolved to the same position on the surface. */
  private mapSpotToSurface(spot: DomSpot): DomSpot | null {
    const anchorNode: Node = spot.node;
    const path = pathTo(this.model, anchorNode);
    if (path) {
      const target = nodeAtPath(this.element, path);
      // The node kind must survive the trip: the surface is re-parsed
      // markup, and a path that lands on a different kind of node is a
      // mismatch, not a mapping.
      if (target && target.nodeType === anchorNode.nodeType) {
        if (spot.kind === 'text') {
          const textTarget = target as Text;
          if (spot.raw <= (textTarget.nodeValue ?? '').length) {
            return { kind: 'text', node: textTarget, raw: spot.raw };
          }
        } else {
          const elTarget = target as Element;
          return {
            kind: 'element',
            node: elTarget,
            childIndex: Math.min(spot.childIndex, elTarget.childNodes.length),
          };
        }
      }
    }
    // Child-index paths can break legitimately: paint() assigns markup and
    // the HTML parser MERGES adjacent text nodes, so the fresh run an
    // operation just appended (paste, dictation, a tab character) folds
    // into its neighbour on the surface while the model still holds two
    // nodes. The spot's STREAM offset survives that merge — the same
    // accounting spotAtStream resolves, zero-width markers excluded — so
    // resolve through it instead of dropping the operation's caret back
    // to the pre-edit selection (the cursor-doesn't-move-with-the-paste
    // bug).
    const offset = streamOffsetOfSpot(this.model, spot);
    if (offset === null) {
      return null;
    }
    return spotAtStream(this.element, Math.min(offset, streamLengthOf(this.element)));
  }

  private reselect(
    selection: { anchor: number; focus: number; anchorSide?: StreamSide; focusSide?: StreamSide },
    max: number,
  ): void {
    const anchor = Math.min(selection.anchor, max);
    const focus = Math.min(selection.focus, max);
    if (anchor === focus) {
      placeCaretAtSpot(
        this.element,
        spotAtStream(this.element, anchor, false, selection.focusSide ?? selection.anchorSide),
      );
    } else {
      placeRange(this.element, anchor, focus, selection.anchorSide, selection.focusSide);
    }
  }

  // -------------------------------------------------------------------------
  // Reading the note.
  // -------------------------------------------------------------------------

  getHtml(): string {
    // Inert (another surface owns the host): serve the parked model —
    // absorbing now would parse the OTHER surface's markup into the html
    // note's model and corrupt it.
    if (!this.inert) {
      this.absorb();
    }
    return this.deps.sanitize(serialize(this.model));
  }

  setHtml(html: string): void {
    this.renderHtml(html);
    this.deps.onDocumentReplaced?.();
  }

  renderHtml(html: string): void {
    const canonical = this.deps.sanitize(html);
    this.model = parse(canonical);
    this.history.reset();
    this.paint(canonical);
    // A stored "empty but not really" state (a bare br, an emptied
    // skeleton) displays as a truly empty surface — same rule the load
    // path always applied, now in the engine that paints it.
    collapseEmptySurface(this.element);
    this.pendingMarks.clear();
    // A replaced document is a fresh history (reset above) — a burst flag
    // left armed by the previous note would make every keystroke on this
    // one a continuation of a group that no longer exists.
    this.typingGroupOpen = false;
  }

  getText(): string {
    if (this.element.querySelector('.padify-voice, .katex-mathml, audio')) {
      return htmlToText(this.element.innerHTML)
        .replace(/\u00a0/g, ' ')
        .replace(/\u200B/g, '');
    }
    // innerText carries the visual reading (block boundaries as \n); in
    // non-visual environments (the jsdom suite) it is undefined, and the
    // textContent fallback answers the same string for inline-only notes.
    const raw =
      typeof this.element.innerText === 'string'
        ? this.element.innerText
        : (this.element.textContent ?? '');
    return raw.replace(/\u00a0/g, ' ').replace(/\u200B/g, '');
  }

  isEmpty(): boolean {
    return this.getText().trim() === '';
  }

  normalizeEmptySurface(): boolean {
    return collapseEmptySurface(this.element);
  }

  focus(): void {
    this.element.focus();
  }

  /** The selection API of the window THIS element lives in (COR-8):
   *  #note can float in the picture-in-picture document, whose
   *  selections the main window's getSelection() never sees. Every
   *  caret probe answers through the element's own document — and
   *  ranges are created there too, or the cross-document Range throws
   *  WrongDocumentError mid-recording. */
  private selection(): Selection | null {
    return (this.element.ownerDocument.defaultView ?? window).getSelection();
  }

  private range(): Range {
    return this.element.ownerDocument.createRange();
  }

  isCaretInside(): boolean {
    const selection = this.selection();
    return (
      !!selection &&
      selection.rangeCount > 0 &&
      this.element.contains(selection.getRangeAt(0).startContainer)
    );
  }

  ensureCaretInside(): boolean {
    if (this.isCaretInside()) {
      return true;
    }
    const selection = this.selection();
    const range = this.range();
    range.selectNodeContents(this.element);
    range.collapse(false); // end of the note
    selection?.removeAllRanges();
    selection?.addRange(range);
    return this.isCaretInside();
  }

  charBeforeCaret(): string {
    return this.textBeforeCaret(1);
  }

  textBeforeCaret(n: number): string {
    const selection = this.selection();
    if (!selection || selection.rangeCount === 0) {
      return '';
    }
    const range = selection.getRangeAt(0);
    // The probe reads the note's WHOLE text before the caret — across
    // text nodes, not just the one hosting the caret (a fresh keystroke
    // lands in its own node, and a pair like `--` must still be found).
    const probe = this.range();
    probe.selectNodeContents(this.element);
    try {
      probe.setEnd(range.startContainer, range.startOffset);
    } catch {
      return '';
    }
    const frag = probe.cloneContents();
    // The math SHELL goes whole (COR-8): KaTeX renders twice — the
    // clipped .katex-mathml and the visible .katex-html glyphs — and
    // dropping only the mathml left the glyph text in the probe, so
    // dictation's smart spacing reacted to phantom characters after
    // every equation. The shell is one element; removing it matches the
    // model-space text stream (textStreamOf skips .padify-math too).
    frag.querySelectorAll('.padify-math, .padify-voice, audio').forEach((el) => el.remove());
    return (frag.textContent ?? '').replace(/\u200B/g, '').slice(-n);
  }

  // -------------------------------------------------------------------------
  // Formatting.
  // -------------------------------------------------------------------------

  insertText(text: string, options?: { selectInserted?: boolean }): boolean {
    if (text === '') {
      return false;
    }
    // The live caret's exact spot, captured before the pipeline runs: a
    // caret at a BLOCK START sits on a stream offset the resolver can only
    // answer as "the previous run's end" (both are the same number —
    // blocks hold no stream), and an insertion resolved from the number
    // alone landed on the wrong side (paste at a line's start went into
    // the line above; paste after a bold run typed into the bold).
    const caretSpot = liveCollapsedSpot(this.element);
    return this.command((model, coverage) => {
      const prefer = this.preferInModel(caretSpot, model, coverage[0]);
      const result = insertPlainText(model, coverage, text, prefer);
      if (result.changed && options?.selectInserted) {
        // The replacement spans exactly [start, start + text.length) in
        // stream offsets — re-selecting it lets the caller repeat the
        // gesture (Tab/Shift+Tab) over the same lines. The paint→placement
        // machinery maps the offsets onto the repainted surface.
        return { ...result, intent: { range: [coverage[0], coverage[0] + text.length] } };
      }
      return result;
    });
  }

  /**
   * The engine's own deletion of the current selection (see the port
   * interface): one history group, one undo step, the caret collapses at
   * the deletion point. The context menu's Cut and Delete used to fall
   * into a raw Range fallback here (insertText('') refuses by contract),
   * mutating the DOM behind the engine's back — Ctrl+Z could not restore
   * the cut words.
   */
  deleteSelection(): boolean {
    const selection = captureOffsets(this.element);
    if (!selection) {
      return false;
    }
    const coverage = ordered(selection);
    if (coverage[1] <= coverage[0]) {
      return false;
    }
    const done = this.command((model, covered) => {
      const result = deleteCoveredRange(model, covered);
      // Collapse at the deletion point — a zero-length range places the
      // caret there (see applyPlacement).
      return result.changed ? { ...result, intent: { range: [covered[0], covered[0]] } } : result;
    });
    if (done) {
      // The emptied-note skeleton rule the native delete path follows
      // (same normalization, inside the group the command just closed).
      this.normalizeAfterDelete();
    }
    return done;
  }

  /**
   * The typing-substitution seam (see the port contract): the substitution
   * rule and its boundary veto live in typing-substitutions.ts; the engine
   * contributes the one thing only it can — the splice through the
   * canonical model, in one history group of its own. The typed burst
   * around the substitution keeps its own shape, so undo #1 hands the raw
   * characters back (Word's autocorrect manners) and undo #2 continues
   * with the burst — no new history vocabulary was invented for this.
   */
  replaceBeforeCaret(
    find: string,
    replacement: string,
    appliesAfterPrefix?: (linePrefix: string) => boolean,
    appliesInDocument?: (textBeforePair: string) => boolean,
  ): boolean {
    if (this.inert || this.composing) {
      return false;
    }
    const selection = captureOffsets(this.element);
    if (!selection || selection.anchor !== selection.focus) {
      return false; // ranged selection — the substitution is a typing-time gesture
    }
    return this.command((model, coverage) =>
      replaceBeforeCaretOp(
        model,
        coverage[0],
        find,
        replacement,
        appliesAfterPrefix ?? (() => true),
        appliesInDocument,
      ),
    );
  }

  /**
   * The styled-paste path: an HTML fragment goes in at the caret after a
   * pass through the note's own sanitizer — the formatting subset (bold,
   * italic, lists, links…) survives, external junk never enters. The
   * browser does the splicing (execCommand), so the caret lands after
   * the inserted content by native semantics and the boundary-side
   * question never arises; the 'input' event that follows re-absorbs the
   * surface into the model, whose history group the paste's own
   * beforeinput already opened — one undo step for the whole paste.
   */
  insertHtml(html: string): boolean {
    const clean = this.deps.sanitize(html).trim();
    if (!clean) {
      return false;
    }
    if (typeof document.execCommand !== 'function') {
      return false;
    }
    this.typingGroupOpen = false;
    this.pendingMarks.clear();
    try {
      return document.execCommand('insertHTML', false, clean);
    } catch {
      return false;
    }
  }

  applyFormat(command: EditorCommand): boolean {
    if (command === 'removeFormat') {
      const selection = captureOffsets(this.element);
      if (!selection) {
        return false;
      }
      const coverage = ordered(selection);
      if (coverage[1] <= coverage[0]) {
        return false;
      }
      return this.command((model) => removeInlineFormatting(model, coverage));
    }
    const mark = FORMAT_MARKS[command];
    const selection = captureOffsets(this.element);
    if (!selection) {
      return false;
    }
    const coverage = ordered(selection);
    if (coverage[1] <= coverage[0]) {
      // Collapsed caret: toggle the pending mark state relative to the live DOM
      // so pressing Ctrl+B twice cancels and pressing Ctrl+B inside <b>bold</b>
      // splits the upcoming text outside <b> without disturbing existing runs.
      const liveActive = ModelPort.FORMAT_FAMILIES[command].some(
        (tag) => this.inlineAtCaret(tag) !== null,
      );
      const desired = !this.queryFormat(command);
      if (desired === liveActive) {
        this.pendingMarks.delete(command);
      } else {
        this.pendingMarks.set(command, desired ? 'on' : 'off');
      }
      return true;
    }
    // The family rides along (COR-4): the ranged toggle must read every
    // spelling the corpus admits (b/strong, i/em, s/strike/del) — the
    // exact-tag comparison nested <strong><b> when markdown-imported
    // bold was toggled with the toolbar button.
    return this.command((model) =>
      toggleMark(model, coverage, mark, ModelPort.FORMAT_FAMILIES[command]),
    );
  }

  /** The stored spellings of each format family (corpus admits both). */
  private static readonly FORMAT_FAMILIES: Readonly<Record<FormatCommand, readonly string[]>> = {
    bold: ['b', 'strong'],
    italic: ['i', 'em'],
    underline: ['u'],
    strikeThrough: ['s', 'strike', 'del'],
  };

  queryFormat(command: FormatCommand): boolean {
    const pending = this.pendingMarks.get(command);
    if (pending !== undefined) {
      return pending === 'on';
    }
    return ModelPort.FORMAT_FAMILIES[command].some((tag) => this.inlineAtCaret(tag) !== null);
  }

  applyBlockFormat(format: BlockFormat): boolean {
    return this.command((model, coverage) => applyBlockTag(model, coverage, format));
  }

  queryBlockFormat(): BlockFormat | null {
    const block = this.blockAtCaret();
    if (!block) {
      return 'p';
    }
    const tag = block.tagName;
    if (tag === 'H1' || tag === 'H2' || tag === 'H3') {
      return tag.toLowerCase() as BlockFormat;
    }
    if (tag === 'BLOCKQUOTE') {
      return 'blockquote';
    }
    if (tag === 'PRE') {
      return 'pre';
    }
    return 'p';
  }

  toggleList(kind: ListKind): boolean {
    return this.command((model, coverage) => toggleListKind(model, coverage, kind));
  }

  queryListKind(): ListKind | null {
    const list = this.listAtCaret();
    if (!list) {
      return null;
    }
    if (list.tagName === 'OL') {
      return 'ol';
    }
    return list.hasAttribute(CHECKLIST_ATTR) ? 'checklist' : 'ul';
  }

  // -------------------------------------------------------------------------
  // Links.
  // -------------------------------------------------------------------------

  insertLink(href: string): boolean {
    const selection = captureOffsets(this.element);
    if (!selection) {
      return false;
    }
    if (ordered(selection)[1] <= ordered(selection)[0]) {
      return false; // nothing to link — the contract promises false
    }
    return this.command((model, coverage) => wrapLink(model, coverage, href));
  }

  insertLinkAsText(href: string): boolean {
    return this.command((model, coverage) => plantLink(model, coverage[0], href));
  }

  removeLink(): boolean {
    const selection = captureOffsets(this.element);
    if (!selection) {
      return false;
    }
    return this.command((model, coverage) => unwrapLinkAt(model, coverage[0]));
  }

  queryLinkHref(): string | null {
    const anchor = this.inlineAtCaret('a');
    return anchor?.getAttribute('href') ?? null;
  }

  retargetLink(href: string): boolean {
    const selection = captureOffsets(this.element);
    if (!selection) {
      return false;
    }
    return this.command((model, coverage) => retargetAnchorAt(model, coverage[0], href));
  }

  // -------------------------------------------------------------------------
  // Math equations.
  // -------------------------------------------------------------------------

  insertMath(latex: string): boolean {
    const value = latex.trim();
    if (value === '') {
      return false;
    }
    return this.command((model, coverage) => plantMath(model, coverage[0], value));
  }

  insertVoiceCard(ref: string, durationMs: number): boolean {
    // The gate the storage subset enforces on reload — the op refuses a
    // ref that would not survive it (a junk ref is a junk card).
    if (
      !/^padify-att:[A-Za-z0-9_-]{8,64}$/.test(ref) ||
      !Number.isInteger(durationMs) ||
      durationMs <= 0
    ) {
      return false;
    }
    const caretSpot = liveCollapsedSpot(this.element);
    return this.command((model, coverage) =>
      plantVoiceCard(
        model,
        coverage[0],
        ref,
        durationMs,
        this.preferInModel(caretSpot, model, coverage[0]),
      ),
    );
  }

  queryMathAtCaret(): { latex: string; id: string } | null {
    const shell = this.shellAtCaret();
    if (!shell) {
      return null;
    }
    return { latex: shell.getAttribute('data-latex') ?? '', id: ensureMathId(shell) };
  }

  updateMath(id: string, latex: string): boolean {
    const value = latex.trim();
    if (value === '' || !/^m\d+$/.test(id)) {
      return false;
    }
    const shell = this.element.querySelector<HTMLElement>(`.padify-math[${MATH_ID_ATTR}="${id}"]`);
    if (!shell) {
      return false;
    }
    const shells = Array.from(this.element.querySelectorAll('.padify-math'));
    const index = shells.indexOf(shell);
    if (index === -1) {
      return false;
    }
    return this.mutate((model) => retargetMath(model, index, value));
  }

  undo(): boolean {
    return this.walkHistory('undo');
  }

  redo(): boolean {
    return this.walkHistory('redo');
  }

  /**
   * One history walk, both directions — the pair used to be two
   * byte-identical bodies that could only drift apart. Absorb, capture,
   * pop the direction's entry, repaint, reselect with the popped caret
   * falling back to the live one (end of the note when neither exists).
   */
  private walkHistory(direction: 'undo' | 'redo'): boolean {
    // Undoing closes the typing burst: the popped group is gone, so the
    // next keystroke must open a NEW one. The flag otherwise stays armed
    // and every later keystroke on the note silently bypasses the history
    // (type → undo → type → undo did nothing — the second burst continued
    // a group that no longer existed). Redo walks the same discipline: a
    // redo is a history walk, not a burst continuation.
    this.typingGroupOpen = false;
    this.absorb();
    const current = serialize(this.model);
    // The caret rides BOTH ways: the live one becomes the popped entry's
    // pair (the state being left), and the popped entry's caret — where
    // that state was actually left — is where the walk puts the caret
    // back. Reusing the live offsets instead drifts the caret into the
    // restored text whenever the undone edit changed the length before it
    // (a tab taken back put the caret after the first letter; a redone tab
    // put it INSIDE the last word, and the next keystroke typed mid-word).
    const selection = captureOffsets(this.element);
    const restore =
      direction === 'undo'
        ? this.history.undo(current, selection)
        : this.history.redo(current, selection);
    if (restore === null) {
      return false;
    }
    this.pendingMarks.clear();
    this.paint(restore.state);
    this.element.dispatchEvent(new Event('input', { bubbles: true }));
    if (restore.caret) {
      this.reselect(restore.caret, streamLengthOf(this.element));
    } else if (selection) {
      this.reselect(selection, streamLengthOf(this.element));
    } else {
      placeCaretAtSpot(this.element, spotAtStream(this.element, streamLengthOf(this.element)));
    }
    return true;
  }

  canUndo(): boolean {
    return this.history.canUndo();
  }

  canRedo(): boolean {
    return this.history.canRedo();
  }

  // -------------------------------------------------------------------------
  // The Docs-style vocabulary.
  // -------------------------------------------------------------------------

  setFontSize(px: number): boolean {
    if (!Number.isFinite(px) || px < 1 || px > 400) {
      return false;
    }
    return this.applyInlineStyle('font-size', `${px}px`);
  }

  setFontFamily(family: string): boolean {
    const name = family.trim().replace(/["']/g, '');
    if (name === '') {
      return false;
    }
    return this.applyInlineStyle('font-family', name);
  }

  setTextColor(color: string): boolean {
    const value = color.trim();
    if (value === '') {
      return false;
    }
    return this.applyInlineStyle('color', value);
  }

  queryTextColor(): string | null {
    const run = this.styledSpanAtCaret('color');
    if (!run) {
      return null;
    }
    // The engine itself writes hex (setInlineStyle stores the picked
    // #rrggbb); rgb(...) is the legacy execCommand dialect — accept both.
    return normalizeHex(run) ?? rgbStringToHex(run);
  }

  setHighlight(color: string): boolean {
    const value = color.trim();
    if (value === '') {
      return false;
    }
    if (value === 'transparent') {
      return this.clearHighlight();
    }
    return this.applyInlineStyle('background-color', value);
  }

  queryHighlight(): string | null {
    const run = this.styledSpanAtCaret('background-color');
    if (!run) {
      return null;
    }
    // Same dialects as the ink query; 'transparent' reads as none (the
    // stored spelling of a cleared highlight never carries a declaration).
    return normalizeHex(run) ?? rgbStringToHex(run);
  }

  /**
   * "None": a collapsed caret in a styled run clears that run's ink; a
   * ranged selection strips the declaration from every span it touches
   * (entirely — Chrome's hilite-None semantics, pinned by the highlight
   * spec); nothing to clear is a no-op success.
   */
  private clearHighlight(): boolean {
    const selection = captureOffsets(this.element);
    if (!selection) {
      return false;
    }
    const coverage = ordered(selection);
    if (coverage[1] > coverage[0]) {
      return this.command((model) => clearInlineStyle(model, coverage, 'background-color'));
    }
    // Collapsed: the styled run the caret sits in, addressed structurally
    // (a marker run holds no stream position).
    const runIndex = this.styledRunIndexAtCaret();
    if (runIndex === null) {
      return true; // nothing to clear — plain ink is already the state
    }
    return this.command((model) => clearStyledCaretRun(model, runIndex));
  }

  /** The index of the styled caret run the caret sits in, or null. */
  private styledRunIndexAtCaret(): number | null {
    const selection = this.selection();
    if (!selection || selection.rangeCount === 0) {
      return null;
    }
    let el: HTMLElement | null =
      selection.getRangeAt(0).startContainer instanceof HTMLElement
        ? (selection.getRangeAt(0).startContainer as HTMLElement)
        : selection.getRangeAt(0).startContainer.parentElement;
    let run: HTMLElement | null = null;
    while (el && el !== this.element) {
      if (el.tagName === 'SPAN' && el.textContent === '\u200B' && el.getAttribute('style')) {
        run = el;
        break;
      }
      el = el.parentElement;
    }
    if (!run) {
      return null;
    }
    const runs = Array.from(this.element.querySelectorAll('span')).filter(
      (span) => span.textContent === '\u200B' && span.getAttribute('style'),
    );
    const index = runs.indexOf(run);
    return index === -1 ? null : index;
  }

  applyScript(type: ScriptType): boolean {
    const tag = type === 'super' ? 'sup' : 'sub';
    const selection = captureOffsets(this.element);
    if (!selection) {
      return false;
    }
    const coverage = ordered(selection);
    if (coverage[1] > coverage[0]) {
      return this.command((model) => toggleMark(model, coverage, tag));
    }
    // Collapsed caret. Inside a live script: split out of it (nested
    // chains repaired in one press, the guard keeps typing plain).
    const other: ScriptType = type === 'super' ? 'sub' : 'super';
    if (this.inlineAtCaret(tag)) {
      const opposite = type === 'super' ? ('sub' as const) : ('sup' as const);
      return this.command((model) => splitScriptChain(model, coverage[0], tag, opposite));
    }
    this.pendingMarks.delete(other);
    if (this.pendingMarks.get(type) === 'on') {
      this.pendingMarks.delete(type);
    } else {
      this.pendingMarks.set(type, 'on');
    }
    return true;
  }

  queryScript(type: ScriptType): boolean {
    if (this.pendingMarks.get(type) === 'on') {
      return true;
    }
    return this.inlineAtCaret(type === 'super' ? 'sup' : 'sub') !== null;
  }

  applyAlignment(align: Alignment): boolean {
    return this.command((model, coverage) =>
      setBlockStyleProp(model, coverage, 'text-align', align),
    );
  }

  queryAlignment(): Alignment | null {
    const block = this.blockAtCaret();
    if (!block) {
      return 'left';
    }
    const value = block.getAttribute('style')?.match(/text-align:\s*(\w+)/)?.[1];
    if (value === 'center' || value === 'right' || value === 'justify') {
      return value;
    }
    return 'left';
  }

  indent(): boolean {
    return this.shiftIndent(1);
  }

  outdent(): boolean {
    return this.shiftIndent(-1);
  }

  /**
   * The one indent walk, both directions — the pair used to be two
   * byte-identical bodies. A list nests/un-nests its item; a block steps
   * its margin by the delta with the caret pinned to the block's start.
   */
  private shiftIndent(delta: 1 | -1): boolean {
    // The live caret's spot disambiguates a BLOCK-START caret (its offset
    // alone answers the previous block — see insertPlainText's prefer).
    const caretSpot = liveCollapsedSpot(this.element);
    if (this.queryListKind() !== null) {
      const nest = delta > 0;
      return this.command((model, coverage) =>
        (nest ? nestListItem : unnestListItem)(
          model,
          coverage[0],
          this.preferInModel(caretSpot, model, coverage[0]),
        ),
      );
    }
    return this.command((model, coverage) => {
      const prefer = this.preferInModel(caretSpot, model, coverage[0]);
      const result = shiftBlockIndent(model, coverage, delta, prefer);
      if (!result.changed) {
        return result;
      }
      // Keep the caret on the block's start — a numeric restore of the
      // boundary offset resolves to the END of the line above (the
      // ambiguity the live spot exists to break), and the next keystroke
      // would type into that line instead of the indented one.
      return { changed: true, intent: prefer ? { spot: prefer } : { preserve: true } };
    });
  }

  /**
   * The Tab-KEY gesture over a bare text stream — a classic note that
   * never grew element blocks (the loaded welcome note, fresh typing
   * before the first Enter). Such a note is ONE model block, so the
   * block-indent command would step the margin of the whole document
   * from a single press; there the tab is the line-oriented gesture a
   * plain note always had: a literal tab at the caret, one per selected
   * line over a spanning selection, Shift reverses by stripping.
   *
   * Returns null when the caret is not in a bare stream — the caller
   * falls back to indent()/outdent() (the formatting commands the
   * toolbar rides, which must keep their block semantics). The stream
   * is one text run, so the line splice cannot merge blocks.
   */
  tabStream(shift: boolean): boolean | null {
    if (!this.inBareStream()) {
      return null;
    }
    const selection = this.selection();
    if (!selection || selection.rangeCount === 0) {
      return null;
    }
    const range = selection.getRangeAt(0);
    const hasBrInside =
      range.commonAncestorContainer instanceof Element &&
      range.cloneContents().querySelector('br') !== null;
    const selected = selection.toString();
    if (shift || selected.indexOf('\n') !== -1 || hasBrInside) {
      const caretSpot = liveCollapsedSpot(this.element);
      return this.command((model, coverage) =>
        shiftBareStreamTabs(
          model,
          coverage,
          shift ? -1 : 1,
          this.preferInModel(caretSpot, model, coverage[0]),
        ),
      );
    }
    return this.insertText('\t');
  }

  /**
   * The Tab-KEY gesture on a PLAIN note: the indent is TEXT — a literal
   * tab character per line — never a margin style. The selection
   * highlight paints text runs only, so a margin indent never lights up
   * and a selected range read as "not all tabs are selected"; a tab
   * character selects, copies and pastes as the text it is. Bare streams
   * keep the line-splice (the whole document is one run there); blocks
   * take the per-block op. Returns null when the gesture is not ours —
   * lists nest and cells walk through the caller's indent()/outdent()
   * fallback, and a Shift+Tab with no leading tab anywhere leaves the
   * legacy margin indents reachable.
   */
  tabPlainText(shift: boolean): boolean | null {
    if (this.queryListKind() !== null || this.cellAtCaret()) {
      return null;
    }
    if (this.inBareStream()) {
      return this.tabStream(shift);
    }
    const selection = this.selection();
    if (!selection || selection.rangeCount === 0) {
      return null;
    }
    if (selection.isCollapsed) {
      if (!shift) {
        return this.insertText('\t');
      }
      const caretSpot = liveCollapsedSpot(this.element);
      const stripped = this.command((model, coverage) =>
        unindentTabLine(model, coverage, this.preferInModel(caretSpot, model, coverage[0])),
      );
      // Nothing to strip → null: the caller's outdent() fallback keeps
      // the legacy margin indents reachable from the same gesture.
      return stripped ? true : null;
    }
    const shifted = this.command((model, coverage) =>
      shiftLineTabs(model, coverage, shift ? -1 : 1),
    );
    return shifted ? true : null;
  }

  /**
   * The Backspace gesture at the start of a TAB-indented block (plain
   * notes carry the indent as text — see tabPlainText). Docs/VS Code
   * parity with the margin gesture: the first press unwinds one indent
   * level, the merge waits for the next. Returns null when the gesture
   * does not apply and the native delete must proceed — a ranged
   * selection, a caret that is not at its block's first position, no
   * leading tab on the line, or a caret inside a list/table cell.
   */
  unindentTabAtBlockStart(): boolean | null {
    const spot = liveCollapsedSpot(this.element);
    if (!spot) {
      return null;
    }

    let el: HTMLElement | null =
      spot.kind === 'text' ? spot.node.parentElement : (spot.node as HTMLElement);
    while (el && el !== this.element && !BLOCK_TAGS.test(el.tagName)) {
      el = el.parentElement;
    }
    if (!el || el === this.element || /^(LI|TD|TH)$/.test(el.tagName)) {
      return null;
    }

    const atStart =
      spot.kind === 'element'
        ? spot.node === el && spot.childIndex === 0
        : streamOffsetOfSpot(el, spot) === 0;
    if (!atStart) {
      return null;
    }

    const first = firstStreamTextNode(el);
    if (!first || !/^\u200B*\t/.test(first.nodeValue ?? '')) {
      return null;
    }

    return this.command((model, coverage) => {
      const prefer = this.preferInModel(spot, model, coverage[0]);
      return unindentTabLine(model, coverage, prefer);
    });
  }

  /**
   * The Backspace gesture at the start of a margin-indented block. The
   * native delete merges the block into the line above in one press —
   * the indent AND the line boundary vanish together, and the absorb
   * pass littered the merged run with span wrappers. Docs unwinds the
   * indent first and merges only on the next press, so this intercepts
   * the caret-at-indented-block-start case (live spot, not the numeric
   * stream offset — the side of a block boundary is exactly what that
   * offset cannot tell). Returns null when the gesture does not apply
   * and the native delete must proceed.
   */
  unindentAtBlockStart(): boolean | null {
    const spot = liveCollapsedSpot(this.element);
    if (!spot) {
      return null;
    }

    // The block the caret opens. Lists and table cells own their
    // structure (Tab nests there), so their Backspace stays native.
    let el: HTMLElement | null =
      spot.kind === 'text' ? spot.node.parentElement : (spot.node as HTMLElement);
    while (el && el !== this.element && !BLOCK_TAGS.test(el.tagName)) {
      el = el.parentElement;
    }
    if (!el || el === this.element) {
      return null;
    }

    // Block start: the spot's stream offset inside the block is zero.
    // An element caret sitting ON the block at child index 0 counts too.
    const atStart =
      spot.kind === 'element'
        ? spot.node === el && spot.childIndex === 0
        : streamOffsetOfSpot(el, spot) === 0;
    if (!atStart) {
      return null;
    }

    // Backspace at the start of the FIRST item of its list (no content
    // above in the same list) leaves the list, Docs/Notion style: a nested
    // item lifts one level, a top-level item becomes a plain paragraph and
    // the list closes around the gap when it emptied. Native Chromium
    // NO-OPS here — the first press did nothing at all, the user was stuck
    // in the list. Items with anything above (an item, or the previous
    // item's sublist) keep the native merge.
    if (el.tagName === 'LI') {
      if (el.previousElementSibling) {
        return null; // the native merge into the content above is right
      }
      return this.command((model, coverage) =>
        unnestListItem(model, coverage[0], this.preferInModel(spot, model, coverage[0])),
      );
    }
    if (/^(TD|TH)$/.test(el.tagName)) {
      return null;
    }

    const margin = marginLeftPxOf(el);
    if (margin <= 0) {
      return null;
    }

    return this.command((model, coverage) => {
      // The op must keep the caret ON THE BLOCK'S START — the boundary
      // side the numeric coverage cannot carry. After unwinding, offset
      // N reads as "end of the line above" on the repainted surface, so
      // a plain preserve would strand the caret there and the next
      // Backspace would eat that line's last character instead of
      // merging. The model twin of the live spot pins the side.
      const prefer = this.preferInModel(spot, model, coverage[0]);
      const result = shiftBlockIndent(model, coverage, -1, prefer);
      if (!result.changed) {
        return result;
      }
      return { changed: true, intent: prefer ? { spot: prefer } : { preserve: true } };
    });
  }

  /** True when BOTH selection ends sit in text directly under the root,
   *  crossing no element block on the way up (inline runs like <b> count —
   *  they are part of the stream). A selection that reaches any block
   *  keeps the block gesture, even when its start end is bare. */
  private inBareStream(): boolean {
    const selection = this.selection();
    if (!selection || selection.rangeCount === 0) {
      return false;
    }
    const range = selection.getRangeAt(0);
    for (const end of [range.startContainer, range.endContainer]) {
      let el: HTMLElement | null = end instanceof HTMLElement ? end : end.parentElement;
      while (el && el !== this.element && !BLOCK_TAGS.test(el.tagName)) {
        el = el.parentElement;
      }
      if (el !== this.element) {
        return false;
      }
    }
    return true;
  }

  insertHorizontalRule(): boolean {
    return this.command((model, coverage) => plantRule(model, coverage[0]));
  }

  // -------------------------------------------------------------------------
  // Tables.
  // -------------------------------------------------------------------------

  insertTable(rows: number, cols: number): boolean {
    return this.command((model, coverage) => plantTable(model, coverage[0], rows, cols));
  }

  queryTableContext(): TableCellContext | null {
    const at = this.cellAtCaret();
    if (!at) {
      return null;
    }
    const rows = Array.from(at.table.querySelectorAll('tr'));
    const rowIndex = rows.findIndex((row) => row.contains(at.cell));
    if (rowIndex === -1) {
      return null;
    }
    const cols = rows[rowIndex]!.children.length;
    const colIndex = Array.prototype.indexOf.call(rows[rowIndex]!.children, at.cell);
    return { rows: rows.length, cols, rowIndex, colIndex: colIndex === -1 ? 0 : colIndex };
  }

  /** The table + cell the caret sits in — structural, from the live
   *  selection (an empty table holds no stream positions to point at). */
  private cellAtCaret(): { table: HTMLTableElement; cell: HTMLTableCellElement } | null {
    const selection = this.selection();
    if (!selection || selection.rangeCount === 0) {
      return null;
    }
    const node = selection.getRangeAt(0).startContainer;
    let el: HTMLElement | null = node instanceof HTMLElement ? node : node.parentElement;
    while (el && el !== this.element) {
      if (el.tagName === 'TD' || el.tagName === 'TH') {
        const table = el.closest('table');
        if (table instanceof HTMLTableElement && this.element.contains(table)) {
          return { table, cell: el as HTMLTableCellElement };
        }
        return null;
      }
      el = el.parentElement;
    }
    return null;
  }

  moveTableCellFocus(step: 1 | -1): boolean {
    const context = this.queryTableContext();
    if (!context) {
      return false;
    }
    const at = this.cellAtCaret();
    if (!at) {
      return false;
    }
    const rows = Array.from(at.table.querySelectorAll('tr'));
    const targetCol = context.colIndex + step;
    // At the table's edge, focus STOPS (the caller already suppressed the
    // native Tab): clamping first and comparing after used to wrap the last
    // cell of the last row back to its own row's FIRST cell (and
    // Shift+Tab symmetrically) — the caret teleported instead of stopping.
    if (context.rowIndex === rows.length - 1 && targetCol >= context.cols) {
      return false; // forward off the last row
    }
    if (context.rowIndex === 0 && targetCol < 0) {
      return false; // backward off the first row
    }
    const clampedRow = Math.min(
      Math.max(context.rowIndex + Math.floor(targetCol / context.cols), 0),
      rows.length - 1,
    );
    const clampedCol = ((targetCol % context.cols) + context.cols) % context.cols;
    if (clampedRow === context.rowIndex && clampedCol === context.colIndex) {
      return false;
    }
    const cell = rows[clampedRow]?.children[clampedCol];
    if (!(cell instanceof HTMLElement)) {
      return false;
    }
    const range = document.createRange();
    range.selectNodeContents(cell);
    range.collapse(false);
    const live = this.selection();
    live?.removeAllRanges();
    live?.addRange(range);
    return true;
  }

  runTableAction(action: string): boolean {
    const at = this.cellAtCaret();
    if (!at) {
      return false;
    }
    // cellAtCaret reads the live surface; the operation runs on the model.
    // Same structure after absorb, so the surface nodes map to their model
    // counterparts by child-index path.
    return this.command((model) => {
      const table = this.surfaceNodeInModel(at.table) as HTMLTableElement | null;
      const cell = this.surfaceNodeInModel(at.cell) as HTMLTableCellElement | null;
      if (!(table instanceof HTMLTableElement) || !(cell instanceof HTMLTableCellElement)) {
        return { changed: false };
      }
      return runTableActionAt(model, table, cell, action);
    });
  }

  /** The model counterpart of a surface node (same structure, by path). */
  private surfaceNodeInModel(node: Node): Node | null {
    const path = pathTo(this.element, node);
    return path ? nodeAtPath(this.model, path) : null;
  }

  /**
   * The model-space twin of a captured surface caret spot, mapped inside
   * a command callback (the model is fresh there); null stays null.
   */
  private preferInModel(
    caretSpot: DomSpot | null,
    model: HTMLElement,
    offset: number,
  ): DomSpot | null {
    return caretSpot ? this.modelSpotFor(caretSpot, model, offset) : null;
  }

  /**
   * The model-space twin of a captured surface caret spot — but only when
   * the model provably agrees with it: the node must exist at the same
   * path (parse may have merged runs the live DOM kept separate) and the
   * spot's stream offset must equal the captured coverage. Anything else
   * answers null and the offset resolution stands.
   */
  private modelSpotFor(spot: DomSpot, model: HTMLElement, offset: number): DomSpot | null {
    const path = pathTo(this.element, spot.node);
    if (!path) {
      return null;
    }
    const target = nodeAtPath(model, path);
    if (!target) {
      return null;
    }
    if (spot.kind === 'text') {
      if (target.nodeType !== Node.TEXT_NODE) {
        return null;
      }
      const text = target as Text;
      if (boundaryToStream(model, text, spot.raw) !== offset) {
        return null;
      }
      return { kind: 'text', node: text, raw: spot.raw };
    }
    if (!(target instanceof Element)) {
      return null;
    }
    if (boundaryToStream(model, target, spot.childIndex) !== offset) {
      return null;
    }
    return { kind: 'element', node: target, childIndex: spot.childIndex };
  }

  // -------------------------------------------------------------------------
  // Surface event plumbing.
  // -------------------------------------------------------------------------

  /**
   * Links and equations announce their clicks for the toolbar's popovers
   * (the chip under a link, the equation bubble); checklist gutter clicks
   * toggle the box through the model. Nothing here mutates the DOM by
   * hand — the mutations are one command away, in the model.
   */
  private onSurfaceClick(mouse: MouseEvent): void {
    if (mouse.button !== 0) {
      return;
    }
    const target = mouse.target as Element | null;

    // Link chip / Ctrl+click-open.
    const anchor = target?.closest?.('a');
    if (anchor && this.element.contains(anchor)) {
      const href = anchor.getAttribute('href');
      if (href) {
        document.dispatchEvent(
          new CustomEvent('padify:link-click', {
            detail: { href, anchor, openInNewTab: mouse.ctrlKey || mouse.metaKey },
          }),
        );
        return;
      }
    }

    // Equation bubble.
    const shell = target?.closest?.('.padify-math');
    if (shell instanceof HTMLElement && this.element.contains(shell)) {
      document.dispatchEvent(
        new CustomEvent('padify:math-click', {
          detail: { id: ensureMathId(shell), latex: shell.getAttribute('data-latex') ?? '' },
        }),
      );
      return;
    }

    // Checklist gutter toggle.
    const item = target?.closest?.('li');
    const list = item?.closest('ul');
    if (
      item instanceof HTMLElement &&
      list instanceof HTMLElement &&
      list.hasAttribute(CHECKLIST_ATTR) &&
      this.element.contains(item)
    ) {
      const rect = item.getBoundingClientRect();
      if (mouse.clientX - rect.left > CHECKLIST_GUTTER_PX) {
        return;
      }
      const lists = Array.from(this.element.querySelectorAll(`ul[${CHECKLIST_ATTR}]`));
      const listIndex = lists.indexOf(list);
      const itemIndex = Array.prototype.indexOf.call(list.children, item);
      if (listIndex === -1 || itemIndex === -1) {
        return;
      }
      this.command((model) => flipChecklistItem(model, listIndex, itemIndex));
    }
  }

  /**
   * Undo/redo interception: the engine owns history, so the native stack
   * must never run behind it (a native undo would rewrite the surface
   * without the model or the history knowing). Keydown catches the
   * shortcuts; beforeinput catches the mobile/IME history events.
   */
  private onKeyDown(event: KeyboardEvent): void {
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    // Cursor navigation or select-all closes any open typing burst and clears
    // unconsumed collapsed pending marks so undo boundaries stay clean.
    if (
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowDown' ||
      event.key === 'Home' ||
      event.key === 'End' ||
      event.key === 'PageUp' ||
      event.key === 'PageDown' ||
      (mod && !event.shiftKey && !event.altKey && key === 'a')
    ) {
      this.typingGroupOpen = false;
      this.pendingMarks.clear();
    }
    if (!mod) {
      return;
    }
    if (!event.shiftKey && key === 'z') {
      event.preventDefault();
      this.undo();
      return;
    }
    if (!event.shiftKey && key === 'y') {
      event.preventDefault();
      this.redo();
      return;
    }
    if (event.shiftKey && key === 'z') {
      event.preventDefault();
      this.redo();
    }
  }

  /**
   * Group boundaries: a burst of same-kind typing continues the open
   * group (one undo step for the whole phrase); anything else opens a new
   * one, snapshotting the pre-group state before the browser edits.
   */
  private onBeforeInput(event: InputEvent): void {
    if (this.composing) {
      return;
    }
    const type = event.inputType ?? '';
    if (type === 'historyUndo') {
      event.preventDefault();
      this.undo();
      return;
    }
    if (type === 'historyRedo') {
      event.preventDefault();
      this.redo();
      return;
    }
    if (type === '') {
      return;
    }
    // Enter's block escapes (Docs parity): the key on an empty quote line
    // or a code block's trailing empty line leaves the style instead of
    // continuing it — the same double-Enter exit the lists already have.
    // Without this the user cannot leave a quote or a code block with the
    // keyboard at all (Chromium happily quotes/monospaces forever).
    if (type === 'insertParagraph' && this.enterEscapesBlock()) {
      event.preventDefault();
      return;
    }
    // The declined PRE escape's engine fork: WebKit's native Enter in a
    // code block SPLITS the pre (the engine probe pinned it — two <pre>s
    // where Chromium grows one line), so the moment the escape said
    // "not my line, the caret is in the code's content", THIS engine's
    // Enter must be app-owned or every in-code Enter shatters the block.
    // Chromium fires insertLineBreak for the same keypress and never
    // reaches this branch — its native line break is already correct.
    if (type === 'insertParagraph' && this.enterContinuesPre()) {
      event.preventDefault();
      return;
    }
    if (TYPING_INPUT_TYPES.has(type)) {
      const sel = captureOffsets(this.element);
      // Typing over a non-collapsed selection replaces text and starts a fresh undo group.
      if (sel && sel.anchor !== sel.focus) {
        this.typingGroupOpen = false;
      }
      if (this.typingGroupOpen) {
        return; // continuation of the open burst
      }
      this.typingGroupOpen = true;
      this.absorb();
      this.history.openGroup(serialize(this.model), sel);
      return;
    }
    this.typingGroupOpen = false;
    this.absorb();
    this.history.openGroup(serialize(this.model), captureOffsets(this.element));
  }

  /**
   * Enter's block escapes (called from onBeforeInput for insertParagraph).
   *
   * An EMPTY quote line converts to a plain paragraph — Enter at the end
   * of a quote, then Enter again on the empty line it produced, leaves
   * the quote. A code block's trailing EMPTY line splits off into a plain
   * paragraph after the code — Enter at the end of the code, Enter again,
   * leaves the block. Both mirror the double-Enter list exit the surface
   * already has; Enter anywhere else keeps its native behavior.
   *
   * Returns true when the Enter was handled and must not reach the
   * browser.
   */
  private enterEscapesBlock(): boolean {
    const spot = liveCollapsedSpot(this.element);
    if (!spot) {
      return false;
    }
    let el: HTMLElement | null =
      spot.kind === 'text' ? spot.node.parentElement : (spot.node as HTMLElement);
    while (el && el !== this.element && !BLOCK_TAGS.test(el.tagName)) {
      el = el.parentElement;
    }
    if (!el || el === this.element || /^(LI|TD|TH)$/.test(el.tagName)) {
      return false;
    }

    if (el.tagName === 'BLOCKQUOTE') {
      if (blockIsTextuallyBlank(el)) {
        // The empty quote line becomes a plain paragraph in place; the
        // caret stays where the quote's line had it.
        return this.command((model, coverage) => applyBlockTag(model, coverage, 'p'));
      }
      // Firefox keeps quote lines inside ONE blockquote with soft <br>
      // breaks (<blockquote>quoted words<br><br></blockquote> — #195).
      return this.command((model, coverage) =>
        exitBlockquoteBlock(model, this.preferInModel(spot, model, coverage[0])),
      );
    }

    if (el.tagName === 'PRE') {
      // exitPreBlock decides from the caret's model twin whether it sits
      // on the trailing blank line (element spots ON the pre included);
      // anything else answers UNCHANGED and the native Enter proceeds.
      return this.command((model, coverage) =>
        exitPreBlock(model, this.preferInModel(spot, model, coverage[0])),
      );
    }

    return false;
  }

  /** The escape's declined twin: the caret sits in a PRE's content, so
   *  Enter is a CODE LINE — owned by the app on engines whose native
   *  split would shatter the block (see the beforeinput fork). */
  private enterContinuesPre(): boolean {
    const spot = liveCollapsedSpot(this.element);
    if (!spot) {
      return false;
    }
    let el: HTMLElement | null =
      spot.kind === 'text' ? spot.node.parentElement : (spot.node as HTMLElement);
    while (el && el !== this.element && !BLOCK_TAGS.test(el.tagName)) {
      el = el.parentElement;
    }
    if (!el || el === this.element || el.tagName !== 'PRE') {
      return false;
    }
    return this.command((model, coverage) =>
      insertPreLineBreak(model, this.preferInModel(spot, model, coverage[0])),
    );
  }

  private buildPendingMarkSpecs(snapshot: Map<PendingMark, 'on' | 'off'>) {
    return Array.from(snapshot.entries()).map(([mark, mode]) => {
      if (mark === 'super') {
        return { tag: 'sup' as const, familyTags: ['sup'], mode };
      }
      if (mark === 'sub') {
        return { tag: 'sub' as const, familyTags: ['sub'], mode };
      }
      return {
        tag: FORMAT_MARKS[mark],
        familyTags: ModelPort.FORMAT_FAMILIES[mark],
        mode,
      };
    });
  }

  /**
   * Post-edit: arm the pending marks onto the just-typed text (the input's
   * data), clear them on anything that is not that insertion, normalize the
   * emptied note after deletes, and uncheck an empty checked item after
   * Enter — all inside the group the beforeinput opened.
   */
  private handleInput(event: InputEvent): void {
    if (this.composing) {
      return;
    }
    const type = event.inputType ?? '';

    // Pending marks: wrap or unwrap the inserted text inside the burst's own
    // group (its beforeinput opened it), so one undo removes text + wrap.
    if (this.pendingMarks.size > 0 && type === 'insertText' && typeof event.data === 'string') {
      const snapshot = new Map(this.pendingMarks);
      this.pendingMarks.clear();
      const data = event.data;
      if (data !== '') {
        const specs = this.buildPendingMarkSpecs(snapshot);
        this.commandInOpenGroup((model, coverage) => {
          if (coverage[1] > coverage[0]) {
            return { changed: false };
          }
          const caret = coverage[0];
          const from = Math.max(caret - data.length, 0);
          return applyPendingMarksOp(model, [from, caret], specs);
        });
      }
      return;
    }
    if (this.pendingMarks.size > 0 && type !== '' && !TYPING_INPUT_TYPES.has(type)) {
      this.pendingMarks.clear();
    }

    // Delete normalization: the emptied note becomes truly empty, and
    // surviving native merges lose their no-op wrappers.
    if (type.startsWith('delete') && !this.normalizing) {
      if (!this.normalizeAfterDelete()) {
        this.stripNoopMergeSpans();
      }
      return;
    }

    // Enter in a checklist: an empty checked continuation unchecks —
    // part of the Enter's own group.
    if (type === 'insertParagraph') {
      this.commandInOpenGroup((model) => uncheckEmptyItems(model));
    }
  }

  /**
   * The pending marks' composition twin: armed marks must apply to the
   * phrase the IME just composed, not leak past it to the next plain
   * keystroke.
   */
  private applyPendingMarkToComposition(): void {
    const start = this.compositionMarkStart;
    this.compositionMarkStart = null;
    if (this.pendingMarks.size === 0 || start === null) {
      return;
    }
    const selection = captureOffsets(this.element);
    if (!selection) {
      return;
    }
    const end = Math.max(selection.anchor, selection.focus);
    if (end <= start) {
      return; // a cancelled composition — the arm stays for the next insertion
    }
    const snapshot = new Map(this.pendingMarks);
    this.pendingMarks.clear();
    const specs = this.buildPendingMarkSpecs(snapshot);
    this.commandInOpenGroup((model) => applyPendingMarksOp(model, [start, end], specs));
  }

  /**
   * Native block merges (Chromium's Backspace) wrap the incoming run in
   * `<span style="background-color: transparent">` — the merged line
   * carries the dead wrapper until the next command repaints (absorb
   * alone cleans the model, not the surface). Unwrap those no-op spans
   * in place; the unwrap touches no text, so the caret's stream offset
   * lands exactly where the merge left it.
   */
  private stripNoopMergeSpans(): void {
    const dead = Array.from(this.element.querySelectorAll('span')).filter((span) => {
      if (span.classList.length > 0 || span.hasAttribute('data-latex')) {
        return false;
      }
      const style = span.getAttribute('style');
      if (!style) {
        return false;
      }
      const props = style
        .split(';')
        .map((declaration) => declaration.trim())
        .filter(Boolean);
      return props.length === 1 && /^background-color:\s*transparent$/i.test(props[0]!);
    });
    if (dead.length === 0) {
      return;
    }
    const selection = captureOffsets(this.element);
    for (const span of dead) {
      span.replaceWith(...span.childNodes);
    }
    if (selection) {
      this.reselect(selection, streamLengthOf(this.element));
    }
  }

  /**
   * Deleting everything leaves engines' skeletons (a bare br, an emptied
   * heading or list). The emptied note becomes truly empty — placeholder
   * back, caret on the first line, typing continues plain. Part of the
   * delete's own history group (the beforeinput already snapshotted the
   * pre-delete state), so one undo restores the deleted text.
   */
  private normalizeAfterDelete(): boolean {
    if (this.normalizing) {
      return false;
    }
    if (!this.isCaretInside()) {
      return false;
    }
    if (!surfaceLooksEmpty(this.element)) {
      return false;
    }
    this.normalizing = true;
    try {
      this.model = parse('');
      this.paint('');
      // The caret anchors at the very start of the surface — the only
      // position that renders on the placeholder's line.
      placeCaretAtSpot(this.element, { kind: 'element', node: this.element, childIndex: 0 });
      this.announce();
      return true;
    } finally {
      this.normalizing = false;
    }
  }

  // -------------------------------------------------------------------------
  // Surface reads for the queries (fresher than any model: no absorb).
  // -------------------------------------------------------------------------

  private inlineAtCaret(tag: string): HTMLElement | null {
    let el = this.ancestorFromCaret();
    const upper = tag.toUpperCase();
    while (el && el !== this.element) {
      if (el.tagName === upper) {
        return el;
      }
      if (el.tagName === 'LI' || el.tagName === 'TD' || el.tagName === 'TH') {
        return null;
      }
      el = el.parentElement;
    }
    return null;
  }

  /**
   * The element the caret sits in — the live selection's start container
   * wrapped to its HTMLElement, or null when no selection exists. The
   * caret queries each open with this scaffold; one spelling keeps the
   * walk's start honest.
   */
  private ancestorFromCaret(): HTMLElement | null {
    const selection = this.selection();
    if (!selection || selection.rangeCount === 0) {
      return null;
    }
    const node = selection.getRangeAt(0).startContainer;
    return node instanceof HTMLElement ? node : node.parentElement;
  }

  private blockAtCaret(): HTMLElement | null {
    let el = this.ancestorFromCaret();
    while (el && el !== this.element) {
      if (BLOCK_TAGS.test(el.tagName)) {
        return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  private listAtCaret(): HTMLElement | null {
    let el = this.ancestorFromCaret();
    while (el && el !== this.element) {
      if (el.tagName === 'UL' || el.tagName === 'OL') {
        return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  /** The innermost styled span at the caret carrying a given property. */
  private styledSpanAtCaret(prop: string): string | null {
    let el = this.ancestorFromCaret();
    // Anchored: `color:` must open the style or follow a declaration —
    // an unanchored match also hit the tail of `background-color:` and
    // reported the highlight's hex as the text ink.
    const decl = new RegExp(`(?:^|;\\s*)${prop}:\\s*([^;]+)`);
    while (el && el !== this.element) {
      if (el.tagName === 'SPAN') {
        const value = el.getAttribute('style')?.match(decl)?.[1];
        if (value) {
          return value.trim();
        }
      }
      if (el.tagName === 'LI' || el.tagName === 'TD' || el.tagName === 'TH') {
        return null;
      }
      el = el.parentElement;
    }
    return null;
  }

  private shellAtCaret(): HTMLElement | null {
    let el = this.ancestorFromCaret();
    while (el && el !== this.element) {
      if (el.classList.contains('padify-math')) {
        return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  /**
   * The inline-style command shared by size/family/ink/highlight: a ranged
   * selection sets the declaration over the covered runs; a collapsed
   * caret plants the styled caret run (pick, then type — Docs behavior).
   */
  private applyInlineStyle(
    prop: 'color' | 'background-color' | 'font-size' | 'font-family',
    value: string,
  ): boolean {
    const selection = captureOffsets(this.element);
    if (!selection) {
      return false;
    }
    const coverage = ordered(selection);
    if (coverage[1] > coverage[0]) {
      return this.command((model) => setInlineStyle(model, coverage, prop, value));
    }
    return this.command((model) => plantStyledCaret(model, coverage[0], { [prop]: value }));
  }

  onInput(listener: () => void): () => void {
    this.element.addEventListener('input', listener);
    return () => {
      this.element.removeEventListener('input', listener);
    };
  }
}
