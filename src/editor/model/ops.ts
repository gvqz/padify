/**
 * The typed operations — every mutation the port performs, one per
 * vocabulary verb, in model coordinates.
 *
 * An operation takes the canonical model and the user's selection (stream
 * offsets), mutates the tree, and answers where the caret should land:
 * a spot in model space (mapped onto the repainted surface by the port —
 * paint renders the model exactly, so the coordinates carry over), a
 * range to keep selected, or "preserve" (put it back where it was,
 * clamped). Operations never touch the live surface, never call an
 * engine command, and never announce — the port does the absorbing,
 * painting, history and announcing, once, for all of them.
 */

import {
  BLOCK_SIBLING_TAGS,
  CHECKED_ATTR,
  CHECKLIST_ATTR,
  INDENTABLE_TAGS,
  INDENT_STEP_PX,
  MAX_INDENT_PX,
  ZERO_WIDTH_SPACE,
  marginLeftPxOf,
  setStyleProp,
  streamLengthOfSubtree,
  textStreamOf,
  walkTextStream,
} from './document';
import { boundaryToStream, spotAtStream, spotElement, type DomSpot } from './selection';

/** Where the caret/selection should land after an operation. */
export type OpIntent =
  | { spot: DomSpot }
  | { range: [number, number] }
  | { spotRange: [DomSpot, DomSpot] }
  | { preserve: true };

/**
 * Inserts a node at a DomSpot — THE spot-insertion primitive. A text spot
 * splits its node when the offset sits mid-text and the new node lands at
 * the offset; an element spot lands at the child index. This shape was
 * five hand-copies (the plant, the link, the math shell, the plain-text
 * splice) whose drift shipped real caret bugs — insertPlainText's
 * boundary comments document two — so it is one spelling now.
 */
function insertNodeAtSpot(node: Node, spot: DomSpot): void {
  if (spot.kind === 'text') {
    const text = spot.node;
    if (spot.raw >= (text.nodeValue ?? '').length) {
      text.parentNode?.insertBefore(node, text.nextSibling);
    } else if (spot.raw === 0) {
      text.parentNode?.insertBefore(node, text);
    } else {
      const tail = text.splitText(spot.raw);
      tail.parentNode?.insertBefore(node, tail);
    }
    return;
  }
  if (spot.childIndex >= spot.node.childNodes.length) {
    spot.node.append(node);
  } else {
    spot.node.insertBefore(node, spot.node.childNodes[spot.childIndex]!);
  }
}

/** The standard operation result. */
export interface OpResult {
  changed: boolean;
  intent?: OpIntent;
}

const UNCHANGED: OpResult = { changed: false };

/** Format marks and their toggle families. */
const MARK_TAGS = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'DEL']);

// ---------------------------------------------------------------------------
// Shared addressing helpers.
// ---------------------------------------------------------------------------

/**
 * Splits the model's text at the coverage edges so every covered segment
 * is addressable as whole text nodes (the wrap/unwrap primitives below
 * never re-split). Returns nothing; the model is mutated in place.
 */
function splitAtEdges(model: HTMLElement, coverage: [number, number]): void {
  for (const edge of coverage) {
    if (edge <= 0) {
      continue;
    }
    const spot = spotAtStream(model, edge);
    if (!spot || spot.kind !== 'text') {
      continue;
    }
    const text = spot.node;
    if (spot.raw > 0 && spot.raw < (text.nodeValue ?? '').length) {
      text.splitText(spot.raw);
    }
  }
}

/**
 * The text nodes the coverage touches (whole nodes after splitAtEdges),
 * document order — the runs a mark or style operation addresses. The
 * walk is the shared one (walkTextStream); the windowing — stop past the
 * coverage's end, keep every node whose visible run overlaps it — is all
 * this adds. It used to re-spell the whole TreeWalker walk, a drift away
 * from the counting every offset in the engine agrees by.
 */
function coveredTextNodes(model: HTMLElement, coverage: [number, number]): Text[] {
  const out: Text[] = [];
  walkTextStream(model, (text, start, visible) => {
    if (start >= coverage[1]) {
      return false; // past the window — stop the walk
    }
    const end = start + visible.length;
    if (end > coverage[0] && (visible !== '' || start >= coverage[0])) {
      out.push(text);
    }
    return undefined;
  });
  return out;
}

/**
 * The nearest ancestor of a node (up to the block boundary) matching a
 * predicate — the walk the mark queries and unwraps use.
 */
function inlineAncestor(
  model: HTMLElement,
  node: Node | null,
  match: (el: HTMLElement) => boolean,
): HTMLElement | null {
  let el = node instanceof Element ? node : (node?.parentElement ?? null);
  while (
    el &&
    el !== model &&
    !BLOCK_SIBLING_TAGS.has(el.tagName) &&
    el.tagName !== 'LI' &&
    el.tagName !== 'TD' &&
    el.tagName !== 'TH'
  ) {
    if (match(el as HTMLElement)) {
      return el as HTMLElement;
    }
    el = el.parentElement;
  }
  return null;
}

/**
 * The block-level element an operation addresses for a coverage: the
 * nearest block-ish ancestor of the covered range's start — LI and table
 * cells count as blocks here (alignment and indent apply to items and
 * cells), lists and tables do not.
 */
export function blockAt(model: HTMLElement, coverage: [number, number]): HTMLElement | null {
  return blockAtSpot(spotAtStream(model, coverage[0]), model);
}

/** The block a SPOT sits in — the spot (unlike the stream offset) keeps
 *  the side of a block boundary, so a caret at a block START answers the
 *  block the caret is in, not the one that ends at the same offset. The
 *  walk is bounded by root: a spot at bare root text answers null (the
 *  caller materializes the run instead), never a block above the model. */
export function blockAtSpot(spot: DomSpot | null, root: HTMLElement): HTMLElement | null {
  if (!spot) {
    return null;
  }
  let el: HTMLElement | null = spotElement(spot);
  while (el && el !== root) {
    if (
      INDENTABLE_TAGS.has(el.tagName) ||
      el.tagName === 'LI' ||
      el.tagName === 'TD' ||
      el.tagName === 'TH'
    ) {
      return el;
    }
    el = el.parentElement;
  }
  return null;
}

/**
 * The blocks a multi-block coverage touches: the start block, the end
 * block, and every block sibling between them when they share a parent.
 */
/** The block a RANGED coverage starts in. A caret sitting exactly on a
 *  block boundary joins the PREVIOUS block's run (the typing convention,
 *  correct for carets); a SELECTION starting there must cover the
 *  FOLLOWING block — triple-click line 2, Home+Shift+End, a drag from a
 *  line start all used to pull the block above into the operation. The
 *  one-character probe resolves the boundary forward; a probe that stays
 *  inside the same block changes nothing. */
function blockAtCoverageStart(model: HTMLElement, coverage: [number, number]): HTMLElement | null {
  const direct = blockAt(model, [coverage[0], coverage[0]]);
  if (coverage[1] <= coverage[0]) {
    return direct; // collapsed — the caret convention stands
  }
  const probe = Math.min(coverage[0] + 1, coverage[1]);
  const forward = blockAt(model, [probe, probe]);
  if (!direct) {
    // Bare root text at the boundary: the selection starts in whatever
    // block follows it, not in a materialized run of the text before it.
    return forward;
  }
  if (
    forward &&
    forward !== direct &&
    direct.compareDocumentPosition(forward) & Node.DOCUMENT_POSITION_FOLLOWING
  ) {
    return forward;
  }
  return direct;
}

export function coveredBlocks(model: HTMLElement, coverage: [number, number]): HTMLElement[] {
  let start = blockAtCoverageStart(model, coverage);
  // Bare root text at the coverage start: materialize its root-level run
  // into a real block first, so a coverage reaching from typed root text
  // into following blocks addresses ALL of them (line semantics — the
  // whole covered range becomes list items, not just its first line).
  if (!start) {
    // Only when the forward probe also found no block: a root-level run
    // genuinely starts the range. (blockAtCoverageStart already returned
    // any following block at the boundary — materializing here too would
    // claim the text BEFORE a selection that starts at a block's start.)
    const materialized = materializeRootRun(model, coverage);
    if (materialized) {
      start = materialized;
    }
  }
  const endSpot = spotAtStream(model, coverage[1]);
  const end = endSpot ? blockAt(model, [coverage[1], coverage[1]]) : null;
  if (!start) {
    return [];
  }
  if (!end || start === end) {
    return [start];
  }
  const parent = start.parentElement;
  if (parent && parent === end.parentElement) {
    const kids = Array.from(parent.children);
    const from = kids.indexOf(start);
    const to = kids.indexOf(end);
    if (from >= 0 && to >= from) {
      return kids
        .slice(from, to + 1)
        .filter(
          (el): el is HTMLElement =>
            el instanceof HTMLElement && (INDENTABLE_TAGS.has(el.tagName) || el.tagName === 'LI'),
        );
    }
  }
  return [start, end];
}

/**
 * Materializes bare root-level text into a real block: the root's inline
 * run around the coverage is wrapped into a DIV (the surface's own
 * paragraph spelling), so block operations have an element to address.
 * Returns the new block, or null when there is nothing to materialize.
 */
function materializeRootRun(model: HTMLElement, coverage: [number, number]): HTMLElement | null {
  // The root's MAXIMAL consecutive inline run containing the coverage
  // start: from the first block boundary at/before it to the first at/after
  // it. Line semantics — the whole root-level line becomes a real block,
  // exactly what a formatBlock/align/indent over typed root text means.
  const kids = Array.from(model.childNodes);
  const isBlock = (node: Node): boolean =>
    node instanceof Element &&
    (INDENTABLE_TAGS.has(node.tagName) ||
      node.tagName === 'UL' ||
      node.tagName === 'OL' ||
      node.tagName === 'TABLE' ||
      node.tagName === 'HR');

  // Find the child whose content holds the coverage start.
  let seen = 0;
  let holder = -1;
  for (let index = 0; index < kids.length; index += 1) {
    const length = streamLengthOfSubtree(kids[index]!);
    if (!isBlock(kids[index]!) && seen + length > coverage[0] && length > 0) {
      holder = index;
      break;
    }
    seen += length;
    if (!isBlock(kids[index]!) && seen >= coverage[0] && holder === -1 && coverage[0] === seen) {
      // The coverage starts exactly at a zero-length inline child.
      holder = index;
      break;
    }
  }
  if (holder === -1) {
    return null;
  }
  // Extend to the maximal consecutive inline run around the holder.
  let from = holder;
  while (from > 0 && !isBlock(kids[from - 1]!)) {
    from -= 1;
  }
  let to = holder;
  while (to + 1 < kids.length && !isBlock(kids[to + 1]!)) {
    to += 1;
  }
  const wrapper = document.createElement('div');
  const anchor = kids[to]!.nextSibling;
  for (let index = from; index <= to; index += 1) {
    wrapper.append(kids[index]!);
  }
  model.insertBefore(wrapper, anchor);
  return wrapper;
}

/** Replaces an element with its children. */
export function unwrap(el: HTMLElement): void {
  const parent = el.parentNode;
  if (!parent) {
    return;
  }
  while (el.firstChild) {
    parent.insertBefore(el.firstChild, el);
  }
  el.remove();
  parent.normalize();
}
/** Wraps one text node into a fresh element. */
function wrapTextNode(text: Text, tag: string): HTMLElement {
  const wrapper = document.createElement(tag);
  text.replaceWith(wrapper);
  wrapper.append(text);
  return wrapper;
}

// ---------------------------------------------------------------------------
// Inline marks.
// ---------------------------------------------------------------------------

function subtreeHasCoveredText(node: Node, covered: Set<Text>): boolean {
  if (node.nodeType === Node.TEXT_NODE) {
    return covered.has(node as Text);
  }
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (subtreeHasCoveredText(child, covered)) {
      return true;
    }
  }
  return false;
}

function subtreeHasUncoveredText(node: Node, covered: Set<Text>): boolean {
  if (node.nodeType === Node.TEXT_NODE) {
    return !covered.has(node as Text) && streamLengthOfSubtree(node) > 0;
  }
  if (
    node instanceof HTMLElement &&
    (node.classList.contains('padify-math') ||
      node.classList.contains('padify-voice') ||
      node.tagName === 'AUDIO')
  ) {
    return false;
  }
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (subtreeHasUncoveredText(child, covered)) {
      return true;
    }
  }
  return false;
}

