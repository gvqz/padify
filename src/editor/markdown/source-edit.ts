/**
 * The Markdown SOURCE editor's editing primitives — every operation the
 * toolbar, the context menu and the keyboard can perform on the raw
 * markdown textarea, expressed as pure text transforms over a
 * <textarea>'s value + selection.
 *
 * One editing grammar: the characters ARE the syntax (the exact source
 * the note stores byte-exact), so every action here edits text the way
 * GitHub's and Obsidian's source editors do — wrap selections with
 * markers, prefix lines, continue lists — and every edit lands through
 * applyEdit(), which drives document.execCommand('insertText') so the
 * browser's OWN native undo stack covers toolbar actions exactly as it
 * covers typing (the setRangeText fallback, for engines without the
 * command, dispatches the input event by hand — the announce contract
 * must never depend on the engine).
 */
import type { MarkdownSelectionState } from './selection-state';

/** The Tab key's indent width in the source editor (spaces). */
export const SOURCE_INDENT = '  ';

// ---------------------------------------------------------------------------
// The one write path
// ---------------------------------------------------------------------------

/**
 * Replaces [from, to) with text and leaves the selection where the caller
 * wants it — one undo step, one input event. The execCommand path keeps
 * the browser's native undo alive (typing and toolbar actions share the
 * same stack, exactly like GitHub's source editor). Field-generic: the
 * markdown source textarea and the task composer's inputs ride the same
 * write path (the typing substitutions' field splice included).
 */
export function applyEdit(
  field: HTMLTextAreaElement | HTMLInputElement,
  from: number,
  to: number,
  text: string,
  selectionStart: number,
  selectionEnd: number = selectionStart,
): void {
  field.focus();
  field.setSelectionRange(from, to);
  try {
    const doc = field.ownerDocument;
    if (typeof doc.execCommand !== 'function' || !doc.execCommand('insertText', false, text)) {
      throw new Error('insertText refused');
    }
  } catch {
    // setRangeText never fires input — the announce contract (autosave,
    // the word pill) must hear this edit, so dispatch it by hand.
    field.setRangeText(text, from, to, 'end');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }
  field.setSelectionRange(selectionStart, selectionEnd);
}

/** True when the textarea has a selection (not a bare caret). */
export function hasSelection(ta: HTMLTextAreaElement): boolean {
  return ta.selectionStart !== ta.selectionEnd;
}

// ---------------------------------------------------------------------------
// Line helpers
// ---------------------------------------------------------------------------

export interface LineRange {
  /** The index of the first character of the first selected line. */
  start: number;
  /** The index AFTER the last character of the last selected line (no newline). */
  end: number;
  /** The selected lines' text, '\n'-joined. */
  text: string;
}

/** The line range covering the selection (the caret's line when empty). */
export function selectedLines(ta: HTMLTextAreaElement): LineRange {
  const value = ta.value;
  const start = value.lastIndexOf('\n', ta.selectionStart - 1) + 1;
  let end = value.indexOf('\n', ta.selectionEnd);
  if (end === -1) {
    end = value.length;
  }
  return { start, end, text: value.slice(start, end) };
}

// ---------------------------------------------------------------------------
// Inline wraps (bold, italic, strikethrough, code)
// ---------------------------------------------------------------------------

