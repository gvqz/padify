import { describe, expect, it } from 'vitest';
import {
  boundaryToStream,
  captureOffsets,
  ordered,
  placeCaretAtSpot,
  placeRange,
  spotAtStream,
  streamLengthOf,
} from './selection';

/**
 * The coordinate system: offsets captured on one tree place on another
 * tree with the same structure — the property the whole engine pipeline
 * (capture on the surface, operate on the model, restore on the repainted
 * surface) stands on.
 */

function surfaceOf(html: string): HTMLElement {
  const element = document.createElement('div');
  element.innerHTML = html;
  document.body.append(element);
  return element;
}

function caretSpot(
  element: HTMLElement,
  at: number,
  withinMarker = false,
  side?: 'table-tail' | 'following-line',
): { container: Node; offset: number } {
  const spot = spotAtStream(element, at, withinMarker, side);
  if (!spot) {
    throw new Error(`no spot at ${at}`);
  }
  return {
    container: spot.kind === 'text' ? spot.node : spot.node,
    offset: spot.kind === 'text' ? spot.raw : spot.childIndex,
  };
}

describe('boundary → stream offsets', () => {
  it('counts plain text at the root', () => {
    const element = surfaceOf('hello world');
    const text = element.firstChild as Text;
    expect(boundaryToStream(element, text, 0)).toBe(0);
    expect(boundaryToStream(element, text, 5)).toBe(5);
    expect(boundaryToStream(element, text, 11)).toBe(11);
    expect(boundaryToStream(element, element, 1)).toBe(11); // end of content
    element.remove();
  });

  it('skips math shells, voice cards, and zero-width markers', () => {
    const element = surfaceOf(
      'ab<span class="padify-math" data-latex="x">KaTeX rendered text</span>cd' +
        '<figure class="padify-voice"><audio src="padify-att:att-0123456789abcdef01234567">fallback</audio>' +
        '<span class="padify-voice-time">0:00 / 0:42</span>' +
        '<span class="padify-voice-transcribe">Transcribe</span></figure>' +
        '<span style="font-size: 24px">\u200B</span>ef',
    );
    expect(streamLengthOf(element)).toBe(6); // ab cd ef — no shells, no voice chrome, no marker
    const ef = element.lastChild as Text;
    expect(boundaryToStream(element, ef, 0)).toBe(4);
    const cd = element.childNodes[2] as Text; // 'cd'
    expect(boundaryToStream(element, cd, 0)).toBe(2);
    const marker = element.querySelector('span[style]')!.firstChild as Text;
    expect(boundaryToStream(element, marker, 1)).toBe(4); // after 'cd', marker contributes 0
    element.remove();
  });

  it('maps offsets across inline marks and nested blocks', () => {
    const element = surfaceOf('<b>bold</b> plain <div>block</div>');
    const plain = element.childNodes[1] as Text;
    expect(boundaryToStream(element, plain, 0)).toBe(4);
    const blockText = element.querySelector('div')!.firstChild as Text;
    expect(boundaryToStream(element, blockText, 2)).toBe(13); // 4 'bold' + 7 ' plain ' + 2
    element.remove();
  });
});