function splitMixedChildren(container: Element, covered: Set<Text>): void {
  for (const child of Array.from(container.childNodes)) {
    if (
      child instanceof HTMLElement &&
      subtreeHasCoveredText(child, covered) &&
      subtreeHasUncoveredText(child, covered)
    ) {
      splitMixedChildren(child, covered);
      const parent = child.parentNode;
      if (!parent) {
        continue;
      }
      let bucket: HTMLElement | null = null;
      let bucketCovered = false;
      for (const grand of Array.from(child.childNodes)) {
        const cov = subtreeHasCoveredText(grand, covered);
        if (!bucket || bucketCovered !== cov) {
          bucket = child.cloneNode(false) as HTMLElement;
          parent.insertBefore(bucket, child);
          bucketCovered = cov;
        }
        bucket.append(grand);
      }
      child.remove();
    }
  }
}

/**
 * Unwraps `wrapper` ONLY around the text nodes in `covered`: any
 * uncovered prefix/suffix stays wrapped in clones of `wrapper` so
 * toggling off bold/formatting on part of a word/sentence preserves the
 * formatting on the rest.
 */
function unwrapWrapperAroundCovered(wrapper: HTMLElement, covered: Set<Text>): void {
  if (!subtreeHasUncoveredText(wrapper, covered)) {
    unwrap(wrapper);
    return;
  }
  const parent = wrapper.parentNode;
  if (!parent) {
    return;
  }
  splitMixedChildren(wrapper, covered);
  let uncoveredClone: HTMLElement | null = null;
  for (const child of Array.from(wrapper.childNodes)) {
    if (subtreeHasCoveredText(child, covered)) {
      uncoveredClone = null;
      parent.insertBefore(child, wrapper);
    } else {
      if (!uncoveredClone) {
        uncoveredClone = wrapper.cloneNode(false) as HTMLElement;
        parent.insertBefore(uncoveredClone, wrapper);
      }
      uncoveredClone.append(child);
    }
  }
  wrapper.remove();
  parent.normalize();
}

/**
 * Toggles a format mark over the coverage. All covered runs already
 * carrying the mark → unwrap them everywhere covered (the OFF direction);
 * otherwise wrap the uncovered runs (the press means "mark it all").
 * Cross-block coverages wrap per run — marks are inline and never span
 * blocks.
 */
export function toggleMark(
  model: HTMLElement,
  coverage: [number, number],
  tag: 'b' | 'i' | 'u' | 'strike' | 'sub' | 'sup',
  familyTags: readonly string[] = [tag],
): OpResult {
  if (coverage[1] <= coverage[0]) {
    return UNCHANGED;
  }
  splitAtEdges(model, coverage);
  const texts = coveredTextNodes(model, coverage).filter((t) => streamLengthOfSubtree(t) > 0);
  if (texts.length === 0) {
    return UNCHANGED;
  }
  // The FAMILY, not the one tag (COR-4): the corpus admits two spellings
  // of every inline format (b/strong, i/em, s/strike/del) and the
  // toolbar's pressed state reads families (queryFormat) — a toggle that
  // compared exact tag names read <strong> as unbolded text, took the
  // ON path, and nested <strong><b>text</b></strong> while the toolbar
  // showed Bold active. Markdown-imported bold was the everyday shape
  // that hit this: select it, press Bold to unbold — nothing unbolded,
  // a nested tag appeared. sub/sup have no alternate spellings, so the
  // default family is the tag itself.
  const familySet = new Set(familyTags.map((t) => t.toUpperCase()));
  const carries = (el: HTMLElement): boolean => familySet.has(el.tagName);

  if (texts.every((text) => inlineAncestor(model, text, carries) !== null)) {
    // Toggle OFF: unwrap every wrapper around the covered runs.
    const coveredSet = new Set(texts);
    const wrappers = new Set<HTMLElement>();
    for (const text of texts) {
      let el: HTMLElement | null = text.parentElement;
      while (
        el &&
        el !== model &&
        !BLOCK_SIBLING_TAGS.has(el.tagName) &&
        el.tagName !== 'LI' &&
        el.tagName !== 'TD' &&
        el.tagName !== 'TH'
      ) {
        if (carries(el)) {
          wrappers.add(el);
        }
        el = el.parentElement;
      }
    }
    const list = [...wrappers];
    const hasNestedSameTag =
      (tag === 'sup' || tag === 'sub') &&
      list.some((outer) => list.some((inner) => inner !== outer && outer.contains(inner)));
    if (hasNestedSameTag) {
      // Nested script chain repair: unwrap outermost-first across the chain.
      list.sort((a, b) => (a.contains(b) ? -1 : b.contains(a) ? 1 : 0)).forEach((el) => unwrap(el));
    } else {
      // Preserve uncovered prefixes/suffixes inside the same wrapper.
      list
        .sort((a, b) => (a.contains(b) ? 1 : b.contains(a) ? -1 : 0))
        .forEach((el) => unwrapWrapperAroundCovered(el, coveredSet));
    }
    return { changed: true, intent: { range: coverage } };
  }

  // Toggle ON: wrap the uncovered runs.
  let wrapped = false;
  for (const text of texts) {
    if (inlineAncestor(model, text, carries) !== null) {
      continue;
    }
    wrapTextNode(text, tag);
    wrapped = true;
  }
  return wrapped ? { changed: true, intent: { range: coverage } } : UNCHANGED;
}

/**
 * Applies explicit pending marks ('on' or 'off') over `[coverage[0], coverage[1]]`
 * and lands the caret at the end of the formatted/unformatted run so continuation
 * typing stays inside newly turned-on marks and outside newly turned-off marks.
 */
export function applyPendingMarksOp(
  model: HTMLElement,
  coverage: [number, number],
  marks: ReadonlyArray<{
    tag: 'b' | 'i' | 'u' | 'strike' | 'sub' | 'sup';
    familyTags: readonly string[];
    mode: 'on' | 'off';
  }>,
): OpResult {
  if (coverage[1] <= coverage[0] || marks.length === 0) {
    return UNCHANGED;
  }
  splitAtEdges(model, coverage);
  const getCovered = () =>
    coveredTextNodes(model, coverage).filter((t) => streamLengthOfSubtree(t) > 0);
  if (getCovered().length === 0) {
    return UNCHANGED;
  }

  let changed = false;
  for (const entry of marks) {
    const texts = getCovered();
    if (entry.mode === 'on') {
      const upper = entry.tag.toUpperCase();
      for (const text of texts) {
        if (inlineAncestor(model, text, (el) => el.tagName === upper) !== null) {
          continue;
        }
        wrapTextNode(text, entry.tag);
        changed = true;
      }
    } else {
      const familySet = new Set(entry.familyTags.map((t) => t.toUpperCase()));
      const coveredSet = new Set(texts);
      const victims = new Set<HTMLElement>();
      for (const text of texts) {
        let el: HTMLElement | null = text.parentElement;
        while (
          el &&
          el !== model &&
          !BLOCK_SIBLING_TAGS.has(el.tagName) &&
          el.tagName !== 'LI' &&
          el.tagName !== 'TD' &&
          el.tagName !== 'TH'
        ) {
          if (familySet.has(el.tagName)) {
            victims.add(el);
          }
          el = el.parentElement;
        }
      }
      if (victims.size > 0) {
        [...victims]
          .sort((a, b) => (a.contains(b) ? 1 : b.contains(a) ? -1 : 0))
          .forEach((el) => unwrapWrapperAroundCovered(el, coveredSet));
        changed = true;
      }
    }
  }

  if (!changed) {
    return UNCHANGED;
  }
  const finalTexts = getCovered();
  const last = finalTexts[finalTexts.length - 1];
  if (last) {
    return {
      changed: true,
      intent: { spot: { kind: 'text', node: last, raw: (last.nodeValue ?? '').length } },
    };
  }
  return { changed: true, intent: { range: [coverage[1], coverage[1]] } };
}

/**
 * Clears inline formatting over the coverage: marks unwrapped, styled
 * spans unwrapped (an emptied span disappears entirely), links and block
 * styles kept — Docs' "clear formatting" shape.
 */
export function removeInlineFormatting(model: HTMLElement, coverage: [number, number]): OpResult {
  if (coverage[1] <= coverage[0]) {
    return UNCHANGED;
  }
  splitAtEdges(model, coverage);
  const texts = coveredTextNodes(model, coverage).filter((t) => streamLengthOfSubtree(t) > 0);
  if (texts.length === 0) {
    return UNCHANGED;
  }
  const coveredSet = new Set(texts);
  const victims = new Set<HTMLElement>();
  for (const text of texts) {
    let el: HTMLElement | null = text.parentElement;
    while (el && el !== model) {
      if (
        BLOCK_SIBLING_TAGS.has(el.tagName) ||
        el.tagName === 'LI' ||
        el.tagName === 'TD' ||
        el.tagName === 'TH'
      ) {
        break;
      }
      if (MARK_TAGS.has(el.tagName) || el.tagName === 'SUB' || el.tagName === 'SUP') {
        victims.add(el);
      }
      if (el.tagName === 'SPAN' && el.getAttribute('style')) {
        victims.add(el);
      }
      el = el.parentElement;
    }
  }
  if (victims.size === 0) {
    return UNCHANGED;
  }
  [...victims]
    .sort((a, b) => (a.contains(b) ? 1 : b.contains(a) ? -1 : 0))
    .forEach((el) => unwrapWrapperAroundCovered(el, coveredSet));
  return { changed: true, intent: { range: coverage } };
}

// ---------------------------------------------------------------------------
// Inline styles (the Docs vocabulary: size, family, ink, highlight).
// ---------------------------------------------------------------------------

/**
 * Sets one inline style declaration over the coverage. A covered run whose
 * parent already carries styles merges into that span (one span, both
 * declarations); otherwise the run wraps into a fresh span.
 */
export function setInlineStyle(
  model: HTMLElement,
  coverage: [number, number],
  prop: 'color' | 'background-color' | 'font-size' | 'font-family',
  value: string,
): OpResult {
  if (coverage[1] <= coverage[0]) {
    return UNCHANGED;
  }
  splitAtEdges(model, coverage);
  const texts = coveredTextNodes(model, coverage).filter((t) => streamLengthOfSubtree(t) > 0);
  if (texts.length === 0) {
    return UNCHANGED;
  }
  let changed = false;
  for (const text of texts) {
    const parent = text.parentElement;
    if (parent && parent.tagName === 'SPAN' && parent.getAttribute('style')) {
      setStyleProp(parent, prop, value, 'inline');
      changed = true;
      continue;
    }
    const span = wrapTextNode(text, 'span');
    setStyleProp(span, prop, value, 'inline');
    changed = true;
  }
  return changed ? { changed: true, intent: { range: coverage } } : UNCHANGED;
}

/**
 * Strips one inline style declaration over the coverage: every span that
 * intersects the coverage loses the declaration (Chrome's hilite-None
 * semantics — "clear it entirely"), and a span emptied of all declarations
 * unwraps away.
 */
export function clearInlineStyle(
  model: HTMLElement,
  coverage: [number, number],
  prop: 'color' | 'background-color' | 'font-size' | 'font-family',
): OpResult {
  if (coverage[1] <= coverage[0]) {
    return UNCHANGED;
  }
  splitAtEdges(model, coverage);
  const texts = coveredTextNodes(model, coverage);
  const spans = new Set<HTMLElement>();
  for (const text of texts) {
    let el: HTMLElement | null = text.parentElement;
    while (el && el !== model) {
      if (
        BLOCK_SIBLING_TAGS.has(el.tagName) ||
        el.tagName === 'LI' ||
        el.tagName === 'TD' ||
        el.tagName === 'TH'
      ) {
        break;
      }
      if (el.tagName === 'SPAN' && el.getAttribute('style')) {
        spans.add(el);
      }
      el = el.parentElement;
    }
  }
  if (spans.size === 0) {
    return UNCHANGED;
  }
  for (const span of spans) {
    setStyleProp(span, prop, null, 'inline');
    if (!span.getAttribute('style')) {
      unwrap(span);
    }
  }
  return { changed: true, intent: { range: coverage } };
}

/**
 * The styled-caret run: plants `<span style="…">\u200B</span>` at a
 * collapsed caret so the next keystrokes join a run that already carries
 * the picked styles — the Docs "pick, then type" behavior.
 */
