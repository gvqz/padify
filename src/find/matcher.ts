/**
 * The find matcher — the engines' pure half: text collection, the
 * options-aware matcher and the mapping of text-space matches back to
 * DOM ranges. No UI, no tab manager, no DOM writes — the functions here
 * read and answer; painting (the Highlight API) and focusing (Selection,
 * setSelectionRange) live in find-bar.ts.
 *
 * WHY A TEXT MAP. A contenteditable's words split across inline elements
 * (<b>hello </b>world, a link, a styled span). Searching per text node
 * would miss every match that crosses a boundary; the map joins the
 * nodes into one string while recording where each segment came from,
 * so a match found in text-space maps back onto the exact node offsets.
 * The same honesty the word count's canonical reader already speaks.
 *
 * THE OPTIONS (shared with the vendor canvas search — see find-bar.ts
 * for the localStorage seam): match case drops the `i`, whole word
 * fences the query with unicode letter/digit lookarounds — \b would miss
 * non-ASCII boundaries, and \p{L}\p{N} is what "letter or number" means
 * in every language, not just ASCII.
 */

import { FIND_OPTIONS_KEY, type FindOptions } from './find-options';

export interface TextSegment {
  node: Text;
  /** Offset of this segment's first character inside the joined text. */
  start: number;
  /** Offset one past the segment's last character. */
  end: number;
}

export interface TextMap {
  text: string;
  segments: TextSegment[];
}

/** Skipped subtrees: KaTeX's accessibility clone (its text repeats the
 * equation ~3× — the statistics modal's same trap), and anything that
 * can never display as note text. */
function isSkippable(el: Element): boolean {
  const tag = el.tagName;
  return (
    tag === 'SCRIPT' ||
    tag === 'STYLE' ||
    tag === 'TEXTAREA' ||
    tag === 'BR' ||
    el.classList.contains('katex-mathml')
  );
}

/** Walks `root`'s text nodes into one joined string plus the segments
 * that map ranges of it back to DOM positions. */
export function collectText(root: Element): TextMap {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node: Node): number {
      const parent = (node as Text).parentElement;
      if (!parent || isSkippable(parent)) {
        return NodeFilter.FILTER_REJECT;
      }
      return (node as Text).nodeValue && (node as Text).nodeValue !== ''
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT;
    },
  });
  const segments: TextSegment[] = [];
  let text = '';
  let current = walker.nextNode() as Text | null;
  while (current) {
    const value = current.nodeValue ?? '';
    segments.push({
      node: current,
      start: text.length,
      end: text.length + value.length,
    });
    text += value;
    current = walker.nextNode() as Text | null;
  }
  return { text, segments };
}

/** Maps one match [from, to) over the joined text to the DOM Ranges that
 * cover it (a match can span several nodes — one range per node slice). */
export function rangesForMatch(map: TextMap, from: number, to: number): Range[] {
  const ranges: Range[] = [];
  for (const segment of map.segments) {
    if (segment.end <= from || segment.start >= to) continue;
    const range = document.createRange();
    const startOffset = Math.max(0, from - segment.start);
    const endOffset = Math.min(segment.node.length, to - segment.start);
    try {
      range.setStart(segment.node, startOffset);
      range.setEnd(segment.node, endOffset);
    } catch {
      // A stale node (the DOM repainted between collect and map) — the
      // refresh loop re-collects; nothing to salvage here.
      continue;
    }
    ranges.push(range);
  }
  return ranges;
}

/** Builds the match regex for one query under the current options.
 * Never throws: a lookbehind-less engine degrades to a plain
 * contains-match, and a failure still answers null (the bar shows
 * "0 / 0" rather than dying). */
export function buildMatcher(query: string, options: FindOptions): RegExp | null {
  if (query === '') return null;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = options.wholeWord ? `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])` : escaped;
  const flags = `gu${options.matchCase ? '' : 'i'}`;
  try {
    return new RegExp(body, flags);
  } catch {
    try {
      return new RegExp(escaped, `gu${options.matchCase ? '' : 'i'}`);
    } catch {
      return null;
    }
  }
}

/** The per-note cap — a pathological note (a million hits) must not
 * freeze the bar; the count says so honestly. Lives beside the matcher
 * so the bar and the tests agree on it. */
export const MAX_MATCHES = 2000;

/** Runs one regex over text, capped at MAX_MATCHES. Returns [start, end)
 * pairs in text space. */
export function findInText(text: string, matcher: RegExp): Array<[number, number]> {
  const hits: Array<[number, number]> = [];
  if (text === '') return hits;
  matcher.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(text)) !== null) {
    const start = match.index;
    const end = start + Math.max(1, match[0].length);
    hits.push([start, end]);
    if (match[0].length === 0) matcher.lastIndex += 1; // zero-width guard
    if (hits.length >= MAX_MATCHES) break;
  }
  return hits;
}

export interface MatchSnippet {
  before: string;
  match: string;
  after: string;
  moreBefore: boolean;
  moreAfter: boolean;
}

/** Formats one compact single-line snippet around [start, end) for the
 *  find card's result list. Collapses newlines/tabs to spaces so every
 *  row keeps a steady single/two-line rhythm. */
export function buildMatchSnippet(
  text: string,
  start: number,
  end: number,
  beforeLimit = 22,
  afterLimit = 44,
): MatchSnippet {
  const safeStart = Math.max(0, Math.min(start, text.length));
  const safeEnd = Math.max(safeStart, Math.min(end, text.length));
  const rawOffset = Math.max(0, safeStart - beforeLimit - 24);
  const rawBefore = text.slice(rawOffset, safeStart);
  const rawMatch = text.slice(safeStart, safeEnd);
  const rawAfter = text.slice(safeEnd, Math.min(text.length, safeEnd + afterLimit + 24));

  const flatBefore = rawBefore.replace(/\s+/g, ' ');
  const clippedBefore =
    flatBefore.length > beforeLimit
      ? flatBefore.slice(flatBefore.length - beforeLimit).replace(/^\S*\s+/, '') ||
        flatBefore.slice(flatBefore.length - beforeLimit)
      : flatBefore;
  const before = safeStart <= beforeLimit ? clippedBefore.trimStart() : clippedBefore;
  const moreBefore = rawOffset > 0 || flatBefore.length > beforeLimit;

  const flatAfter = rawAfter.replace(/\s+/g, ' ');
  let after = flatAfter;
  let truncatedAfter = safeEnd + rawAfter.length < text.length;
  if (flatAfter.length > afterLimit) {
    const cut = flatAfter.slice(0, afterLimit);
    const space = cut.lastIndexOf(' ');
    after = space > afterLimit * 0.55 ? cut.slice(0, space) : cut;
    truncatedAfter = true;
  }

  return {
    before,
    match: rawMatch.replace(/\s+/g, ' '),
    after: truncatedAfter ? after : after.trimEnd(),
    moreBefore,
    moreAfter: truncatedAfter,
  };
}

export { FIND_OPTIONS_KEY };