describe('stream → spot placements', () => {
  it('lands inside text nodes and on element boundaries', () => {
    const element = surfaceOf('hello <b>big</b> world');
    const inHello = caretSpot(element, 3);
    expect(inHello.container).toBe(element.firstChild);
    expect(inHello.offset).toBe(3);

    // The boundary at the b's END resolves INSIDE the mark, at its text
    // tail (the earlier run — the convention the legacy engine restored
    // by; typing there continues the mark).
    const afterBig = caretSpot(element, 9);
    expect((afterBig.container as Text).nodeValue).toBe('big');
    expect(afterBig.offset).toBe(3);
    element.remove();
  });

  it('resolves the end of content onto the trailing text', () => {
    const element = surfaceOf('hello <b>big</b> tail');
    const end = caretSpot(element, streamLengthOf(element));
    expect((end.container as Text).nodeValue).toBe(' tail');
    expect(end.offset).toBe(5);
    element.remove();
  });

  it('resolves inside an empty block at its start', () => {
    const element = surfaceOf('<div>first</div><div><br></div>');
    const emptyLine = caretSpot(element, 5);
    expect(emptyLine.container).toBe(element.querySelectorAll('div')[1]);
    expect(emptyLine.offset).toBe(0);
    element.remove();
  });

  it('lands inside a marker run past the zero-width character when asked', () => {
    const element = surfaceOf('ab<span style="font-size: 24px">\u200B</span>cd');
    const inside = caretSpot(element, 2, true);
    expect((inside.container as Text).nodeValue).toBe('\u200B');
    expect(inside.offset).toBe(1);
    // Without the flag the same offset continues the previous run.
    const outside = caretSpot(element, 2);
    expect((outside.container as Text).nodeValue).toBe('ab');
    expect(outside.offset).toBe(2);
    element.remove();
  });

  it('lands before an inline atom, never inside it', () => {
    const element = surfaceOf('x<span class="padify-math" data-latex="a"></span>y');
    const atBoundary = caretSpot(element, 1);
    // The position after 'x', before the shell — expressed as the tail of
    // the 'x' text node; never inside the atom itself.
    expect((atBoundary.container as Text).nodeValue).toBe('x');
    expect(atBoundary.offset).toBe(1);
    expect(element.querySelector('.padify-math')!.contains(atBoundary.container)).toBe(false);
    element.remove();
  });

  it('never places the caret inside a voice card figure', () => {
    const element = surfaceOf(
      'x<figure class="padify-voice"><audio src="padify-att:att-0123456789abcdef01234567"></audio><span class="padify-voice-transcribe">Transcribe</span></figure>y',
    );
    const atBoundary = caretSpot(element, 1);
    expect((atBoundary.container as Text).nodeValue).toBe('x');
    expect(atBoundary.offset).toBe(1);
    expect(element.querySelector('.padify-voice')!.contains(atBoundary.container)).toBe(false);
    element.remove();
  });

  it('an empty surface resolves to (root, 0)', () => {
    const element = surfaceOf('');
    const start = caretSpot(element, 0);
    expect(start.container).toBe(element);
    expect(start.offset).toBe(0);
    element.remove();
  });
});

describe('the line under an atom block', () => {
  // A table (or a rule) contributes zero stream when its cells are
  // empty — its boundary and the line after it then share one offset.
  // The spot must resolve to the LINE (the caret-holding sibling), not
  // to the boundary before the atom, or every block gesture on that
  // line silently no-ops. Regression: the empty paragraph a fresh table
  // ships with was unreachable by headings/quote/code/list/align.

  it('an empty line under an empty-cell table resolves into that line', () => {
    const element = surfaceOf(
      '<table><tbody><tr><td></td><td></td></tr><tr><td></td><td></td></tr></tbody></table><div><br></div>',
    );
    const line = caretSpot(element, 0);
    expect(line.container).toBe(element.querySelectorAll('div')[0]);
    expect(line.offset).toBe(0);
    element.remove();
  });

  it('the caret at the start of text after an empty table lands in the text', () => {
    const element = surfaceOf('<table><tbody><tr><td></td></tr></tbody></table><div>abc</div>');
    const start = caretSpot(element, 0);
    expect((start.container as Text).nodeValue).toBe('abc');
    expect(start.offset).toBe(0);
    element.remove();
  });

  it('the line after a rule resolves onto the line, not before the rule', () => {
    const element = surfaceOf('<hr><div>abc</div>');
    const start = caretSpot(element, 0);
    expect((start.container as Text).nodeValue).toBe('abc');
    expect(start.offset).toBe(0);
    element.remove();
  });

  it('a caret at the end of text before a table stays on the text', () => {
    const element = surfaceOf('<div>abc</div><table><tbody><tr><td></td></tr></tbody></table>');
    const end = caretSpot(element, 3);
    expect((end.container as Text).nodeValue).toBe('abc');
    expect(end.offset).toBe(3);
    element.remove();
  });

  it('an atom block alone still resolves to the boundary before it', () => {
    const element = surfaceOf('<hr>');
    const start = caretSpot(element, 0);
    expect(start.container).toBe(element);
    expect(start.offset).toBe(0);
    element.remove();
  });
});