export function plantStyledCaret(
  model: HTMLElement,
  at: number,
  styles: Record<string, string>,
): OpResult {
  const spot = spotAtStream(model, at);
  if (!spot) {
    return UNCHANGED;
  }
  const styleAttr = Object.entries(styles)
    .filter(([, value]) => value !== '')
    .map(([prop, value]) => `${prop}: ${value}`)
    .join('; ');
  if (styleAttr === '') {
    return UNCHANGED;
  }
  const span = document.createElement('span');
  span.setAttribute('style', styleAttr);
  span.append(document.createTextNode('\u200B'));
  insertNodeAtSpot(span, spot);
  return {
    changed: true,
    intent: { spot: { kind: 'text', node: span.firstChild as Text, raw: 1 } },
  };
}

/**
 * "None" highlight at a collapsed caret: the styled caret run the caret
 * sits in loses its background. Addressed by run index — a marker run
 * holds no stream position to point at (the same structural rule as
 * empty items and empty cells). No run under the caret: a no-op success
 * (plain ink is already the state).
 */
export function clearStyledCaretRun(model: HTMLElement, runIndex: number): OpResult {
  const runs = Array.from(model.querySelectorAll('span')).filter(
    (span) => span.textContent === '\u200B' && span.getAttribute('style'),
  );
  const run = runs[runIndex];
  if (!(run instanceof HTMLElement)) {
    return { changed: false };
  }
  setStyleProp(run, 'background-color', null, 'inline');
  if (!run.getAttribute('style')) {
    // The run emptied of every declaration: it existed only to carry the
    // pending style, so the run AND its zero-width marker go together —
    // a stray \u200B text node is plumbing left behind in the note.
    run.remove();
    return { changed: true, intent: { preserve: true } };
  }
  // Style remains (other declarations): the run survives as a styled
  // caret run; the caret stays inside it, past the marker.
  const marker = run.firstChild instanceof Text ? run.firstChild : null;
  return marker
    ? { changed: true, intent: { spot: { kind: 'text', node: marker, raw: 1 } } }
    : { changed: true, intent: { preserve: true } };
}

// ---------------------------------------------------------------------------
// Block format — the paragraph/headings/quote/code vocabulary.
// ---------------------------------------------------------------------------

const BLOCK_FORMAT_TAGS = new Set(['DIV', 'P', 'H1', 'H2', 'H3', 'BLOCKQUOTE', 'PRE']);

/**
 * Rewrites the covered blocks' tag: div↔p↔h1..3↔blockquote↔pre. Bare root
 * text materializes into the target tag first; list items and table cells
 * are left alone (formatting never destroys a list or a table). Block
 * styles survive the rewrite.
 */
export function applyBlockTag(
  model: HTMLElement,
  coverage: [number, number],
  tag: 'p' | 'h1' | 'h2' | 'h3' | 'blockquote' | 'pre',
): OpResult {
  let blocks = coveredBlocks(model, coverage).filter((block) =>
    BLOCK_FORMAT_TAGS.has(block.tagName),
  );
  if (blocks.length === 0) {
    const materialized = materializeRootRun(model, coverage);
    if (materialized) {
      blocks = [materialized];
    }
  }
  if (blocks.length === 0) {
    // An EMPTY note still takes the style (Docs): with nothing to wrap,
    // the block materializes empty at the caret and what the user types
    // next lands inside it. Without this the style buttons on a fresh
    // note were silent no-ops. The br is the canonical empty-block
    // skeleton — Chromium only inserts typed text INTO an empty block
    // that carries one (without it the text lands at the root instead).
    if (model.childNodes.length === 0 && coverage[0] === 0) {
      const fresh = document.createElement(tag);
      fresh.append(document.createElement('br'));
      model.append(fresh);
      return { changed: true, intent: { spot: { kind: 'element', node: fresh, childIndex: 0 } } };
    }
    return UNCHANGED;
  }
  for (const block of blocks) {
    const replacement = document.createElement(tag);
    for (const attr of Array.from(block.attributes)) {
      replacement.setAttribute(attr.name, attr.value);
    }
    while (block.firstChild) {
      replacement.append(block.firstChild);
    }
    block.replaceWith(replacement);
  }
  return { changed: true, intent: { preserve: true } };
}

/**
 * A node that carries no visible code/quote line: a line break, or a run
 * (text or element) whose text is nothing but zero-width marker
 * characters. Whitespace IS code — a spaces-only line is content, so it
 * does not count as blank here.
 */
function isBlankLineNode(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.nodeValue ?? '').replace(/\u200B/g, '') === '';
  }
  if (node.nodeType === Node.ELEMENT_NODE) {
    const el = node as HTMLElement;
    if (el.tagName === 'BR') {
      return true;
    }
    if (
      el.classList.contains('padify-math') ||
      el.classList.contains('padify-voice') ||
      el.tagName === 'AUDIO' ||
      el.tagName === 'IMG' ||
      el.tagName === 'HR' ||
      el.tagName === 'TABLE' ||
      el.querySelector('img, .padify-math, .padify-voice, audio, hr, table')
    ) {
      return false;
    }
    return (el.textContent ?? '').replace(/\u200B/g, '') === '';
  }
  return false;
}

/** A block whose every child is blank — no line of real text, no atoms. */
export function blockIsTextuallyBlank(block: HTMLElement): boolean {
  for (const child of Array.from(block.childNodes)) {
    if (!isBlankLineNode(child)) {
      return false;
    }
  }
  return true;
}

/**
 * Enter in a code block's CONTENT (the escape's declined twin): one
 * line break inside the PRE — the same `<br>` Chromium's native Enter
 * plants, produced by the app on engines whose native Enter instead
 * SPLITS the block (WebKit: every in-code Enter shatters the pre into
 * two, 2026-12-24 engine probe). The op is engine-neutral by design —
 * if Chromium ever fires the vocabulary too, the DOM it gets back is
 * byte-identical to what its own native edit would have produced.
 */
export function insertPreLineBreak(model: HTMLElement, prefer: DomSpot | null): OpResult {
  void model;
  let el = prefer ? spotElement(prefer) : null;
  while (el && el.tagName !== 'PRE') {
    el = el.parentElement;
  }
  if (!el) {
    return UNCHANGED;
  }
  const pre = el;
  const br = document.createElement('br');

  // A text caret splits the run at itself; every other spot (an element
  // boundary on the pre, or a landing on one of the pre's children)
  // inserts at that boundary.
  if (prefer && prefer.kind === 'text' && prefer.node.parentElement === pre) {
    if (prefer.raw >= prefer.node.length) {
      // At the text's end: the break follows it (no empty split tail —
      // the serialized bytes stay byte-identical to Chromium's native).
      prefer.node.after(br);
    } else {
      const tail = prefer.node.splitText(prefer.raw);
      pre.insertBefore(br, tail);
    }
    return {
      changed: true,
      intent: {
        spot: { kind: 'element', node: pre, childIndex: childIndexOf(pre, br) + 1 },
      },
    };
  }
  const at =
    prefer && prefer.kind === 'element' && prefer.node === pre
      ? prefer.childIndex
      : prefer && prefer.kind === 'element' && prefer.node.parentElement === pre
        ? childIndexOf(pre, prefer.node) + 1
        : pre.childNodes.length;
  pre.insertBefore(br, pre.childNodes[at] ?? null);
  return {
    changed: true,
    intent: { spot: { kind: 'element', node: pre, childIndex: at + 1 } },
  };
}

/** The child index of `node` within `parent`, or -1. */
function childIndexOf(parent: Element, node: Node): number {
  return Array.prototype.indexOf.call(parent.childNodes, node);
}

/**
 * Enter on a code block's trailing blank line leaves the block: the
 * trailing blank region goes away and a plain paragraph takes the caret,
 * planted after the code. An entirely blank code block converts to a
 * plain paragraph outright. `prefer` is the model twin of the caret spot;
 * it must sit IN the trailing blank region (on or after its first node)
 * — a caret at the end of the code's text keeps its native new line.
 */
export function exitPreBlock(model: HTMLElement, prefer: DomSpot | null): OpResult {
  void model;
  let el = prefer ? spotElement(prefer) : null;
  while (el && el.tagName !== 'PRE') {
    el = el.parentElement;
  }
  if (!el) {
    return UNCHANGED;
  }
  const pre = el;

  const children = Array.from(pre.childNodes);
  // The trailing blank region: the run of blank nodes at the block's end.
  let regionStart = children.length;
  for (let i = children.length - 1; i >= 0; i--) {
    if (isBlankLineNode(children[i]!)) {
      regionStart = i;
    } else {
      break;
    }
  }
  const entirelyBlank = regionStart === 0;

  // A caret at the code's end but BEFORE the blank region keeps the
  // native line break — only a caret ON the blank line exits.
  if (!entirelyBlank) {
    if (regionStart === children.length) {
      return UNCHANGED; // no trailing blank line at all
    }
    if (regionIndexOfSpot(prefer!, pre, children) < regionStart) {
      return UNCHANGED; // the caret is before the region
    }
  }

  if (entirelyBlank) {
    // An entirely blank code block becomes a plain paragraph in place.
    const p = document.createElement('p');
    p.append(document.createElement('br'));
    pre.replaceWith(p);
    return { changed: true, intent: { spot: { kind: 'element', node: p, childIndex: 0 } } };
  }

  // Strip the trailing blank region (the Enter the user just used to reach
  // an empty line), then land the caret in a fresh paragraph after the code.
  for (let i = children.length - 1; i >= regionStart; i--) {
    children[i]!.remove();
  }
  const p = document.createElement('p');
  const br = document.createElement('br');
  p.append(br);
  pre.after(p);
  return { changed: true, intent: { spot: { kind: 'element', node: p, childIndex: 0 } } };
}

/**
 * The index of the pre's direct child that carries the spot — how far
 * into the block the caret sits. An element caret on the pre itself
 * counts by its own child index; any deeper spot climbs to its direct
 * child ancestor.
 */
function regionIndexOfSpot(prefer: DomSpot, pre: HTMLElement, children: Node[]): number {
  if (prefer.kind === 'element' && prefer.node === pre) {
    return prefer.childIndex;
  }
  let n: Node | null = prefer.node;
  while (n && n.parentNode && n.parentNode !== pre) {
    n = n.parentNode;
  }
  return n ? children.indexOf(n) : -1;
}

/**
 * Enter on a trailing blank soft-line inside a BLOCKQUOTE (Firefox's
 * shape: `<blockquote>quoted words<br><br></blockquote>`, issue #195):
 * Chromium and WebKit split into two blockquotes, where the second is
 * blank and converts cleanly to `<p><br></p>`. Firefox keeps every line
 * inside ONE blockquote with `<br>` breaks, so `blockIsTextuallyBlank`
 * is always false and the user is trapped inside the quote forever.
 *
 * When a non-empty blockquote ends with a trailing blank line (at least
 * two trailing blank nodes when starting with a `<br>`, or any trailing
 * blank block node) and the caret sits on that blank line, strip the
 * trailing blank region and land the caret in a fresh `<p><br></p>`
 * after the blockquote.
 */
export function exitBlockquoteBlock(model: HTMLElement, prefer: DomSpot | null): OpResult {
  void model;
  let el = prefer ? spotElement(prefer) : null;
  while (el && el.tagName !== 'BLOCKQUOTE') {
    el = el.parentElement;
  }
  if (!el || !prefer) {
    return UNCHANGED;
  }
  const bq = el;
  const children = Array.from(bq.childNodes);
  let regionStart = children.length;
  for (let i = children.length - 1; i >= 0; i--) {
    if (isBlankLineNode(children[i]!)) {
      regionStart = i;
    } else {
      break;
    }
  }
  if (regionStart === 0 || regionStart === children.length) {
    return UNCHANGED;
  }
  const firstBlank = children[regionStart]!;
  // A single trailing <br> right after inline text terminates the text
  // line itself rather than creating an empty second line.
  const blankLineStart = firstBlank.nodeName === 'BR' ? regionStart + 1 : regionStart;
  if (blankLineStart >= children.length) {
    return UNCHANGED;
  }
  const caretIndex = regionIndexOfSpot(prefer, bq, children);
  if (caretIndex < blankLineStart) {
    return UNCHANGED;
  }
  for (let i = children.length - 1; i >= regionStart; i--) {
    children[i]!.remove();
  }
  const p = document.createElement('p');
  p.append(document.createElement('br'));
  bq.after(p);
  return { changed: true, intent: { spot: { kind: 'element', node: p, childIndex: 0 } } };
}

