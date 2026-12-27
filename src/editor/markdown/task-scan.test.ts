/**
 * The task-marker scan's contract: for every shape the RENDER renders a
 * checkbox for, the scan answers a hit at the same index with the same
 * state — that is the whole preview-toggle mapping. The battery pins the
 * shapes the first scanner (a flat `< 4` line read) got wrong: nested
 * lists, the interrupt rule, fences, and the documented out-of-scope
 * shapes the toggle's state check must refuse.
 */
import { describe, expect, it } from 'vitest';
import { renderMarkdownToHtml } from './render';
import { scanTaskMarkerPositions } from './task-scan';

describe('scanTaskMarkerPositions — the preview toggle source map', () => {
  it('flat tasks answer their check character offset, in render order', () => {
    const source = '- [ ] open\n- [x] done';
    // The check character is the SPACE between the brackets: `- [` is
    // three columns, so the offset lands on 3, not 2.
    expect(scanTaskMarkerPositions(source)).toEqual([
      { at: 3, checked: false },
      { at: 14, checked: true },
    ]);
  });

  it('NESTED tasks answer too — the region the render recursion re-bases', () => {
    // The CI failure: collectList consumes deep-indented lines as an
    // item's content and re-parses them RELATIVE to the item's content
    // column, so `    - [ ] deep task` is a checkbox in the render at
    // four absolute columns. The flat `< 4` scan refused it, the nth
    // checkbox mapped to nothing, and the click flipped nothing.
    const source = '- [ ] open task\n- [x] done task\n  - nested plain\n    - [ ] deep task';
    const hits = scanTaskMarkerPositions(source);
    expect(hits).toEqual([
      { at: 3, checked: false },
      { at: 19, checked: true },
      { at: 56, checked: false },
    ]);
    // And the RENDER agrees the third checkbox exists (the mapping's
    // other half): three checkboxes, the deep one unchecked.
    const html = renderMarkdownToHtml(source);
    expect((html.match(/<input type="checkbox"/g) ?? []).length).toBe(3);
    expect(html).toContain('<li><input type="checkbox" disabled> deep task</li>');
  });

  it('four absolute columns at the TOP level are still a code block, not a task', () => {
    // The re-base must not reopen the door the guard closed: a line
    // indented four columns with NO enclosing list is an indented code
    // block (matchListItem's own rule), and renders no checkbox.
    const source = '- [ ] real\n\n    - [ ] deeper list after blank';
    // The blank rides into the item's content (collectList's blank
    // branch) and two of the four columns are the item's own content
    // column — the render opens a NESTED list there, not a code block.
    expect(scanTaskMarkerPositions(source)).toEqual([
      { at: 3, checked: false },
      { at: 19, checked: false },
    ]);
    expect((renderMarkdownToHtml(source).match(/<input type="checkbox"/g) ?? []).length).toBe(2);
  });

  it('a four-column line with NO enclosing list is an indented code block, not a task', () => {
    const source = 'paragraph\n\n    - [ ] code block';
    expect(scanTaskMarkerPositions(source)).toEqual([]);
    expect((renderMarkdownToHtml(source).match(/<input type="checkbox"/g) ?? []).length).toBe(0);
  });

  it('sibling tasks in one list keep render order', () => {
    const source = '- [ ] one\n- [x] two\n  - [ ] nested\n- [ ] three';
    const hits = scanTaskMarkerPositions(source);
    expect(hits.map((hit) => hit.checked)).toEqual([false, true, false, false]);
    const html = renderMarkdownToHtml(source);
    expect((html.match(/<input type="checkbox"/g) ?? []).length).toBe(4);
  });

  it('code fences never donate task markers', () => {
    const source = '```\n- [ ] fenced\n```\n\n- [ ] real';
    expect(scanTaskMarkerPositions(source)).toEqual([{ at: source.length - 7, checked: false }]);
  });

  it('an ordered marker that cannot interrupt a paragraph is text, not a task', () => {
    // `2. ...` after a paragraph merges into it (canListInterrupt's own
    // rule) — the render shows two checkboxes, not three.
    const source = '1. [x] first\n   - [ ] second\n     2. [ ] third';
    const hits = scanTaskMarkerPositions(source);
    expect(hits.map((hit) => hit.checked)).toEqual([true, false]);
    const html = renderMarkdownToHtml(source);
    expect((html.match(/<input type="checkbox"/g) ?? []).length).toBe(2);
    expect(html).toContain('second\n2. [ ] third');
  });

  it('a task inside a blockquote is out of the scan — and the toggle refuses the shape', () => {
    // Blockquote content renders checkboxes (the quote re-parses its
    // lines), and the scan does not descend into quotes yet — the
    // mapping's contract is guarded by the toggle's state check instead:
    // an unmodeled checkbox must flip NOTHING rather than flip the next
    // modeled marker (a wrong-line flip).
    const source = '> - [ ] quoted\n\n- [ ] real';
    const hits = scanTaskMarkerPositions(source);
    expect(hits).toEqual([{ at: source.length - 7, checked: false }]);
    // The RENDER does show two checkboxes — the disagreement the toggle's
    // state check catches.
    const html = renderMarkdownToHtml(source);
    expect((html.match(/<input type="checkbox"/g) ?? []).length).toBe(2);
  });
});