export interface WrapResult {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

/** The value with the selection (or the markers around the caret) removed. */
function unwrapAt(value: string, from: number, to: number, marker: string): WrapResult | null {
  const before = value.slice(Math.max(0, from - marker.length), from);
  const after = value.slice(to, to + marker.length);
  if (before === marker && after === marker) {
    // Selection sits between the markers — the toggle's off ramp.
    return {
      value:
        value.slice(0, from - marker.length) +
        value.slice(from, to) +
        value.slice(to + marker.length),
      selectionStart: from - marker.length,
      selectionEnd: to - marker.length,
    };
  }
  return null;
}

/**
 * Collapsed-caret wrap insertions carry a placeholder — the marker pair
 * must never land in the document ADJACENT. The two real hazards the
 * torture pass caught: `~~` + `~~` = `~~~~`, and at line start that is a
 * GFM tilde code fence (the whole note below the caret renders as a code
 * block); `**` + `**` = `****`, literal emphasis litter when the user
 * doesn't type into the pair. GitHub's toolbar inserts "bold text"-class
 * placeholders for the same reason; the words are SELECTED, so typing
 * replaces them and the insert is never half-open.
 */
const WRAP_PLACEHOLDERS: Record<string, string> = {
  '**': 'bold text',
  '*': 'italic text',
  '~~': 'strike text',
  '`': 'code',
};

export function toggleWrap(ta: HTMLTextAreaElement, marker: string): void {
  const value = ta.value;
  const from = ta.selectionStart;
  const to = ta.selectionEnd;
  const placeholder = WRAP_PLACEHOLDERS[marker];

  if (from === to) {
    const fresh =
      placeholder !== undefined ? `${marker}${placeholder}${marker}` : `${marker}${marker}`;
    applyEdit(
      ta,
      from,
      to,
      fresh,
      from + marker.length,
      from + marker.length + (placeholder?.length ?? 0),
    );
    return;
  }

  // The untouched placeholder is selected — the toggle's off ramp removes
  // the whole insert, not just the markers (the words were never the
  // user's; leaving them would turn "click twice" into litter).
  if (
    placeholder !== undefined &&
    value.slice(from, to) === placeholder &&
    value.slice(Math.max(0, from - marker.length), from) === marker &&
    value.slice(to, to + marker.length) === marker
  ) {
    const start = Math.max(0, from - marker.length);
    applyEdit(ta, start, to + marker.length, '', start, start);
    return;
  }

  const unwrapped = unwrapAt(value, from, to, marker);
  if (unwrapped) {
    const { value: next, selectionStart, selectionEnd } = unwrapped;
    replaceWhole(ta, next, selectionStart, selectionEnd);
    return;
  }

  const selected = value.slice(from, to);
  if (
    selected.startsWith(marker) &&
    selected.endsWith(marker) &&
    selected.length > marker.length * 2
  ) {
    // The selection carries its own markers — strip them.
    const inner = selected.slice(marker.length, selected.length - marker.length);
    applyEdit(ta, from, to, inner, from, from + inner.length);
    return;
  }

  applyEdit(
    ta,
    from,
    to,
    `${marker}${selected}${marker}`,
    from + marker.length,
    from + marker.length + selected.length,
  );
}

/** Whole-value replacement (the unwrap path needs it — execCommand on a full select). */
function replaceWhole(
  ta: HTMLTextAreaElement,
  value: string,
  selectionStart: number,
  selectionEnd: number,
): void {
  applyEdit(ta, 0, ta.value.length, value, selectionStart, selectionEnd);
}

// ---------------------------------------------------------------------------
// Line prefixes (quote, lists, tasks, headings)
// ---------------------------------------------------------------------------

/** The prefixes this editor understands, in the order that wins a strip. */
const BULLET_PREFIX = /^(\s*)[-*+] \[( |x|X)\] /; // task
const BULLET_PLAIN = /^(\s*)([-*+]) /; // bullet
const ORDERED_PREFIX = /^(\s*)(\d{1,9})[.)] /; // ordered
const QUOTE_PREFIX = /^(\s*)> /; // quote
const HEADING_PREFIX = /^(\s*)(#{1,6}) /; // heading

/** Which list shape a line carries (for the pressed states + toggles). */
export function listShapeOfLine(line: string): 'bullet' | 'ordered' | 'task' | null {
  if (BULLET_PREFIX.test(line)) {
    return 'task';
  }
  if (BULLET_PLAIN.test(line)) {
    return 'bullet';
  }
  if (ORDERED_PREFIX.test(line)) {
    return 'ordered';
  }
  return null;
}

/** Strips any block prefix the grammar knows, keeping the indentation. */
function stripPrefix(line: string): string {
  return line
    .replace(BULLET_PREFIX, '$1')
    .replace(BULLET_PLAIN, '$1')
    .replace(ORDERED_PREFIX, '$1')
    .replace(QUOTE_PREFIX, '$1')
    .replace(HEADING_PREFIX, '$1');
}

/** The task toggle's prefix — matched against any checked state below. */
const TASK_TOGGLE_PREFIX = '- [ ] ';

/**
 * Toggles a fixed line prefix ('> ' for quotes, '- [ ] ' for tasks): every
 * selected line carries it → strip; otherwise strip other prefixes first,
 * then add. An empty prefix (null) strips whatever is there. The task
 * prefix counts '- [x] done' as CARRYING it — the off ramp must disarm the
 * list without resetting checked items to unchecked.
 */
export function toggleLinePrefix(ta: HTMLTextAreaElement, prefix: string | null): void {
  const range = selectedLines(ta);
  const strip = (line: string): string => stripPrefix(line);

  // GitHub's toolbar: a list/quote gesture on an all-blank selection (the
  // caret on an empty line, a fresh note) still writes the marker — a
  // silent no-op reads as a broken button (the torture pass's B4).
  // Blank lines WITHIN a real selection keep staying blank below.
  if (prefix !== null && range.text.trim() === '') {
    commitLineEdit(ta, range, () => prefix);
    return;
  }

  if (prefix === null) {
    commitLineEdit(ta, range, strip);
    return;
  }

  const isTaskToggle = prefix === TASK_TOGGLE_PREFIX;
  const carries = (line: string): boolean =>
    isTaskToggle
      ? BULLET_PREFIX.test(line) // any of '- [ ] ' / '- [x] ' / '- [X] '
      : line.trimStart().startsWith(prefix.trim());
  const every = range.text.split('\n').every((line) => carries(line) || line.trim() === '');
  if (every && range.text.trim() !== '') {
    // All prefix lines — the toggle's off ramp. Tasks strip through
    // stripPrefix so '- [x] ' loses the WHOLE marker, not nothing.
    const off = (line: string): string =>
      isTaskToggle
        ? stripPrefix(line)
        : line.replace(new RegExp(`^(\\s*)${escapeRegExp(prefix)}`), '$1');
    commitLineEdit(ta, range, off);
    return;
  }

  const on = (line: string): string => {
    if (line.trim() === '') {
      return line; // blank lines stay blank — the list keeps its shape
    }
    const lead = stripPrefix(line).match(/^\s*/)?.[0] ?? '';
    return lead + prefix + stripPrefix(line).slice(lead.length);
  };
  commitLineEdit(ta, range, on);
}

/**
 * Toggles the ordered list: renumbered per line across the selection
 * (1. 2. 3. — the same shape the renderer accepts).
 */
export function toggleOrderedList(ta: HTMLTextAreaElement): void {
  const range = selectedLines(ta);
  const lines = range.text.split('\n');
  // The all-blank selection writes its markers too (the same contract as
  // toggleLinePrefix's blank-line path — a no-op on an empty note is a
  // broken button).
  if (range.text.trim() === '') {
    let n = 0;
    commitLineEdit(ta, range, () => `${(n += 1)}. `);
    return;
  }
  if (
    lines.every((line) => ORDERED_PREFIX.test(line) || line.trim() === '') &&
    range.text.trim() !== ''
  ) {
    const off = (line: string): string => line.replace(ORDERED_PREFIX, '$1');
    commitLineEdit(ta, range, off);
    return;
  }
  let n = 0;
  const on = (line: string): string => {
    if (line.trim() === '') {
      return line;
    }
    n += 1;
    const lead = stripPrefix(line).match(/^\s*/)?.[0] ?? '';
    return `${lead}${n}. ${stripPrefix(line).slice(lead.length)}`;
  };
  commitLineEdit(ta, range, on);
}

/** Turns the selected lines into a heading (level) or a paragraph (null). */
export function setHeadingLevel(ta: HTMLTextAreaElement, level: number | null): void {
  const range = selectedLines(ta);
  const hash = level === null ? null : '#'.repeat(Math.min(6, Math.max(1, level))) + ' ';
  const rewrite = (line: string): string => {
    if (line.trim() === '') {
      return line;
    }
    const lead = stripPrefix(line).match(/^\s*/)?.[0] ?? '';
    const body = stripPrefix(line).slice(lead.length);
    return lead + (hash ?? '') + body;
  };
  commitLineEdit(ta, range, rewrite);
}

/** Indents (positive) or dedents (negative) the selected lines. */
export function indentLines(ta: HTMLTextAreaElement, direction: 1 | -1): void {
  const range = selectedLines(ta);
  if (direction > 0) {
    commitLineEdit(ta, range, (line) => (line.trim() === '' ? line : SOURCE_INDENT + line));
    return;
  }
  const dedent = (line: string): string => {
    const spaces = line.match(/^ {1,2}/)?.[0]?.length ?? 0;
    return line.slice(spaces);
  };
  commitLineEdit(ta, range, dedent);
}

/**
 * Maps a column through one line's rewrite, preserving the SELECTED
 * CHARACTERS: columns inside the line's unchanged prefix stay, columns
 * inside its unchanged suffix ride the length delta, and columns inside
 * the changed middle (the prefix swap itself) land at the junction.
 */
function mapColumn(oldLine: string, newLine: string, column: number): number {
  let prefix = 0;
  const limit = Math.min(oldLine.length, newLine.length);
  while (prefix < limit && oldLine[prefix] === newLine[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    oldLine[oldLine.length - 1 - suffix] === newLine[newLine.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  if (column <= prefix) {
    return column;
  }
  const oldSuffixStart = oldLine.length - suffix;
  if (column >= oldSuffixStart) {
    return newLine.length - suffix + (column - oldSuffixStart);
  }
  return prefix;
}

/** Applies a per-line rewrite to the line range, mapping the selection
 *  through each line's change (prefix toggles shift content; the
 *  selection rides the same characters). */
function commitLineEdit(
  ta: HTMLTextAreaElement,
  range: LineRange,
  rewrite: (line: string) => string,
): void {
  const oldLines = range.text.split('\n');
  const newLines = oldLines.map(rewrite);
  const text = newLines.join('\n');

  const mapOffset = (offset: number): number => {
    let oldLineStart = range.start;
    let newLineStart = range.start;
    for (let i = 0; i < oldLines.length; i += 1) {
      const oldEnd = oldLineStart + oldLines[i].length;
      if (offset <= oldEnd || i === oldLines.length - 1) {
        const column = Math.max(0, Math.min(offset - oldLineStart, oldLines[i].length));
        return newLineStart + mapColumn(oldLines[i], newLines[i], column);
      }
      oldLineStart = oldEnd + 1;
      newLineStart += newLines[i].length + 1;
    }
    return range.start + text.length;
  };

  applyEdit(
    ta,
    range.start,
    range.end,
    text,
    mapOffset(ta.selectionStart),
    mapOffset(ta.selectionEnd),
  );
}

// ---------------------------------------------------------------------------
// Enter — list continuation
// ---------------------------------------------------------------------------

/** A list line's shape: leading whitespace + marker (+ checked box). */
interface ListMarker {
  lead: string;
  marker: string;
  /** The offset within the line where the content starts. */
  contentAt: number;
}

/** Reads the list marker at the caret's line, if the caret sits in its content. */
function listMarkerAtLine(line: string): ListMarker | null {
  const task = line.match(/^(\s*)([-*+]) \[( |x|X)\] /);
  if (task) {
    // Continuation RESETS the checkbox — a fresh item starts unchecked.
    return { lead: task[1], marker: `${task[2]} [ ] `, contentAt: task[0].length };
  }
  const bullet = line.match(/^(\s*)([-*+]) /);
  if (bullet) {
    return { lead: bullet[1], marker: `${bullet[2]} `, contentAt: bullet[0].length };
  }
  const ordered = line.match(/^(\s*)(\d{1,9})[.)] /);
  if (ordered) {
    const number = Number.parseInt(ordered[2], 10) + 1;
    return { lead: ordered[1], marker: `${number}. `, contentAt: ordered[0].length };
  }
  return null;
}

/**
 * Enter in the source editor: a list line continues itself (marker +
 * indentation, tasks reset to unchecked); a line that is ONLY its marker
 * exits the list instead. Everything else falls through to the native
 * newline (returns false).
 */
export function continueListOnEnter(ta: HTMLTextAreaElement): boolean {
  const value = ta.value;
  const lineStart = value.lastIndexOf('\n', ta.selectionStart - 1) + 1;
  const lineEnd = value.indexOf('\n', ta.selectionStart);
  const lineEndIndex = lineEnd === -1 ? value.length : lineEnd;
  const line = value.slice(lineStart, lineEndIndex);
  const marker = listMarkerAtLine(line);
  if (!marker) {
    return false;
  }
  const column = ta.selectionStart - lineStart;
  if (column < marker.contentAt) {
    return false; // the caret edits the marker itself — native behavior
  }
  const content = line.slice(marker.contentAt);
  if (content.trim() === '') {
    // Marker-only line — Enter lifts the list: clear it, stay at the end.
    const nextMarkerOnly = marker.lead;
    if (nextMarkerOnly === '') {
      // Pure deletion. execCommand('insertText', '') is NOT portable —
      // WebKit's empty insert eats the PRECEDING newline (the engine
      // pair quirk TEST-STRATEGY's probe pinned), so the lift deleted
      // the line break too and the list glued to the line above. The
      // 'delete' command removes exactly the selected range on every
      // engine, and it keeps native undo (setRangeText's fallback rides
      // when an engine refuses).
      deleteRange(ta, lineStart, lineEndIndex, lineStart);
    } else {
      applyEdit(ta, lineStart, lineEndIndex, nextMarkerOnly, lineStart + nextMarkerOnly.length);
    }
    autoContinuedMarker = null;
    return true;
  }
  const insertion = `\n${marker.lead}${marker.marker}`;
  // The selection is REPLACED by the continuation (native Enter's own
  // contract — the old empty-range insert left the selected words behind).
  const at = ta.selectionStart;
  applyEdit(ta, at, ta.selectionEnd, insertion, at + insertion.length);
  // Typora/Obsidian's grace note: if the user's very next input is their
  // OWN marker character, the auto one yields (typing stays literal).
  autoContinuedMarker = {
    lineFrom: at + 1,
    markerFrom: at + 1 + marker.lead.length,
    prefix: `${marker.lead}${marker.marker}`,
  };
  return true;
}

/** The auto-inserted continuation the next typed character may replace. */
let autoContinuedMarker: {
  lineFrom: number;
  markerFrom: number;
  prefix: string;
} | null = null;

/**
 * The continuation dedupe — the user's own typed marker wins. Typing the
 * character that STARTS a marker (“-”, “*”, “+”, a digit) immediately
 * after Enter just inserted one removes the AUTO marker first, so
 * “- item” + Enter + “- item two” types as “- item two”, never
 * “- - item two”. One-shot: the very next input either dedupes or
 * accepts the auto marker; anything else (navigation, other characters,
 * a second Enter) settles it as-is.
 */
export function dedupeTypedMarkerOverContinuation(
  ta: HTMLTextAreaElement,
  typed: string | null,
): boolean {
  const pending = autoContinuedMarker;
  if (!pending) {
    return false;
  }
  autoContinuedMarker = null;
  if (typed === null || typed.length !== 1) {
    return false;
  }
  const end = pending.lineFrom + pending.prefix.length;
  if (
    ta.selectionStart !== ta.selectionEnd ||
    ta.selectionStart !== end ||
    typed !== pending.prefix.trimStart().charAt(0) ||
    ta.value.slice(pending.lineFrom, end) !== pending.prefix
  ) {
    return false;
  }
  // The INDENTATION stays (a nested item keeps its level); only the
  // auto marker itself yields to the user's own.
  deleteRange(ta, pending.markerFrom, end, pending.markerFrom);
  return true;
}

/** Deletes [from, to) as one native undo step (applyEdit's deletion twin). */
function deleteRange(ta: HTMLTextAreaElement, from: number, to: number, selection: number): void {
  ta.focus();
  ta.setSelectionRange(from, to);
  try {
    if (!document.execCommand('delete')) {
      throw new Error('delete refused');
    }
  } catch {
    // setRangeText never fires input — the announce contract must hear it.
    ta.setRangeText('', from, to, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  ta.setSelectionRange(selection, selection);
}

// ---------------------------------------------------------------------------
// Blocks (code fences, tables, dividers)
// ---------------------------------------------------------------------------

/** Wraps the selection in a fenced code block (the language line included). */
export function wrapCodeBlock(ta: HTMLTextAreaElement): void {
  const value = ta.value;
  const from = ta.selectionStart;
  const to = ta.selectionEnd;
  const lineStart = value.lastIndexOf('\n', from - 1) + 1;
  const afterTo = value.indexOf('\n', to);
  const lineEnd = afterTo === -1 ? value.length : afterTo;

  // Already inside a fence (an odd count of fence lines above) — unwrap
  // the enclosing region: the fence lines go, the content stays.
  const enclosing = enclosingFence(ta);
  if (enclosing) {
    const at = enclosing.start;
    applyEdit(
      ta,
      enclosing.start,
      enclosing.end + 1,
      enclosing.content,
      at,
      at + enclosing.content.length,
    );
    return;
  }

  const selected = value.slice(from, to) || '';
  const needsLead = lineStart !== from ? '\n' : '';
  const restOfLine = value.slice(to, lineEnd);
  const needsTrail = restOfLine !== '' ? '\n' : '';
  const text = `${needsLead}\`\`\`\n${selected}\n\`\`\`${needsTrail}`;
  const caret = from + needsLead.length + 4 + (selected ? selected.length + 1 : 0);
  applyEdit(
    ta,
    from,
    to,
    text,
    Math.min(caret, from + text.length),
    Math.min(caret, from + text.length),
  );
}

interface FenceRegion {
  /** The whole fenced region: opening fence line through closing fence line. */
  start: number;
  end: number;
  /** The content between the fence lines (trailing newline trimmed). */
  content: string;
}

/** The fenced region around the caret, if the caret sits inside one. */
function enclosingFence(ta: HTMLTextAreaElement): FenceRegion | null {
  const value = ta.value;
  const caret = ta.selectionStart;
  const lines = value.split('\n');
  let offset = 0;
  let open: { lineStart: number; contentStart: number } | null = null;
  for (const line of lines) {
    const lineStart = offset;
    const lineEnd = offset + line.length;
    offset = lineEnd + 1;
    if (!/^```/.test(line)) {
      continue;
    }
    if (open) {
      // The closing fence — the caret between the fences means inside.
      if (caret > open.contentStart && caret < lineStart) {
        return {
          start: open.lineStart,
          end: lineEnd,
          content: value.slice(open.contentStart, lineStart).replace(/\n$/, ''),
        };
      }
      open = null;
    } else {
      open = { lineStart, contentStart: offset };
    }
  }
  return null;
}

/** Inserts a block (hr, table template) on its own lines at the caret. */
export function insertBlock(
  ta: HTMLTextAreaElement,
  block: string,
  selectOffset?: [number, number],
): void {
  const value = ta.value;
  const from = ta.selectionStart;
  const to = ta.selectionEnd;
  const atLineStart = from === 0 || value[from - 1] === '\n';
  const afterTo = value.indexOf('\n', to);
  const lineEnd = afterTo === -1 ? value.length : afterTo;
  const restOfLine = value.slice(to, lineEnd);
  // A block construct (fence, table, $$…$$) only PARSES after a blank
  // line — a single newline leaves it a lazy paragraph continuation that
  // renders as plain text. So the lead is a full blank line whenever any
  // content precedes the caret: mid-line carets split their line and the
  // tail keeps the user's text on the line after the block.
  const lineStart = value.lastIndexOf('\n', from - 1) + 1;
  const prevLineStart = lineStart > 0 ? value.lastIndexOf('\n', lineStart - 2) + 1 : 0;
  const contentBefore = atLineStart
    ? lineStart > 0 && value.slice(prevLineStart, lineStart - 1).trim() !== ''
    : value.slice(lineStart, from).trim() !== '';
  const lead = contentBefore ? '\n\n' : '';
  const trail = restOfLine !== '' ? '\n' : '';
  const text = lead + block + trail;
  const [selStart, selEnd] = selectOffset ?? [block.length, block.length];
  applyEdit(ta, from, to, text, from + lead.length + selStart, from + lead.length + selEnd);
}

/** The GitHub-shaped 2x3 table template (with the header row selected). */
export function tableTemplate(): string {
  return '| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n| | | |';
}

// ---------------------------------------------------------------------------
// Equations (the math bubble's Apply target)
// ---------------------------------------------------------------------------

/**
 * Selects the source span of an equation so the math bubble's Apply
 * REPLACES it — the preview's click-on-an-equation affordance has no caret
 * of its own to offer, so the old span becomes the selection. First
 * textual match wins (a note with the same equation twice edits the
 * first); false leaves the selection untouched.
 */
export function selectMathSource(
  ta: HTMLTextAreaElement,
  latex: string,
  kind: 'inline' | 'block',
): boolean {
  const candidates = kind === 'block' ? [`$$\n${latex}\n$$`, `$$${latex}$$`] : [`$${latex}$`];
  for (const candidate of candidates) {
    const at = ta.value.indexOf(candidate);
    if (at !== -1) {
      ta.setSelectionRange(at, at + candidate.length);
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

export interface SourceLink {
  start: number;
  end: number;
  text: string;
  href: string;
}

/** The [text](href) span at (or around) the caret, if any. */
export function linkAroundCaret(ta: HTMLTextAreaElement): SourceLink | null {
  const value = ta.value;
  const caret = ta.selectionStart;
  const pattern = /\[([^\]\n]*)\]\(([^)\s]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (caret >= start && caret <= end) {
      return { start, end, text: match[1], href: match[2] };
    }
  }
  return null;
}

/** True when the current selection sits INSIDE the span (a partial edit of
 *  it, not a wrap of text outside it). */
function selectionWithin(ta: HTMLTextAreaElement, start: number, end: number): boolean {
  return (
    ta.selectionStart >= start && ta.selectionEnd <= end && ta.selectionStart !== ta.selectionEnd
  );
}

/** Applies a link: wraps the selection, or rewrites the link under the caret. */
export function applyLink(ta: HTMLTextAreaElement, href: string, label?: string): void {
  const existing = linkAroundCaret(ta);
  const selectionText =
    ta.selectionStart !== ta.selectionEnd
      ? ta.value.slice(ta.selectionStart, ta.selectionEnd)
      : null;
  const target = label ?? selectionText;
  // An explicit label (the popover chip's Edit path) always renames; a
  // selection INSIDE the link is just where the user landed, not a
  // re-label — the label stays whole.
  if (
    existing &&
    label === undefined &&
    (!target || (selectionText !== null && selectionWithin(ta, existing.start, existing.end)))
  ) {
    // Retarget in place — the label stays WHOLE. A selection inside the
    // link is how the user landed here, not a re-label request: rebuilding
    // from the selected fragment used to silently delete the rest of the
    // label ("see [click here](url)" with 'here' selected became
    // "see [here](url)" — 'click ' was gone).
    const next = `[${existing.text}](${href})`;
    applyEdit(ta, existing.start, existing.end, next, existing.start, existing.start + next.length);
    return;
  }
  const text = target || 'link text';
  const link = `[${text}](${href})`;
  const from = existing ? existing.start : ta.selectionStart;
  const to = existing ? existing.end : ta.selectionEnd;
  applyEdit(ta, from, to, link, from + 1, from + 1 + text.length);
}

/** Strips the link under the caret to its text (the popover's Remove). */
export function removeLink(ta: HTMLTextAreaElement): boolean {
  const link = linkAroundCaret(ta);
  if (!link) {
    return false;
  }
  applyEdit(ta, link.start, link.end, link.text, link.start, link.start + link.text.length);
  return true;
}

// ---------------------------------------------------------------------------
// Clear formatting
// ---------------------------------------------------------------------------

/** Strips the inline markers around the selection + prefixes on its lines. */
export function clearFormatting(ta: HTMLTextAreaElement): void {
  // Inside a fenced code block, prefixes and markers are CONTENT — the
  // visual mode's clear never touches code blocks, and neither does this.
  // (Only the whole selection inside the fence skips; a fence boundary in
  // the selection is the user's own formatting to clear.)
  const state = sourceSelectionState(ta);
  if (!state.codeBlock) {
    toggleLinePrefix(ta, null);
  }
  for (const marker of ['**', '~~', '*', '`']) {
    // Unwrap when the markers hug the selection (just outside it).
    const value = ta.value;
    const from = ta.selectionStart;
    const to = ta.selectionEnd;
    const unwrapped = unwrapAt(value, from, to, marker);
    if (unwrapped) {
      replaceWhole(ta, unwrapped.value, unwrapped.selectionStart, unwrapped.selectionEnd);
      continue;
    }
    // Markers INSIDE the selection clear with it — the pair around the
    // selected words, or any pair the range happens to cover mid-line
    // (GitHub's clear strips every bold in the range, alignment or not).
    const selected = value.slice(from, to);
    if (selected.includes(marker)) {
      const stripped = selected.split(marker).join('');
      applyEdit(ta, from, to, stripped, from, from + stripped.length);
    }
  }
}

// ---------------------------------------------------------------------------
// The pressed-state read (the toolbar's honest face in source mode)
// ---------------------------------------------------------------------------

/** Reads the caret's/selection's state for the toolbar, from raw text. */
export function sourceSelectionState(ta: HTMLTextAreaElement): MarkdownSelectionState {
  const value = ta.value;
  const from = ta.selectionStart;
  const to = ta.selectionEnd;
  const lineStart = value.lastIndexOf('\n', from - 1) + 1;
  const lineEndRaw = value.indexOf('\n', to);
  const lineEnd = lineEndRaw === -1 ? value.length : lineEndRaw;
  const line = value.slice(lineStart, lineEnd);

  const wrapState = (marker: string): boolean => {
    if (from !== to) {
      const selected = value.slice(from, to);
      if (selected.startsWith(marker) && selected.endsWith(marker)) {
        return true;
      }
      return (
        value.slice(Math.max(0, from - marker.length), from) === marker &&
        value.slice(to, to + marker.length) === marker
      );
    }
    // Caret: markers immediately before AND after (…**|**…).
    return (
      value.slice(Math.max(0, from - marker.length), from) === marker &&
      value.slice(from, from + marker.length) === marker
    );
  };

  // The block states read the caret's line (a selection spanning lines
  // reports its first — the acting-on-block convention).
  const shape = listShapeOfLine(line);
  const headingMatch = line.match(HEADING_PREFIX);

  // codeBlock: an odd number of fence lines above the caret.
  const before = value.slice(0, lineStart);
  const fences = before.match(/^```/gm);
  const codeBlock = !!fences && fences.length % 2 === 1;

  const link = linkAroundCaret(ta);

  return {
    bold: wrapState('**'),
    italic: wrapState('*') && !wrapState('**'),
    strikethrough: wrapState('~~'),
    code: wrapState('`'),
    link: link !== null,
    linkHref: link?.href ?? null,
    heading: headingMatch ? headingMatch[2].length : null,
    blockquote: QUOTE_PREFIX.test(line),
    bulletList: shape === 'bullet',
    orderedList: shape === 'ordered',
    task: shape === 'task',
    codeBlock,
    math: null,
    image: false,
    inTable: line.trimStart().startsWith('|') && line.includes('|', line.indexOf('|') + 1),
  };
}

// ---------------------------------------------------------------------------

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