/**
 * Sets one block-level declaration (alignment) over the covered blocks.
 * Bare root text materializes into a DIV; list items and cells carry the
 * declaration themselves (the subset admits block props on LI/TD).
 */
export function setBlockStyleProp(
  model: HTMLElement,
  coverage: [number, number],
  prop: 'text-align' | 'margin-left',
  value: string | null,
): OpResult {
  const blocks = coveredBlocks(model, coverage).filter(
    (block) =>
      BLOCK_FORMAT_TAGS.has(block.tagName) ||
      block.tagName === 'LI' ||
      block.tagName === 'TD' ||
      block.tagName === 'TH',
  );
  blocks.push(...rootRunsToMaterialize(model, coverage));
  if (blocks.length === 0) {
    return UNCHANGED;
  }
  let changed = false;
  for (const block of blocks) {
    setStyleProp(block, prop, value, 'block');
    changed = true;
  }
  return changed ? { changed: true, intent: { preserve: true } } : UNCHANGED;
}

/**
 * Steps the margin-left indent of the covered blocks by ±INDENT_STEP_PX,
 * clamped to [0, MAX_INDENT_PX]. Reads and writes the style attribute (the
 * model's truth), not the computed style.
 */
export function shiftBlockIndent(
  model: HTMLElement,
  coverage: [number, number],
  delta: 1 | -1,
  preferSpot: DomSpot | null = null,
): OpResult {
  let blocks: HTMLElement[] = [];
  // A collapsed caret at a block start resolves from the live spot (the
  // stream offset alone answers the previous block — both share it), so
  // Tab/Shift+Tab at a line's beginning acts on THAT line.
  if (preferSpot && coverage[0] === coverage[1]) {
    const block = blockAtSpot(preferSpot, model);
    if (block && INDENTABLE_TAGS.has(block.tagName)) {
      blocks = [block];
    }
  }
  if (blocks.length === 0) {
    blocks = coveredBlocks(model, coverage).filter((block) => INDENTABLE_TAGS.has(block.tagName));
    blocks.push(...rootRunsToMaterialize(model, coverage));
  }
  if (blocks.length === 0) {
    return UNCHANGED;
  }
  let changed = false;
  for (const block of blocks) {
    const current = marginLeftPxOf(block);
    const next = Math.min(Math.max(current + delta * INDENT_STEP_PX, 0), MAX_INDENT_PX);
    if (next === current) {
      continue;
    }
    setStyleProp(block, 'margin-left', next > 0 ? `${next}px` : null, 'block');
    changed = true;
  }
  return changed ? { changed: true, intent: { preserve: true } } : UNCHANGED;
}

// ---------------------------------------------------------------------------
// The plain note's text indent — a literal tab character per line.
// ---------------------------------------------------------------------------

/**
 * The first stream text node of a subtree in document order (zero-width
 * styled-caret markers included — callers decide what precedes the tab),
 * math shells skipped: they are inline atoms, never text positions.
 */
export function firstStreamTextNode(root: HTMLElement): Text | null {
  let found: Text | null = null;
  walkTextStream(root, (node) => {
    found ??= node;
  });
  return found;
}

/**
 * Plants one '\t' at a block's stream start. An empty block (a lone <br>
 * placeholder) takes the tab in the break's place — a block holding text
 * must not also hold the break, or the line doubles. True when the tab
 * went in.
 */
export function insertLeadingTab(block: HTMLElement): boolean {
  if (streamLengthOfSubtree(block) === 0) {
    block.querySelector('br')?.remove();
    block.insertBefore(document.createTextNode('\t'), block.firstChild);
    return true;
  }
  const first = firstStreamTextNode(block);
  if (!first) {
    return false;
  }
  first.parentElement?.insertBefore(document.createTextNode('\t'), first);
  return true;
}

/**
 * Removes one leading '\t' from a block — the first VISIBLE stream
 * character must be the tab (zero-width markers may precede it; they are
 * plumbing, not the indent). True when a tab came out. A strip that
 * empties the line restores the placeholder <br>, or the block paints
 * zero-height and the line vanishes.
 */
export function stripLeadingTab(block: HTMLElement): boolean {
  const first = firstStreamTextNode(block);
  if (!first) {
    return false;
  }
  const value = first.nodeValue ?? '';
  let raw = 0;
  while (raw < value.length && value[raw] === ZERO_WIDTH_SPACE) {
    raw += 1;
  }
  if (raw >= value.length || value[raw] !== '\t') {
    return false;
  }
  const kept = value.slice(0, raw) + value.slice(raw + 1);
  if (kept === '') {
    first.remove();
  } else {
    first.nodeValue = kept;
  }
  if (streamLengthOfSubtree(block) === 0 && !block.querySelector('br')) {
    block.appendChild(document.createElement('br'));
  }
  return true;
}

/**
 * The plain note's Tab gesture over a RANGED selection: the indent is
 * TEXT — a literal tab character at each covered block's stream start —
 * never a margin style. The reason is the selection highlight: it paints
 * text runs only, so a margin indent never lights up and a selected
 * range read as "not all tabs are selected". A tab character selects,
 * copies and pastes as the text it is. The selection re-pins over the
 * same blocks' full content (whole lines stay selected, Docs-style);
 * lists and cells are skipped — they nest and walk natively.
 */
export function shiftLineTabs(
  model: HTMLElement,
  coverage: [number, number],
  delta: 1 | -1,
): OpResult {
  const blocks = coveredBlocks(model, coverage).filter((block) =>
    INDENTABLE_TAGS.has(block.tagName),
  );
  if (blocks.length === 0) {
    return UNCHANGED;
  }
  let changed = false;
  for (const block of blocks) {
    changed = (delta === 1 ? insertLeadingTab(block) : stripLeadingTab(block)) || changed;
  }
  if (!changed) {
    return UNCHANGED;
  }
  // Re-pin over the same blocks' content using spots so a line-2+ selection
  // stays inside blocks[0] instead of bleeding back onto the previous line's end.
  const first = blocks[0]!;
  const last = blocks[blocks.length - 1]!;
  const firstText = firstStreamTextNode(first);
  const startSpot: DomSpot = firstText
    ? { kind: 'text', node: firstText, raw: 0 }
    : { kind: 'element', node: first, childIndex: 0 };
  let lastText: Text | null = null;
  walkTextStream(last, (node) => {
    lastText = node;
  });
  const endSpot: DomSpot = lastText
    ? { kind: 'text', node: lastText, raw: ((lastText as Text).nodeValue ?? '').length }
    : { kind: 'element', node: last, childIndex: last.childNodes.length };
  return { changed: true, intent: { spotRange: [startSpot, endSpot] } };
}

/**
 * Shift+Tab's collapsed caret on a plain note: strips ONE leading tab
 * from the caret's own block — resolved from the live spot, because a
 * block-start caret shares its stream offset with the line above and the
 * numeric coverage answers the wrong line (the same ambiguity the margin
 * gesture resolves with preferSpot). The caret rides the text left when
 * it sat after the stripped tab; a caret at (or inside) the tab lands on
 * the block's start — as a SPOT intent, because the block-start offset
 * alone resolves to the previous line's end on the repainted surface.
 */
export function unindentTabLine(
  model: HTMLElement,
  coverage: [number, number],
  preferSpot: DomSpot | null,
): OpResult {
  const block = (preferSpot && blockAtSpot(preferSpot, model)) || blockAt(model, coverage);
  if (!block || !INDENTABLE_TAGS.has(block.tagName)) {
    return UNCHANGED;
  }
  const blockStart = boundaryToStream(model, block, 0);
  // The caret's pre-strip stream position inside the block — measured
  // BEFORE the tab comes out, while the spot's node/raw offsets still
  // address the tree they were captured on (a stale raw past the stripped
  // node's new length gets clamped by the resolver, which would subtract
  // the removed tab twice below).
  let withinBeforeStrip = -1;
  if (preferSpot) {
    withinBeforeStrip = boundaryToStream(
      block,
      preferSpot.node,
      preferSpot.kind === 'text' ? preferSpot.raw : preferSpot.childIndex,
    );
  }
  if (!stripLeadingTab(block)) {
    return UNCHANGED;
  }
  if (preferSpot) {
    const within = withinBeforeStrip;
    // Mid-line carets (past the tab) ride the text left one. Carets at
    // the block start or on the tab land on the block's NEW start — the
    // spot pins the B side of that boundary, which the numeric offset
    // cannot (it reads as the line above's end after the strip).
    if (within >= 2) {
      const caret = blockStart + within - 1;
      return { changed: true, intent: { range: [caret, caret] } };
    }
    const first = firstStreamTextNode(block);
    if (first) {
      return { changed: true, intent: { spot: { kind: 'text', node: first, raw: 0 } } };
    }
  }
  return { changed: true, intent: { range: [blockStart, blockStart] } };
}

interface BareStreamSlice {
  text: Text;
  fromRaw: number;
  toRaw: number;
}

interface BareVisualLine {
  startOffset: number;
  endOffset: number;
  insertPos:
    | { kind: 'text'; node: Text; raw: number }
    | { kind: 'element'; parent: Element; before: Node | null };
  slices: BareStreamSlice[];
  afterBrParent?: Element;
  afterBrSibling?: Node | null;
}

/**
 * Tabs or un-tabs visual lines inside a bare-root stream slice (`\n` and `<br>`
 * separators preserved, inline formatting preserved). Used for plain-note Line 1
 * and Shift+Enter lines before any element blocks grow.
 */