describe('the boundary under a non-empty table (#181)', () => {
  // A table with text in its cells ends its stream exactly where the
  // following block begins it — one offset, two possible lines. The
  // default reads as the LINE UNDER the table (a table's tail lives
  // inside a cell, a different visual line); a capture that saw the
  // caret in the cell's tail records 'table-tail' and the restore
  // honors it.
  const tableNote = () =>
    surfaceOf('<table><tbody><tr><td>cell</td></tr></tbody></table><div>after</div>');

  it('the line under a table claims the boundary by default', () => {
    const element = tableNote();
    const spot = caretSpot(element, 4); // table end == 'after' start
    expect((spot.container as Text).nodeValue).toBe('after');
    expect(spot.offset).toBe(0);
    element.remove();
  });

  it("the 'table-tail' side restores into the last cell's tail", () => {
    const element = tableNote();
    const spot = caretSpot(element, 4, false, 'table-tail');
    expect((spot.container as Text).nodeValue).toBe('cell');
    expect(spot.offset).toBe(4);
    element.remove();
  });

  it('a capture records which line the caret sat on', () => {
    const element = tableNote();
    const selection = window.getSelection();

    // Caret in the last cell's tail.
    const cellText = element.querySelector('td')!.firstChild as Text;
    const range = document.createRange();
    range.setStart(cellText, 4);
    range.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(range);
    expect(captureOffsets(element)).toMatchObject({
      anchor: 4,
      focus: 4,
      focusSide: 'table-tail',
    });

    // Caret at the start of the line under the table.
    const afterText = element.querySelector('div')!.firstChild as Text;
    range.setStart(afterText, 0);
    range.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(range);
    expect(captureOffsets(element)).toMatchObject({
      anchor: 4,
      focus: 4,
      focusSide: 'following-line',
    });

    // Mid-text: no side to record.
    range.setStart(afterText, 2);
    range.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(range);
    expect(captureOffsets(element)).toEqual({ anchor: 6, focus: 6 });
    element.remove();
  });

  it('the round-trip keeps the caret on the line it was captured on', () => {
    const element = tableNote();
    const selection = window.getSelection();
    const afterText = element.querySelector('div')!.firstChild as Text;
    const range = document.createRange();
    range.setStart(afterText, 0);
    range.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const captured = captureOffsets(element)!;

    const rebuilt = tableNote(); // fresh tree, same structure
    placeCaretAtSpot(rebuilt, spotAtStream(rebuilt, captured.focus, false, captured.focusSide));
    const restored = window.getSelection()!;
    expect(restored.getRangeAt(0).startContainer).toBe(rebuilt.querySelector('div')!.firstChild);
    expect(restored.getRangeAt(0).startOffset).toBe(0);
    element.remove();
    rebuilt.remove();
  });

  it('a table followed by a table: the boundary is the second table\u2019s first cell', () => {
    const element = surfaceOf(
      '<table><tbody><tr><td>ab</td></tr></tbody></table><table><tbody><tr><td>cd</td></tr></tbody></table>',
    );
    const spot = caretSpot(element, 2);
    expect((spot.container as Text).nodeValue).toBe('cd');
    expect(spot.offset).toBe(0);
    const tail = caretSpot(element, 2, false, 'table-tail');
    expect((tail.container as Text).nodeValue).toBe('ab');
    expect(tail.offset).toBe(2);
    element.remove();
  });

  it('a table that ends the note keeps its cell tail', () => {
    const element = surfaceOf(
      '<div>lead</div><table><tbody><tr><td>cell</td></tr></tbody></table>',
    );
    const spot = caretSpot(element, 9); // no line under the table
    expect((spot.container as Text).nodeValue).toBe('cell');
    expect(spot.offset).toBe(4);
    element.remove();
  });

  it('the end of text before a table still stays on the text', () => {
    const element = surfaceOf('<div>ab</div><table><tbody><tr><td>cd</td></tr></tbody></table>');
    const spot = caretSpot(element, 2);
    expect((spot.container as Text).nodeValue).toBe('ab');
    expect(spot.offset).toBe(2);
    element.remove();
  });
});

describe('capture and place on the live selection', () => {
  it('round-trips a selection through offsets onto a rebuilt tree', () => {
    const element = surfaceOf('one <b>two</b> three');
    const selection = window.getSelection();
    const range = document.createRange();
    const boldText = element.querySelector('b')!.firstChild as Text;
    range.setStart(boldText, 0);
    range.setEnd(element.lastChild!, 2); // ' t' of ' three'
    selection?.removeAllRanges();
    selection?.addRange(range);

    const captured = captureOffsets(element);
    expect(captured).toEqual({ anchor: 4, focus: 9 });

    // Same structure, fresh tree: the offsets place identically.
    const rebuilt = surfaceOf('one <b>two</b> three');
    expect(placeRange(rebuilt, captured!.anchor, captured!.focus)).toBe(true);
    const placed = window.getSelection();
    expect(placed?.toString()).toBe('two t');

    const spotBack = spotAtStream(rebuilt, captured!.anchor);
    placeCaretAtSpot(rebuilt, spotBack);
    expect(window.getSelection()!.getRangeAt(0).startContainer).toBe(
      rebuilt.querySelector('b')!.firstChild,
    );
    element.remove();
    rebuilt.remove();
  });

  it('ordered sorts a backwards selection without losing direction info', () => {
    expect(ordered({ anchor: 9, focus: 3 })).toEqual([3, 9]);
  });
});