export function shiftBareStreamTabs(
  model: HTMLElement,
  coverage: [number, number],
  delta: 1 | -1,
  preferSpot: DomSpot | null = null,
): OpResult {
  const [covStart, covEnd] = coverage;
  // Partition root children into contiguous non-block slices.
  const runs: Array<{ nodes: Node[]; start: number; end: number }> = [];
  let cursor = 0;
  let activeNodes: Node[] = [];
  let activeStart = 0;
  const flushRun = () => {
    if (activeNodes.length > 0) {
      runs.push({ nodes: activeNodes, start: activeStart, end: cursor });
      activeNodes = [];
    }
  };
  for (const child of Array.from(model.childNodes)) {
    const len = streamLengthOfSubtree(child);
    if (child instanceof HTMLElement && BLOCK_SIBLING_TAGS.has(child.tagName)) {
      flushRun();
      cursor += len;
      activeStart = cursor;
    } else {
      if (activeNodes.length === 0) {
        activeStart = cursor;
      }
      activeNodes.push(child);
      cursor += len;
    }
  }
  flushRun();

  const preferRootChild = (): Node | null => {
    if (!preferSpot) return null;
    if (preferSpot.kind === 'element' && preferSpot.node === model) {
      return (
        model.childNodes[preferSpot.childIndex] ??
        model.childNodes[preferSpot.childIndex - 1] ??
        null
      );
    }
    let cur: Node | null = preferSpot.node;
    while (cur && cur.parentNode !== model) {
      cur = cur.parentNode;
    }
    return cur;
  };

  const targetRootChild = preferRootChild();
  const run =
    (targetRootChild && runs.find((r) => r.nodes.includes(targetRootChild))) ??
    runs.find((r) => r.start <= covStart && covEnd <= r.end);
  if (!run) {
    return UNCHANGED;
  }

  const lines: BareVisualLine[] = [];
  let offset = run.start;
  let currentLine: BareVisualLine = {
    startOffset: offset,
    endOffset: offset,
    insertPos: run.nodes[0]
      ? { kind: 'element', parent: model, before: run.nodes[0] }
      : { kind: 'element', parent: model, before: null },
    slices: [],
  };

  const collectNode = (node: Node): void => {
    if (node instanceof HTMLElement) {
      if (
        node.classList.contains('padify-math') ||
        node.classList.contains('padify-voice') ||
        node.tagName === 'AUDIO'
      ) {
        return;
      }
      if (node.tagName === 'BR') {
        if (currentLine.slices.length === 0 && currentLine.insertPos.kind === 'element') {
          currentLine.insertPos = {
            kind: 'element',
            parent: node.parentElement ?? model,
            before: node,
          };
        }
        currentLine.endOffset = offset;
        lines.push(currentLine);
        const parent = node.parentElement ?? model;
        const nextSib = node.nextSibling;
        currentLine = {
          startOffset: offset,
          endOffset: offset,
          insertPos: { kind: 'element', parent, before: nextSib },
          slices: [],
          afterBrParent: parent,
          afterBrSibling: nextSib,
        };
        return;
      }
      for (const child of Array.from(node.childNodes)) {
        collectNode(child);
      }
      return;
    }
    if (node.nodeType !== Node.TEXT_NODE) {
      return;
    }
    const text = node as Text;
    const val = text.nodeValue ?? '';
    let segStart = 0;
    while (true) {
      const nl = val.indexOf('\n', segStart);
      const segEnd = nl === -1 ? val.length : nl;
      if (currentLine.slices.length === 0 && currentLine.insertPos.kind === 'element') {
        currentLine.insertPos = { kind: 'text', node: text, raw: segStart };
      }
      currentLine.slices.push({ text, fromRaw: segStart, toRaw: segEnd });
      for (let i = segStart; i < segEnd; i += 1) {
        if (val[i] !== ZERO_WIDTH_SPACE) {
          offset += 1;
        }
      }
      if (nl !== -1) {
        currentLine.endOffset = offset;
        lines.push(currentLine);
        offset += 1; // '\n' counts 1 in stream offsets
        currentLine = {
          startOffset: offset,
          endOffset: offset,
          insertPos: { kind: 'text', node: text, raw: nl + 1 },
          slices: [],
        };
        segStart = nl + 1;
      } else {
        break;
      }
    }
  };

  for (const node of run.nodes) {
    collectNode(node);
  }
  currentLine.endOffset = offset;
  lines.push(currentLine);

  let coveredLines: BareVisualLine[] = [];
  if (covStart === covEnd) {
    let matched: BareVisualLine | undefined;
    if (preferSpot?.kind === 'text') {
      matched = lines.find((line) =>
        line.slices.some(
          (s) =>
            s.text === preferSpot.node && s.fromRaw <= preferSpot.raw && preferSpot.raw <= s.toRaw,
        ),
      );
    } else if (preferSpot?.kind === 'element') {
      const afterNode = preferSpot.node.childNodes[preferSpot.childIndex] ?? null;
      const prevNode = preferSpot.node.childNodes[preferSpot.childIndex - 1] ?? null;
      if (prevNode instanceof HTMLElement && prevNode.tagName === 'BR') {
        matched = lines.find(
          (line) => line.afterBrParent === preferSpot.node && line.afterBrSibling === afterNode,
        );
      }
    }
    if (!matched) {
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const l = lines[i]!;
        if (l.startOffset <= covStart && covStart <= l.endOffset) {
          matched = l;
          break;
        }
      }
    }
    if (matched) {
      coveredLines = [matched];
    }
  } else {
    coveredLines = lines.filter((line) => {
      if (line.endOffset > line.startOffset) {
        return covStart < line.endOffset && covEnd > line.startOffset;
      }
      return covStart < line.startOffset && line.startOffset < covEnd;
    });
  }

  if (coveredLines.length === 0) {
    return UNCHANGED;
  }

  let changedCount = 0;
  for (let i = coveredLines.length - 1; i >= 0; i -= 1) {
    const line = coveredLines[i]!;
    if (delta === 1) {
      if (line.insertPos.kind === 'text') {
        const val = line.insertPos.node.nodeValue ?? '';
        line.insertPos.node.nodeValue =
          val.slice(0, line.insertPos.raw) + '\t' + val.slice(line.insertPos.raw);
      } else {
        line.insertPos.parent.insertBefore(document.createTextNode('\t'), line.insertPos.before);
      }
      changedCount += 1;
    } else {
      let stripped = false;
      for (const slice of line.slices) {
        const val = slice.text.nodeValue ?? '';
        let r = slice.fromRaw;
        while (r < slice.toRaw && val[r] === ZERO_WIDTH_SPACE) {
          r += 1;
        }
        if (r < slice.toRaw) {
          if (val[r] === '\t') {
            slice.text.nodeValue = val.slice(0, r) + val.slice(r + 1);
            if (slice.text.nodeValue === '') {
              slice.text.remove();
            }
            stripped = true;
          }
          break;
        }
      }
      if (stripped) {
        changedCount += 1;
      }
    }
  }

  if (changedCount === 0) {
    return UNCHANGED;
  }

  if (covStart === covEnd && delta === -1) {
    const line = coveredLines[0]!;
    if (line.startOffset === line.endOffset - 1 && line.afterBrParent) {
      const idx = line.afterBrSibling
        ? Array.prototype.indexOf.call(line.afterBrParent.childNodes, line.afterBrSibling)
        : line.afterBrParent.childNodes.length;
      return {
        changed: true,
        intent: {
          spot: {
            kind: 'element',
            node: line.afterBrParent,
            childIndex: idx < 0 ? line.afterBrParent.childNodes.length : idx,
          },
        },
      };
    }
    const caret = Math.max(line.startOffset, covStart - 1);
    return { changed: true, intent: { range: [caret, caret] } };
  }

  const firstLine = coveredLines[0]!;
  const lastLine = coveredLines[coveredLines.length - 1]!;
  const selStart = firstLine.startOffset;
  const selEnd = Math.max(selStart, lastLine.endOffset + delta * changedCount);
  return { changed: true, intent: { range: [selStart, selEnd] } };
}

/**
 * The root-level inline runs the coverage touches, materialized into DIVs
 * (each run becomes one). Empty when the coverage lives inside real blocks.
 */
function rootRunsToMaterialize(model: HTMLElement, coverage: [number, number]): HTMLElement[] {
  if (blockAt(model, coverage) !== null) {
    return [];
  }
  const materialized = materializeRootRun(model, coverage);
  return materialized ? [materialized] : [];
}

// ---------------------------------------------------------------------------
// Lists and checklists.
// ---------------------------------------------------------------------------

/** The list (UL/OL) an offset sits inside, or null. */
export function listAt(model: HTMLElement, at: number): HTMLElement | null {
  const spot = spotAtStream(model, at);
  if (!spot) {
    return null;
  }
  let el: HTMLElement | null = spotElement(spot);
  while (el && el !== model) {
    if (el.tagName === 'UL' || el.tagName === 'OL') {
      return el;
    }
    el = el.parentElement;
  }
  return null;
}

/**
 * Toggles a list over the coverage.
 *
 *  • plain list over a checklist of the other button: converts — the boxes
 *    go (ul strips the checklist mark, ol changes the tag), the list never
 *    dies (Docs semantics: a bullet button on a checklist is a conversion);
 *  • checklist over a checklist: OFF — items return to plain paragraphs;
 *  • any list kind over non-list blocks: WRAP — the covered blocks become
 *    items of one list; bare root text materializes first; a checklist
 *    gains data-rich-checklist and the unchecked default on every item.
 */
export function toggleListKind(
  model: HTMLElement,
  coverage: [number, number],
  kind: 'ul' | 'ol' | 'checklist',
): OpResult {
  const current = listAt(model, coverage[0]);
  const currentKind: 'ul' | 'ol' | 'checklist' | null =
    current === null
      ? null
      : current.tagName === 'OL'
        ? 'ol'
        : current.hasAttribute(CHECKLIST_ATTR)
          ? 'checklist'
          : 'ul';

  // Conversions in place.
  if (current && currentKind === 'checklist' && (kind === 'ul' || kind === 'ol')) {
    current.removeAttribute(CHECKLIST_ATTR);
    current.querySelectorAll('li').forEach((li) => li.removeAttribute(CHECKED_ATTR));
    if (kind === 'ol') {
      const ordered = document.createElement('ol');
      for (const attr of Array.from(current.attributes)) {
        ordered.setAttribute(attr.name, attr.value);
      }
      while (current.firstChild) {
        ordered.append(current.firstChild);
      }
      current.replaceWith(ordered);
    }
    return { changed: true, intent: { preserve: true } };
  }
  if (current && kind === 'checklist' && currentKind === 'checklist') {
    // OFF: items return to plain paragraphs (the list dies).
    return liftListItems(model, current);
  }
  if (
    current &&
    ((kind === 'ul' && currentKind === 'ol') || (kind === 'ol' && currentKind === 'ul'))
  ) {
    const replacement = document.createElement(kind === 'ul' ? 'ul' : 'ol');
    for (const attr of Array.from(current.attributes)) {
      replacement.setAttribute(attr.name, attr.value);
    }
    replacement.removeAttribute(CHECKLIST_ATTR);
    while (current.firstChild) {
      replacement.append(current.firstChild);
    }
    current.replaceWith(replacement);
    return { changed: true, intent: { preserve: true } };
  }
  if (current && kind === 'checklist' && (currentKind === 'ul' || currentKind === 'ol')) {
    // Bullet/numbered -> checklist, IN PLACE: the same items gain the
    // checklist attribute (unchecked). Without this branch the WRAP path
    // below filtered the LIs out, found nothing, and the bare-caret
    // fallback appended a stray EMPTY checklist at the note's end while
    // the caret jumped into it (issue #61). The same fallback used to
    // fire from inside table cells.
    let list: HTMLElement = current;
    if (current.tagName === 'OL') {
      const unordered = document.createElement('ul');
      for (const attr of Array.from(current.attributes)) {
        if (attr.name !== 'start') {
          unordered.setAttribute(attr.name, attr.value);
        }
      }
      while (current.firstChild) {
        unordered.append(current.firstChild);
      }
      current.replaceWith(unordered);
      // current is detached now — everything below must speak to the
      // list that actually lives in the model (the old code set the
      // attribute and queried items on the detached node: no-ops, and
      // the items never gained their unchecked default).
      list = unordered;
    }
    list.setAttribute(CHECKLIST_ATTR, 'true');
    list.querySelectorAll('li').forEach((li) => {
      if (!li.hasAttribute(CHECKED_ATTR)) {
        li.setAttribute(CHECKED_ATTR, 'false');
      }
    });
    return { changed: true, intent: { preserve: true } };
  }

  // WRAP: the covered blocks become one list's items.
  let blocks = coveredBlocks(model, coverage).filter(
    (block) => BLOCK_FORMAT_TAGS.has(block.tagName) && block.tagName !== 'LI',
  );
  if (blocks.length === 0) {
    const materialized = materializeRootRun(model, coverage);
    if (materialized) {
      blocks = [materialized];
    }
  }
  const list = document.createElement(kind === 'ol' ? 'ol' : 'ul');
  if (kind === 'checklist') {
    list.setAttribute(CHECKLIST_ATTR, 'true');
  }
  if (blocks.length === 0) {
    // Nothing to wrap — a bare caret on a GENUINELY EMPTY note only: the
    // fallback used to fire for any filtered-out context (a caret in a
    // list item or a table cell) and append a stray empty list at the
    // note's END with the caret teleported into it.
    if (model.childNodes.length > 0 || (coverage[0] ?? 0) > 0) {
      return { changed: false };
    }
    const item = document.createElement('li');
    if (kind === 'checklist') {
      item.setAttribute(CHECKED_ATTR, 'false');
    }
    list.append(item);
    model.append(list);
    return { changed: true, intent: { spot: { kind: 'element', node: item, childIndex: 0 } } };
  }
  const first = blocks[0]!;
  for (const block of blocks) {
    const item = document.createElement('li');
    if (kind === 'checklist') {
      item.setAttribute(CHECKED_ATTR, 'false');
    }
    while (block.firstChild) {
      item.append(block.firstChild);
    }
    list.append(item);
  }
  first.replaceWith(list);
  for (const block of blocks.slice(1)) {
    block.remove();
  }
  return { changed: true, intent: { preserve: true } };
}

/**
 * Lifts every item of a list out of it: each li becomes a DIV holding its
 * content, placed where the list was. The checklist OFF and the top-level
 * list outdent both land here.
 */
function liftListItems(model: HTMLElement, list: HTMLElement): OpResult {
  void model;
  const parent = list.parentNode;
  if (!parent) {
    return UNCHANGED;
  }
  const anchor = list.nextSibling;
  const lifted: HTMLElement[] = [];
  for (const item of Array.from(list.children)) {
    if (item.tagName !== 'LI') {
      continue;
    }
    const div = document.createElement('div');
    for (const attr of Array.from(item.attributes)) {
      if (attr.name === 'style') {
        div.setAttribute('style', attr.value);
      }
    }
    while (item.firstChild) {
      div.append(item.firstChild);
    }
    lifted.push(div);
  }
  for (const div of lifted) {
    parent.insertBefore(div, anchor);
  }
  list.remove();
  return { changed: true, intent: { preserve: true } };
}

/**
 * Nests the caret's list item under its previous sibling (Tab inside a
 * list): the item moves into a nested list of the parent's kind inside the
 * previous item, created when it does not exist yet. No previous sibling —
 * no-op (the first item cannot nest).
 */
export function nestListItem(
  model: HTMLElement,
  at: number,
  preferSpot: DomSpot | null = null,
): OpResult {
  // The live spot decides which item the caret is in — at an item's
  // start the offset alone resolves to the previous item.
  const spot = preferSpot ?? spotAtStream(model, at);
  const item = spot ? closestByTag(spot, 'LI') : null;
  if (!item || !item.parentElement) {
    return UNCHANGED;
  }
  const list = item.parentElement;
  const previous = item.previousElementSibling;
  if (!(previous instanceof HTMLElement) || previous.tagName !== 'LI') {
    return UNCHANGED;
  }
  let nested = previous.querySelector(':scope > ul, :scope > ol');
  if (!nested) {
    nested = document.createElement(list.tagName === 'OL' ? 'ol' : 'ul');
    if (list.hasAttribute(CHECKLIST_ATTR)) {
      nested.setAttribute(CHECKLIST_ATTR, 'true');
    }
    previous.append(nested);
  }
  nested.append(item);
  return { changed: true, intent: { preserve: true } };
}

/**
 * Unnests the caret's list item (Shift+Tab inside a list): the item moves
 * out to sit after its grandparent item; a top-level item lifts out of
 * the list entirely (the item becomes a paragraph, the list splits around
 * it).
 */
export function unnestListItem(
  model: HTMLElement,
  at: number,
  preferSpot: DomSpot | null = null,
): OpResult {
  const spot = preferSpot ?? spotAtStream(model, at);
  const item = spot ? closestByTag(spot, 'LI') : null;
  if (!item || !item.parentElement) {
    return UNCHANGED;
  }
  const list = item.parentElement;
  const nestedIn = list.parentElement; // the grandparent LI when nested
  if (nestedIn instanceof HTMLElement && nestedIn.tagName === 'LI') {
    nestedIn.parentNode?.insertBefore(item, nestedIn.nextSibling);
    if (list.children.length === 0) {
      list.remove();
    }
    return { changed: true, intent: { preserve: true } };
  }
  // Top level: lift this one item out of the list.
  return liftOneListItem(model, list, item);
}

function liftOneListItem(model: HTMLElement, list: HTMLElement, item: HTMLElement): OpResult {
  void model;
  const parent = list.parentNode;
  if (!parent) {
    return UNCHANGED;
  }
  const div = document.createElement('div');
  const style = item.getAttribute('style');
  if (style) {
    div.setAttribute('style', style);
  }
  while (item.firstChild) {
    div.append(item.firstChild);
  }
  // At the item's own position: the FIRST item leaves its text above the
  // remaining list (Docs: Backspace at the list's head keeps the line where
  // it was — after-the-list would jump the text below its own siblings);
  // any other item lands after the list (the Shift+Tab outdent placement).
  const anchor = list.firstElementChild === item ? list : list.nextSibling;
  list.parentNode?.insertBefore(div, anchor);
  item.remove();
  if (list.children.length === 0) {
    list.remove();
  }
  return { changed: true, intent: { preserve: true } };
}

/**
 * Flips a checklist item's box state — the gutter-click mutation.
 * Addressed by (checklist index, item index): the surface and the model
 * share the structure, so the indices the click resolved to on the surface
 * address the same nodes here.
 */
export function flipChecklistItem(
  model: HTMLElement,
  listIndex: number,
  itemIndex: number,
): OpResult {
  const lists = model.querySelectorAll(`ul[${CHECKLIST_ATTR}]`);
  const list = lists.item(listIndex);
  if (!list) {
    return UNCHANGED;
  }
  const item = list.children.item(itemIndex);
  if (!(item instanceof HTMLElement) || item.tagName !== 'LI') {
    return UNCHANGED;
  }
  const next = item.getAttribute(CHECKED_ATTR) === 'true' ? 'false' : 'true';
  item.setAttribute(CHECKED_ATTR, next);
  return { changed: true, intent: { preserve: true } };
}

/**
 * Empty checked items lose their state — the Enter continuation
 * normalization (Docs starts the next item unchecked, never as an empty
 * done item). Addressed structurally, not by offset: an empty item holds
 * no stream position to point at, so every empty checked item in a
 * checklist flips (there is no meaningful "which one" — they are all the
 * same no-text done-item state).
 */
export function uncheckEmptyItems(model: HTMLElement): OpResult {
  let changed = false;
  model.querySelectorAll(`ul[${CHECKLIST_ATTR}] li`).forEach((li) => {
    if (!(li instanceof HTMLElement)) {
      return;
    }
    if ((li.textContent ?? '').replace(/\u200B/g, '').trim() !== '') {
      return;
    }
    if (li.getAttribute(CHECKED_ATTR) !== 'true') {
      return;
    }
    li.setAttribute(CHECKED_ATTR, 'false');
    changed = true;
  });
  return changed ? { changed: true, intent: { preserve: true } } : UNCHANGED;
}

function closestByTag(spot: DomSpot, tag: 'LI' | 'UL' | 'OL' | 'TD' | 'TH'): HTMLElement | null {
  let el: HTMLElement | null = spotElement(spot);
  while (el) {
    if (el.tagName === tag) {
      return el;
    }
    el = el.parentElement;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Links.
// ---------------------------------------------------------------------------

/**
 * Links the covered range: segments already inside an anchor retarget it;
 * the rest wrap into a fresh anchor. The covered range stays selected.
 */
export function wrapLink(model: HTMLElement, coverage: [number, number], href: string): OpResult {
  if (coverage[1] <= coverage[0]) {
    return UNCHANGED;
  }
  splitAtEdges(model, coverage);
  const texts = coveredTextNodes(model, coverage).filter((t) => streamLengthOfSubtree(t) > 0);
  if (texts.length === 0) {
    return UNCHANGED;
  }
  let changed = false;
  for (const text of texts) {
    const anchor = inlineAncestor(model, text, (el) => el.tagName === 'A');
    if (anchor) {
      anchor.setAttribute('href', href);
      changed = true;
      continue;
    }
    const a = wrapTextNode(text, 'a');
    a.setAttribute('href', href);
    changed = true;
  }
  return changed ? { changed: true, intent: { range: coverage } } : UNCHANGED;
}

/**
 * The paste-a-link gesture at a bare caret: the href itself becomes the
 * linked text. The caret lands after the new anchor.
 */
export function plantLink(model: HTMLElement, at: number, href: string): OpResult {
  const spot = spotAtStream(model, at);
  if (!spot) {
    return UNCHANGED;
  }
  const anchor = document.createElement('a');
  anchor.setAttribute('href', href);
  anchor.append(document.createTextNode(href));
  insertNodeAtSpot(anchor, spot);
  return {
    changed: true,
    intent: { spot: { kind: 'text', node: anchor.firstChild as Text, raw: href.length } },
  };
}

/** Removes the anchor around the caret, keeping its text. */
export function unwrapLinkAt(model: HTMLElement, at: number): OpResult {
  const spot = spotAtStream(model, at);
  if (!spot) {
    return UNCHANGED;
  }
  const anchor = inlineAncestor(model, spotElement(spot), (el) => el.tagName === 'A');
  if (!anchor) {
    return UNCHANGED;
  }
  unwrap(anchor);
  return { changed: true, intent: { preserve: true } };
}

/** Repoints the anchor at the caret. */
export function retargetAnchorAt(model: HTMLElement, at: number, href: string): OpResult {
  const spot = spotAtStream(model, at);
  if (!spot) {
    return UNCHANGED;
  }
  const anchor = inlineAncestor(model, spotElement(spot), (el) => el.tagName === 'A');
  if (!anchor) {
    return UNCHANGED;
  }
  anchor.setAttribute('href', href);
  return { changed: true, intent: { preserve: true } };
}

// ---------------------------------------------------------------------------
// Math equations.
// ---------------------------------------------------------------------------

/**
 * Drops an equation shell at the caret — an inline atom carrying only its
 * LaTeX source. The caret lands after the shell.
 */
export function plantMath(model: HTMLElement, at: number, latex: string): OpResult {
  const spot = spotAtStream(model, at);
  if (!spot) {
    return UNCHANGED;
  }
  const shell = document.createElement('span');
  shell.setAttribute('class', 'padify-math');
  shell.setAttribute('data-latex', latex);
  insertNodeAtSpot(shell, spot);
  // The caret lands right after the shell: at a mid-text insertion that
  // is the tail run's start; everywhere else it is the parent's child
  // past the shell. Both spellings name the same boundary — each is just
  // the natural one for where the shell landed.
  const afterSpot: DomSpot =
    shell.nextSibling?.nodeType === Node.TEXT_NODE
      ? { kind: 'text', node: shell.nextSibling as Text, raw: 0 }
      : {
          kind: 'element',
          node: (shell.parentNode ?? spot.node) as Element,
          childIndex: Array.prototype.indexOf.call(shell.parentNode?.childNodes ?? [], shell) + 1,
        };
  return { changed: true, intent: { spot: afterSpot } };
}

/**
 * Plants a voice-recording card at the caret — the same inline-atom
 * planting plantMath does, carrying the attachment ref (the bytes never
 * enter the model) and the capture-time duration. The stored form is the
 * storage subset's voice vocabulary verbatim; the shell lands empty and
 * the paint pass wires it.
 */
export function plantVoiceCard(
  model: HTMLElement,
  at: number,
  ref: string,
  durationMs: number,
  prefer: DomSpot | null = null,
): OpResult {
  const spot = prefer ?? spotAtStream(model, at);
  if (!spot) {
    return UNCHANGED;
  }
  const card = document.createElement('audio');
  card.setAttribute('src', ref);
  card.setAttribute('data-duration', String(durationMs));
  card.setAttribute('preload', 'none');

  const block = spotBlock(spot, model);
  // Empty splittable block (e.g. a trailing blank paragraph after Enter): place
  // the card just before it so the existing blank paragraph becomes the editable
  // landing line beneath the card without stacking an empty line above it.
  if (block && BLOCK_FORMAT_TAGS.has(block.tagName) && blockIsTextuallyBlank(block)) {
    block.parentElement?.insertBefore(card, block);
    return {
      changed: true,
      intent: { spot: { kind: 'element', node: block, childIndex: 0 } },
    };
  }

  // Splice at block level when inside a paragraph-shaped container so wrapping the
  // card in <figure class="padify-voice"> never tears a <p>/<h1> open.
  spliceBlockContent(model, spot, block, card);

  // Ensure an editable landing boundary follows when the card sits at the end:
  // without a trailing <br> / block, Chromium cannot place a typing caret after
  // <figure contenteditable="false"> and jumps keystrokes back to offset 0.
  if (!card.nextSibling) {
    const prevTag = card.previousElementSibling?.tagName;
    if (card.parentElement === model && prevTag && BLOCK_FORMAT_TAGS.has(prevTag)) {
      const trailing = document.createElement(prevTag === 'P' ? 'p' : 'div');
      trailing.append(document.createElement('br'));
      card.after(trailing);
      return {
        changed: true,
        intent: { spot: { kind: 'element', node: trailing, childIndex: 0 } },
      };
    }
    card.after(document.createElement('br'));
  }

  const next = card.nextSibling;
  if (next instanceof HTMLElement && BLOCK_SIBLING_TAGS.has(next.tagName)) {
    const firstText = firstStreamTextNode(next);
    return {
      changed: true,
      intent: {
        spot: firstText
          ? { kind: 'text', node: firstText, raw: 0 }
          : { kind: 'element', node: next, childIndex: 0 },
      },
    };
  }

  const afterSpot: DomSpot =
    next?.nodeType === Node.TEXT_NODE
      ? { kind: 'text', node: next as Text, raw: 0 }
      : {
          kind: 'element',
          node: (card.parentNode ?? spot.node) as Element,
          childIndex: Array.prototype.indexOf.call(card.parentNode?.childNodes ?? [], card) + 1,
        };
  return { changed: true, intent: { spot: afterSpot } };
}

/**
 * Repoints the Nth equation (handles are per-render surface artifacts, so
 * the op addresses shells by index — surface and model share structure).
 */
export function retargetMath(model: HTMLElement, index: number, latex: string): OpResult {
  const shell = model.querySelectorAll('.padify-math').item(index);
  if (!(shell instanceof HTMLElement)) {
    return UNCHANGED;
  }
  shell.setAttribute('data-latex', latex);
  return { changed: true, intent: { preserve: true } };
}

// ---------------------------------------------------------------------------
// Plain-text insertion (voice, unicode picker, tab indentation).
// ---------------------------------------------------------------------------

/**
 * Inserts plain text at the caret, replacing the coverage when one exists.
 * The caret lands at the end of the inserted text — native typing
 * continues inside it.
 */
export function insertPlainText(
  model: HTMLElement,
  coverage: [number, number],
  text: string,
  prefer: DomSpot | null = null,
): OpResult {
  if (text === '') {
    return UNCHANGED;
  }
  splitAtEdges(model, coverage);
  const spot = spotAtStream(model, coverage[0]);
  if (!spot) {
    return UNCHANGED;
  }
  // Delete the covered runs first.
  if (coverage[1] > coverage[0]) {
    const victims = coveredTextNodes(model, coverage);
    for (const victim of victims) {
      if (coverageTouchesFully(victim)) {
        victim.remove();
      }
    }
  }
  const fresh = spotAtStream(model, coverage[0]);
  if (!fresh) {
    return UNCHANGED;
  }
  const node = document.createTextNode(text);
  // A collapsed caret sitting at a BLOCK START (or right after an inline
  // mark) shares its stream offset with the position the resolver answers
  // — the previous run's end — and blocks hold no stream of their own, so
  // the number alone cannot say which side of that boundary the caret is
  // on. When the live caret pinned a spot the resolver disagrees with,
  // the caret wins: it is the only place the boundary's side still
  // exists. (Without this, paste at a line's start landed one line up,
  // and a caret after an inline mark typed INSIDE the mark.) The port
  // only hands a `prefer` over when the model provably agrees with the
  // captured caret (same path, same stream offset), so a stale or
  // unrepresentable spot falls through to the offset answer.
  if (
    prefer &&
    prefer.kind === 'text' &&
    prefer.raw === 0 &&
    (fresh.kind !== 'text' || prefer.node !== fresh.node) &&
    prefer.node.parentNode
  ) {
    prefer.node.parentNode.insertBefore(node, prefer.node);
    return {
      changed: true,
      intent: { spot: { kind: 'text', node: node, raw: text.length } },
    };
  }
  const targetSpot: DomSpot =
    prefer &&
    prefer.kind === 'element' &&
    !(
      fresh.kind === 'element' &&
      fresh.node === prefer.node &&
      fresh.childIndex === prefer.childIndex
    )
      ? prefer
      : fresh;
  if (
    targetSpot.kind === 'element' &&
    targetSpot.node !== model &&
    (BLOCK_SIBLING_TAGS.has(targetSpot.node.tagName) ||
      targetSpot.node.tagName === 'LI' ||
      targetSpot.node.tagName === 'TD' ||
      targetSpot.node.tagName === 'TH') &&
    targetSpot.node.childNodes.length === 1 &&
    targetSpot.node.firstChild?.nodeName === 'BR'
  ) {
    targetSpot.node.firstChild.remove();
    targetSpot.node.append(node);
    return {
      changed: true,
      intent: { spot: { kind: 'text', node: node, raw: text.length } },
    };
  }
  insertNodeAtSpot(node, targetSpot);
  return {
    changed: true,
    intent: { spot: { kind: 'text', node: node, raw: text.length } },
  };
}

/** After splitAtEdges, a covered text node lies fully inside the coverage
 *  unless it is a zero-length marker run — those survive. */
function coverageTouchesFully(node: Text): boolean {
  // Stream-visible: a marker-only run (a \u200B guard, an abandoned
  // styled caret) has raw nodeValue but zero visible characters — the
  // comment contract says those SURVIVE a plain-text splice, and an
  // emptied styled span should not persist.
  return streamLengthOfSubtree(node) > 0;
}

/**
 * Deletes the covered range — the model-engine twin of the clipboard's
 * Cut/Delete. splitAtEdges first (so every touched run is fully covered),
 * then the covered text nodes go. The caller's command pipeline opens the
 * history group, so one undo restores the deleted words — the raw Range
 * fallback the context menu used to take here mutated the DOM behind the
 * engine's back, and Ctrl+Z could not bring the cut text back.
 */
export function deleteCoveredRange(model: HTMLElement, coverage: [number, number]): OpResult {
  if (coverage[1] <= coverage[0]) {
    return UNCHANGED;
  }
  splitAtEdges(model, coverage);
  const victims = coveredTextNodes(model, coverage);
  const touchedBlocks = new Set<HTMLElement>();
  let changed = false;
  for (const victim of victims) {
    if (coverageTouchesFully(victim)) {
      let el = victim.parentElement;
      while (el && el !== model) {
        if (INDENTABLE_TAGS.has(el.tagName)) {
          touchedBlocks.add(el);
          break;
        }
        el = el.parentElement;
      }
      const parent = victim.parentElement;
      victim.remove();
      // Prune inline shells emptied by deletion (stopping at block boundaries).
      let cur = parent;
      while (cur && cur !== model && !BLOCK_SIBLING_TAGS.has(cur.tagName)) {
        if (cur.childNodes.length > 0) {
          break;
        }
        const up = cur.parentElement;
        cur.remove();
        cur = up;
      }
      changed = true;
    }
  }
  for (const block of touchedBlocks) {
    if (model.contains(block) && block.childNodes.length === 0) {
      block.append(document.createElement('br'));
    }
  }
  return changed ? { changed: true } : UNCHANGED;
}

// ---------------------------------------------------------------------------
// The typing-substitution splice (the em-dash pair).
// ---------------------------------------------------------------------------

/**
 * The global stream offset where `block`'s first text node begins — the
 * coordinate the substitution's line-prefix check counts from. -1 when
 * the walk finds no text in the block (it cannot host a caret through
 * the typed-hyphen trigger; the caller treats it as a veto).
 */
function streamStartOfBlock(model: HTMLElement, block: HTMLElement): number {
  let start = -1;
  walkTextStream(model, (node, nodeStart) => {
    if (start < 0 && block.contains(node)) {
      start = nodeStart;
    }
  });
  return start;
}

/**
 * Replaces the `find` occurrence that ends exactly at a collapsed `caret`
 * with `replacement` — the typing-substitution splice (the em-dash pair
 * being the first tenant of a small family). Everything that could make
 * the rewrite a mistake vetoes BEFORE anything moves:
 *
 *  - the text before the caret is not exactly `find`;
 *  - the pair straddles a block boundary (it opened the line);
 *  - the rule's line-prefix predicate refuses (see
 *    typing-substitutions.ts — the markdown horizontal rule and the
 *    table separator must never convert);
 *  - the caret's block chain runs through a `<pre>` — code never
 *    converts, in any rule, whatever the note kind;
 *  - the rule's document predicate refuses (see typing-substitutions.ts
 *    — the code-fence scan over everything before the pair).
 *
 * The port wraps this in one history group of its own: undo #1 hands the
 * raw characters back, Word's autocorrect manners. The caret lands right
 * after the replacement (insertPlainText's spot intent).
 */
export function replaceBeforeCaretOp(
  model: HTMLElement,
  caret: number,
  find: string,
  replacement: string,
  appliesAfterPrefix: (linePrefix: string) => boolean,
  appliesInDocument?: (textBeforePair: string) => boolean,
): OpResult {
  if (caret < find.length) {
    return UNCHANGED;
  }
  const stream = textStreamOf(model);
  const from = caret - find.length;
  if (stream.slice(from, caret) !== find) {
    return UNCHANGED;
  }
  const spot = spotAtStream(model, caret);
  const block = blockAtSpot(spot, model) ?? model;
  for (let el: HTMLElement | null = block; el && el !== model; el = el.parentElement) {
    if (el.tagName === 'PRE') {
      return UNCHANGED; // the caret sits in a code block — code never converts
    }
  }
  const blockStart = streamStartOfBlock(model, block);
  if (blockStart < 0 || from < blockStart) {
    return UNCHANGED; // the pair straddles a block boundary — it opened the line
  }
  const lastNl = stream.lastIndexOf('\n', from - 1);
  const lineStart = Math.max(blockStart, lastNl + 1);
  if (!appliesAfterPrefix(stream.slice(lineStart, from))) {
    return UNCHANGED;
  }
  if (appliesInDocument && !appliesInDocument(stream.slice(0, from))) {
    return UNCHANGED; // inside a fenced code block — the fence keeps its code
  }
  // Snapshot BEFORE the splice: did the block carry a br of its own? The
  // delete path keeps a fully-emptied block a caret anchor by appending a
  // skeleton br (deleteCoveredRange), and the splice re-fills that block
  // right after — the skeleton then sits under the replacement's text and
  // renders a phantom blank line after every substitution that emptied its
  // line (`(tm)` alone on a line became `<div>™<br></div>`; every later
  // line read one row low). A br the block carried BEFORE the pair is
  // stored content (older builds' soft breaks) and must survive untouched.
  const blockHadNoBr = !block.querySelector('br');
  const removed = deleteCoveredRange(model, [from, caret]);
  if (!removed.changed) {
    return UNCHANGED;
  }
  if (from === blockStart) {
    // The pair is the block's whole content: the insertion offset is the
    // block boundary itself, which the resolver can only answer as the
    // previous run's end (both sides share the number) — without this,
    // the replacement lands one line up and the block goes empty. The
    // block is known — the veto just read its prefix — so the replacement
    // goes at the block's own start.
    if (blockHadNoBr) {
      // The only br in sight now is the skeleton the delete just planted —
      // the same lone-br cleanup insertPlainText applies to emptied blocks.
      block.querySelector('br')?.remove();
    }
    const node = document.createTextNode(replacement);
    block.insertBefore(node, block.firstChild ?? null);
    return {
      changed: true,
      intent: { spot: { kind: 'text', node, raw: replacement.length } },
    };
  }
  return insertPlainText(model, [from, from], replacement);
}

// ---------------------------------------------------------------------------
// Dividers and tables.
// ---------------------------------------------------------------------------

/**
 * Drops a horizontal rule at the caret. In a list, the caret escapes to
 * the paragraph after the list first (a divider nested inside an item
 * inherits the gutter, the strike and the indents — never wanted). The
 * caret lands at the start of the content after the rule; a trailing
 * paragraph is appended when nothing follows, so typing continues below.
 */
export function plantRule(model: HTMLElement, at: number): OpResult {
  const spot = escapeListAt(model, at) ?? spotAtStream(model, at);
  if (!spot) {
    return UNCHANGED;
  }
  const block = spotBlock(spot, model);
  const rule = document.createElement('hr');
  spliceBlockContent(model, spot, block, rule);
  // A following paragraph when nothing comes after the rule — hosted by
  // whatever element the rule landed in (a cell keeps it inside the cell;
  // the block-split and root cases keep it at the rule's own level).
  const nextBlock = rule.nextElementSibling;
  if (!nextBlock) {
    const paragraph = document.createElement('div');
    paragraph.append(document.createElement('br'));
    const host = (rule.parentNode as HTMLElement | null) ?? model;
    host.insertBefore(paragraph, rule.nextSibling);
  }
  const after = rule.nextElementSibling;
  const intent: OpIntent = after
    ? { spot: { kind: 'element', node: after, childIndex: 0 } }
    : { preserve: true };
  return { changed: true, intent };
}

/**
 * Splits a block element at a text spot and returns the TAIL half (a
 * sibling after the head). Styles carry onto both halves.
 */
function splitBlockAt(block: HTMLElement, spot: DomSpot): HTMLElement {
  if (spot.kind !== 'text') {
    return block;
  }
  const text = spot.node;
  const tail = document.createElement(block.tagName.toLowerCase());
  const style = block.getAttribute('style');
  if (style) {
    tail.setAttribute('style', style);
  }
  if (spot.raw >= (text.nodeValue ?? '').length) {
    return block; // nothing after the caret — the whole block is the head
  }
  if (spot.raw === 0) {
    // everything after the caret becomes the tail
    while (block.firstChild) {
      tail.append(block.firstChild);
    }
    block.parentElement?.insertBefore(tail, block.nextSibling);
    return tail;
  }
  // Split the text node: splitText hands back the SECOND half — the
  // part after the caret, which belongs to the tail.
  const tailText = text.splitText(spot.raw);
  const toMove: Node[] = [];
  for (let el: Node | null = tailText; el; el = el.nextSibling) {
    toMove.push(el);
  }
  for (const el of toMove) {
    tail.append(el);
  }
  block.parentElement?.insertBefore(tail, block.nextSibling);
  return tail;
}

/**
 * Inserts a rows×cols table at the caret, insertHTML semantics: the caret
 * escapes a list first, then the table (plus its trailing paragraph)
 * splices in at the caret — splitting the paragraph-shaped block so the
 * table never nests inside one (the HTML parser would tear the paragraph
 * open and orphan the caret's tail text). The caret lands in the first
 * cell.
 */
export function plantTable(model: HTMLElement, at: number, rows: number, cols: number): OpResult {
  const safeRows = Math.min(Math.max(Math.floor(rows), 1), 20);
  const safeCols = Math.min(Math.max(Math.floor(cols), 1), 10);
  const spot = escapeListAt(model, at) ?? spotAtStream(model, at);
  if (!spot) {
    return UNCHANGED;
  }
  const table = document.createElement('table');
  const body = document.createElement('tbody');
  for (let r = 0; r < safeRows; r += 1) {
    const row = document.createElement('tr');
    for (let c = 0; c < safeCols; c += 1) {
      row.append(document.createElement('td'));
    }
    body.append(row);
  }
  table.append(body);
  const paragraph = document.createElement('div');
  paragraph.append(document.createElement('br'));
  const fragment = document.createDocumentFragment();
  fragment.append(table, paragraph);

  spliceBlockContent(model, spot, spotBlock(spot, model), fragment);

  const firstCell = table.querySelector('td');
  return {
    changed: true,
    intent: firstCell
      ? { spot: { kind: 'element', node: firstCell, childIndex: 0 } }
      : { preserve: true },
  };
}

/**
 * Runs a table structure operation at the given cell. The caller resolves
 * the cell from the live selection (an empty table holds no stream
 * positions — cell addressing is structural, not offset-based); the caret
 * follows the touched structure — same cell of the new row, the new
 * column's cell, the neighbor row after a delete — and the block after
 * the table when the table itself goes.
 */
export function runTableActionAt(
  model: HTMLElement,
  table: HTMLTableElement,
  cell: HTMLTableCellElement,
  action: string,
): OpResult {
  void model;
  const rows = Array.from(table.querySelectorAll('tr'));
  const rowIndex = rows.findIndex((row) => row.contains(cell));
  const row = rows[rowIndex] ?? null;
  if (!row) {
    return UNCHANGED;
  }
  const cellIndex = Array.prototype.indexOf.call(row.children, cell);

  const placeAt = (target: Element | null, index = 0): OpIntent =>
    target ? { spot: { kind: 'element', node: target, childIndex: index } } : { preserve: true };

  switch (action) {
    case 'row-above':
    case 'row-below': {
      const fresh = document.createElement('tr');
      for (let c = 0; c < row.children.length; c += 1) {
        fresh.append(document.createElement('td'));
      }
      row.insertAdjacentElement(action === 'row-above' ? 'beforebegin' : 'afterend', fresh);
      const target = fresh.children[cellIndex] ?? fresh.children[0] ?? null;
      return { changed: true, intent: placeAt(target, 0) };
    }
    case 'col-left':
    case 'col-right': {
      const offset = action === 'col-left' ? 0 : 1;
      for (const each of rows) {
        const insertion = document.createElement('td');
        each.children[cellIndex]?.insertAdjacentElement(
          offset === 0 ? 'beforebegin' : 'afterend',
          insertion,
        );
      }
      const target = row.children[cellIndex + offset] ?? null;
      return { changed: true, intent: placeAt(target, 0) };
    }
    case 'row-delete': {
      if (rows.length === 1) {
        return deleteTable(model, table);
      }
      const next = rows[rowIndex + 1] ?? rows[rowIndex - 1] ?? null;
      row.remove();
      const target = next?.children[cellIndex] ?? next?.children[0] ?? null;
      return { changed: true, intent: placeAt(target, 0) };
    }
    case 'col-delete': {
      if (row.children.length === 1) {
        return deleteTable(model, table);
      }
      for (const each of rows) {
        each.children[cellIndex]?.remove();
      }
      const clamped = Math.min(cellIndex, row.children.length - 1);
      const target = row.children[clamped] ?? null;
      return { changed: true, intent: placeAt(target, 0) };
    }
    case 'table-delete':
      return deleteTable(model, table);
    default:
      return UNCHANGED;
  }
}

function deleteTable(model: HTMLElement, table: HTMLElement): OpResult {
  const next = table.nextElementSibling;
  table.remove();
  const intent: OpIntent = next
    ? { spot: { kind: 'element', node: next, childIndex: 0 } }
    : { preserve: true };
  return { changed: true, intent };
}

/** The block element a spot lives in, or null (root-level content). The
 *  walk is bounded by the root: the model holder itself is a DIV in
 *  BLOCK_SIBLING_TAGS, and answering it as "the block" would splice
 *  siblings into a detached tree (a NotFoundError) — bare root text
 *  answers null and the caller splices at the caret itself. */
function spotBlock(spot: DomSpot, root: HTMLElement): HTMLElement | null {
  let el: HTMLElement | null = spotElement(spot);
  while (el && el !== root) {
    if (
      BLOCK_SIBLING_TAGS.has(el.tagName) ||
      el.tagName === 'LI' ||
      el.tagName === 'TD' ||
      el.tagName === 'TH'
    ) {
      return el;
    }
    el = el.parentElement;
  }
  return null;
}

/**
 * Splices block-level content (an hr, a table fragment) at a caret spot
 * without ever nesting it inside a paragraph-shaped block: DIV/P/H1-3/
 * BLOCKQUOTE/PRE split at the caret (the content lands between the halves),
 * cells and list items take it at the caret (block content nests legally
 * there), and bare root text splices at the caret itself. `into` is the
 * element that owns the caret's text run when it is not a block.
 */
function spliceBlockContent(
  model: HTMLElement,
  spot: DomSpot,
  block: HTMLElement | null,
  content: Node,
): void {
  const splittable = block !== null && BLOCK_FORMAT_TAGS.has(block.tagName);
  if (spot.kind === 'text') {
    const text = spot.node;
    if (splittable && block) {
      if (spot.raw >= (text.nodeValue ?? '').length) {
        block.parentElement?.insertBefore(content, block.nextSibling);
      } else if (spot.raw === 0) {
        block.parentElement?.insertBefore(content, block);
      } else {
        const tail = splitBlockAt(block, spot);
        block.parentElement?.insertBefore(content, tail);
      }
      return;
    }
    // Bare root text, a cell, or a list item: splice at the caret's own
    // position inside the caret's container.
    const parent = text.parentNode;
    if (!parent) {
      model.append(content);
      return;
    }
    if (spot.raw >= (text.nodeValue ?? '').length) {
      parent.insertBefore(content, text.nextSibling);
    } else if (spot.raw === 0) {
      parent.insertBefore(content, text);
    } else {
      const tail = text.splitText(spot.raw);
      parent.insertBefore(content, tail);
    }
    return;
  }
  if (splittable && block) {
    // An element caret on a paragraph-shaped block: the content takes
    // the block's own position — after it (the tail-side convention the
    // text path keeps at the block's end).
    block.parentElement?.insertBefore(content, block.nextSibling);
    return;
  }
  const parent = spot.node === model ? model : spot.node;
  parent.insertBefore(content, spot.node.childNodes[spot.childIndex] ?? null);
}

/**
 * Escapes a list at the caret: when the spot sits inside a list item, the
 * return is a SPOT at the start of the block after the list (a fresh
 * paragraph appended after it when nothing usable follows); null when the
 * caret is not in a list. A spot, not an offset: the escape target is an
 * empty paragraph — zero stream — which offsets cannot address.
 */
function escapeListAt(model: HTMLElement, at: number): DomSpot | null {
  const start = spotAtStream(model, at);
  const item = start ? closestByTagFrom(start, 'li') : null;
  const list = item?.parentElement ?? null;
  if (!item || !list || (list.tagName !== 'UL' && list.tagName !== 'OL')) {
    return null;
  }
  let next = list.nextElementSibling;
  if (!next || !BLOCK_SIBLING_TAGS.has(next.tagName)) {
    const paragraph = document.createElement('div');
    paragraph.append(document.createElement('br'));
    list.parentElement?.insertBefore(paragraph, list.nextSibling);
    next = paragraph;
  }
  return { kind: 'element', node: next, childIndex: 0 };
}

function closestByTagFrom(spot: DomSpot, tag: 'li' | 'sup' | 'sub'): HTMLElement | null {
  const upper = tag.toUpperCase();
  let el: HTMLElement | null = spotElement(spot);
  while (el) {
    if (el.tagName === upper) {
      return el;
    }
    el = el.parentElement;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Scripts — the collapsed-caret OFF direction.
// ---------------------------------------------------------------------------

/**
 * Splits the script wrappers around a collapsed caret: the content after
 * the caret exits every same-script ancestor (one level per pass, nested
 * chains repaired in one press), a zero-width guard text node lands
 * between the halves, and the caret sits past the guard — outside the
 * scripts, so typing continues plain.
 *
 * The guard is the load-bearing trick: a caret resting directly against a
 * script run's end is visually equivalent to a position inside the run's
 * end, and the browser's caret correction snaps it back in — the next
 * keystroke would rejoin the script (the compounding bug). The guard
 * breaks the equivalence; every text reader strips it.
 */
export function splitScriptChain(
  model: HTMLElement,
  at: number,
  tag: 'sup' | 'sub',
  oppositeTag: 'sup' | 'sub' | null,
): OpResult {
  let splitAny = false;
  let caret: DomSpot | null = null;
  for (let pass = 0; pass < 8; pass += 1) {
    // Each pass follows the guard the previous pass planted: the caret
    // MOVES one level up with every split, and re-resolving from the
    // original offset would re-split the same wrapper forever (the guard
    // contributes no stream, so the offset cannot see the escape).
    const spot = caret ?? spotAtStream(model, at);
    if (!spot) {
      break;
    }
    const wrapper = closestByTagFrom(spot, tag);
    if (!wrapper) {
      break;
    }
    const result = splitWrapperAt(spot, wrapper);
    if (!result) {
      break;
    }
    splitAny = true;
    caret = result;
  }
  if (oppositeTag) {
    const spot = caret ? spotFromGuard(caret) : spotAtStream(model, at);
    if (spot) {
      const opposite = closestByTagFrom(spot, oppositeTag);
      if (opposite) {
        const result = splitWrapperAt(spot, opposite);
        if (result) {
          splitAny = true;
          caret = result;
        }
      }
    }
  }
  return splitAny && caret ? { changed: true, intent: { spot: caret } } : UNCHANGED;
}

/** Re-resolves the spot from the guard node the split planted. */
function spotFromGuard(caret: DomSpot): DomSpot | null {
  return caret.kind === 'text' ? caret : null;
}

/**
 * Splits one wrapper at the caret: the content after the caret moves out
 * of the wrapper (before the wrapper's next sibling), a guard text node
 * lands between them, and the caret sits past the guard. Returns the
 * caret spot, or null when the split does not apply.
 */
function splitWrapperAt(spot: DomSpot, wrapper: HTMLElement): DomSpot | null {
  if (spot.kind !== 'text') {
    return null;
  }
  const parent = wrapper.parentNode;
  if (!parent) {
    return null;
  }
  const text = spot.node;
  if (!wrapper.contains(text)) {
    return null;
  }
  const from = spot.raw;
  const tail = document.createRange();
  tail.setStart(text, from);
  tail.setEnd(wrapper, wrapper.childNodes.length);
  const fragment = tail.extractContents();
  if (fragment.firstChild) {
    parent.insertBefore(fragment, wrapper.nextSibling);
  }
  const guard = document.createTextNode('\u200B');
  parent.insertBefore(guard, wrapper.nextSibling);
  return { kind: 'text', node: guard, raw: 1 };
}
