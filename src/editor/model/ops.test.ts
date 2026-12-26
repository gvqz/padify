import { describe, expect, it } from 'vitest';
import { parse, serialize } from './document';
import {
  applyBlockTag,
  applyPendingMarksOp,
  clearInlineStyle,
  deleteCoveredRange,
  flipChecklistItem,
  insertPlainText,
  nestListItem,
  plantLink,
  plantMath,
  plantRule,
  plantStyledCaret,
  plantTable,
  plantVoiceCard,
  blockIsTextuallyBlank,
  removeInlineFormatting,
  replaceBeforeCaretOp,
  retargetAnchorAt,
  runTableActionAt,
  setBlockStyleProp,
  setInlineStyle,
  shiftBareStreamTabs,
  shiftBlockIndent,
  splitScriptChain,
  toggleListKind,
  toggleMark,
  uncheckEmptyItems,
  unnestListItem,
  unwrapLinkAt,
  wrapLink,
} from './ops';

/**
 * The typed operations, one block per family: parse a model, run the
 * operation over a hand-built coverage, assert the serialized tree. No
 * surface, no port, no browser — the operation layer is pure.
 */

function modelOf(html: string): HTMLElement {
  return parse(html);
}

function out(model: HTMLElement): string {
  return serialize(model);
}

describe('toggleMark', () => {
  it('wraps the uncovered runs, unwraps on the second press', () => {
    const model = modelOf('hello plain world');
    expect(toggleMark(model, [6, 11], 'b').changed).toBe(true);
    expect(out(model)).toBe('hello <b>plain</b> world');

    const again = toggleMark(model, [6, 11], 'b');
    expect(again.changed).toBe(true);
    expect(again.intent).toEqual({ range: [6, 11] });
    expect(out(model)).toBe('hello plain world');
  });

  it('toggles off across nested wrappers in one press', () => {
    const model = modelOf('ab<sup>X<sup>Y</sup>u</sup>cd');
    // Covers X and Y — both wrapped (outer and inner); one press unwraps
    // every level, outermost first.
    expect(toggleMark(model, [2, 4], 'sup').changed).toBe(true);
    expect(out(model)).toBe('abXYucd');
  });

  it('cross-block coverage wraps per run', () => {
    const model = modelOf('<div>aa</div><div>bb</div>');
    toggleMark(model, [0, 4], 'b');
    expect(out(model)).toBe('<div><b>aa</b></div><div><b>bb</b></div>');
  });

  it('reads the whole format family — <strong> toggles OFF under the b press (COR-4)', () => {
    // Markdown-imported bold stores as <strong>; the exact-tag comparison
    // read it as unbolded text, took the ON path, and nested
    // <strong><b>text</b></strong> while the toolbar showed Bold active.
    // The family list (the same one queryFormat and the pending-marks
    // path use) makes one spelling toggle the other off.
    const strong = modelOf('ab<strong>bold text</strong>cd');
    expect(toggleMark(strong, [2, 11], 'b', ['b', 'strong']).changed).toBe(true);
    expect(out(strong)).toBe('abbold textcd');

    // And the family ON path still emits the canonical spelling.
    const plain = modelOf('plain text');
    expect(toggleMark(plain, [0, 5], 'b', ['b', 'strong']).changed).toBe(true);
    expect(out(plain)).toBe('<b>plain</b> text');

    // em answers the italic family; del answers the strike family.
    const em = modelOf('ab<em>soft</em>cd');
    expect(toggleMark(em, [2, 6], 'i', ['i', 'em']).changed).toBe(true);
    expect(out(em)).toBe('absoftcd');

    const del = modelOf('ab<del>gone</del>cd');
    expect(toggleMark(del, [2, 6], 'strike', ['s', 'strike', 'del']).changed).toBe(true);
    expect(out(del)).toBe('abgonecd');
  });
});

describe('inline styles', () => {
  it("merges into the covered run's parent span", () => {
    const model = modelOf('<span style="font-size: 24px">Styled line</span>');
    setInlineStyle(model, [0, 11], 'color', '#4285f4');
    expect(out(model)).toBe('<span style="color: #4285f4; font-size: 24px">Styled line</span>');
  });

  it('clearing a declaration unwraps emptied spans entirely', () => {
    const model = modelOf('x<span style="background-color: #d0ebff">glow</span>y');
    clearInlineStyle(model, [0, 7], 'background-color');
    expect(out(model)).toBe('xglowy');
  });

  it('plantStyledCaret drops a zero-width run at the caret', () => {
    const model = modelOf('before');
    const result = plantStyledCaret(model, 6, { 'font-size': '24px' });
    expect(result.changed).toBe(true);
    expect(out(model)).toBe('before<span style="font-size: 24px">\u200B</span>');
  });

  it('removeInlineFormatting strips marks and styled spans, keeps links', () => {
    const model = modelOf(
      '<b>bold</b> and <a href="https://example.test">a link</a> <span style="color: #ff0000">red</span>',
    );
    removeInlineFormatting(model, [0, 26]);
    expect(out(model)).toBe('bold and <a href="https://example.test">a link</a> red');
  });
});

describe('blocks', () => {
  it('applyBlockTag rewrites the covered block, root text materializes', () => {
    const model = modelOf('big title');
    applyBlockTag(model, [0, 9], 'h1');
    expect(out(model)).toBe('<h1>big title</h1>');

    const back = modelOf('<h1>big title</h1>');
    applyBlockTag(back, [0, 9], 'p');
    expect(out(back)).toBe('<p>big title</p>');
  });

  it('setBlockStyleProp materializes root text into a styled div', () => {
    const model = modelOf('Styled line');
    setBlockStyleProp(model, [0, 11], 'text-align', 'center');
    expect(out(model)).toBe('<div style="text-align: center">Styled line</div>');
  });

  it('shiftBlockIndent steps the margin and clamps at zero and the cap', () => {
    const model = modelOf('indented paragraph');
    shiftBlockIndent(model, [0, 18], 1);
    expect(out(model)).toBe('<div style="margin-left: 40px">indented paragraph</div>');
    shiftBlockIndent(model, [0, 18], 1);
    expect(out(model)).toBe('<div style="margin-left: 80px">indented paragraph</div>');
    shiftBlockIndent(model, [0, 18], -1);
    shiftBlockIndent(model, [0, 18], -1);
    expect(out(model)).toBe('<div>indented paragraph</div>');
    shiftBlockIndent(model, [0, 18], -1);
    expect(out(model)).toBe('<div>indented paragraph</div>'); // never negative
  });

  it('block formats address the empty line under an empty-cell table', () => {
    // The stored table shape ships with a trailing empty line — the caret
    // lands there when the user clicks below the table. Every block
    // gesture must reach that line (its spot shares the table's boundary
    // offset when the cells are empty) — and never touch the table.
    const table =
      '<table><tbody><tr><td></td><td></td></tr><tr><td></td><td></td></tr></tbody></table>';
    const model = modelOf(`${table}<div><br></div>`);
    expect(applyBlockTag(model, [0, 0], 'pre').changed).toBe(true);
    expect(model.querySelector('pre')).not.toBeNull();
    expect(model.querySelector('table')).not.toBeNull();
    expect(model.querySelector('pre')!.contains(model.querySelector('table'))).toBe(false);
    expect(model.querySelector('table')!.contains(model.querySelector('pre'))).toBe(false);
  });

  it('the line under a table takes headings and lists too', () => {
    const table = '<table><tbody><tr><td></td></tr></tbody></table>';

    const heading = modelOf(`${table}<div><br></div>`);
    applyBlockTag(heading, [0, 0], 'h2');
    expect(heading.querySelector('h2')).not.toBeNull();
    expect(heading.querySelector('table')).not.toBeNull();

    const list = modelOf(`${table}<div><br></div>`);
    toggleListKind(list, [0, 0], 'ul');
    expect(list.querySelector('ul')).not.toBeNull();
    expect(list.querySelector('table')).not.toBeNull();
  });
});

describe('lists and checklists', () => {
  it('wrap: root text becomes a checklist with the unchecked default', () => {
    const model = modelOf('milk');
    toggleListKind(model, [0, 4], 'checklist');
    expect(out(model)).toBe(
      '<ul data-rich-checklist="true"><li data-checked="false">milk</li></ul>',
    );
  });

  it('conversion: a checklist becomes bullets without dying, then numbers', () => {
    const model = modelOf('<ul data-rich-checklist="true"><li data-checked="true">done</li></ul>');
    toggleListKind(model, [0, 4], 'ul');
    expect(out(model)).toBe('<ul><li>done</li></ul>');
    toggleListKind(model, [0, 4], 'ol');
    expect(out(model)).toBe('<ol><li>done</li></ol>');
  });

  it('numbered -> checklist converts in place, on the list that lives in the model', () => {
    const model = modelOf('<ol start="3"><li>late one</li><li>late two</li></ol>');
    toggleListKind(model, [0, 6], 'checklist');
    // The OL branch detaches `current` when the UL replaces it — the
    // attribute and the per-item unchecked default must land on the
    // replacement, not on the detached node (where they were no-ops and
    // the items rendered stateless).
    expect(out(model)).toBe(
      '<ul data-rich-checklist="true"><li data-checked="false">late one</li><li data-checked="false">late two</li></ul>',
    );
  });

  it('checklist OFF lifts items out as paragraphs', () => {
    const model = modelOf(
      '<ul data-rich-checklist="true"><li data-checked="false">a</li><li data-checked="false">b</li></ul>',
    );
    toggleListKind(model, [0, 2], 'checklist');
    expect(out(model)).toBe('<div>a</div><div>b</div>');
  });

  it('flipChecklistItem toggles by (list, item) indices', () => {
    const model = modelOf(
      '<ul data-rich-checklist="true"><li data-checked="false">a</li><li data-checked="false">b</li></ul>',
    );
    flipChecklistItem(model, 0, 1);
    expect(out(model)).toContain('<li data-checked="true">b</li>');
    expect(out(model)).toContain('<li data-checked="false">a</li>');
  });

  it("nest and unnest move the caret's item", () => {
    const model = modelOf('<ul><li>one</li><li>two</li><li>three</li></ul>');
    nestListItem(model, 5); // caret in "two"
    expect(out(model)).toBe('<ul><li>one<ul><li>two</li></ul></li><li>three</li></ul>');
    unnestListItem(model, 5);
    expect(out(model)).toBe('<ul><li>one</li><li>two</li><li>three</li></ul>');
  });

  it('uncheckEmptyItem only touches an empty checked item in a checklist', () => {
    const model = modelOf(
      '<ul data-rich-checklist="true"><li data-checked="true">\u200B</li></ul>',
    );
    uncheckEmptyItems(model);
    expect(out(model)).toContain('data-checked="false"');

    const plain = modelOf('<ul><li data-checked="true"></li></ul>');
    uncheckEmptyItems(plain);
    expect(out(plain)).toContain('data-checked="true"'); // not a checklist — untouched
  });
});

describe('links and math', () => {
  it('wrapLink retargets anchors already covering a segment', () => {
    const model = modelOf('read <a href="https://old.test">this</a> please');
    wrapLink(model, [5, 8], 'https://new.test');
    expect(out(model)).toBe('read <a href="https://new.test">this</a> please');
  });

  it('plantLink drops the href itself as linked text', () => {
    const model = modelOf('see ');
    plantLink(model, 4, 'https://example.test/manual');
    expect(out(model)).toBe(
      'see <a href="https://example.test/manual">https://example.test/manual</a>',
    );
  });

  it('unwrapLinkAt and retargetAnchorAt address the anchor at the caret', () => {
    const model = modelOf('go <a href="https://a.test">there</a> now');
    retargetAnchorAt(model, 4, 'https://b.test');
    expect(out(model)).toContain('href="https://b.test"');
    unwrapLinkAt(model, 4);
    expect(out(model)).toBe('go there now');
  });

  it('plantMath drops an empty shell at the caret', () => {
    const model = modelOf('Euler said ');
    plantMath(model, 11, 'e^{i\\pi} + 1 = 0');
    expect(out(model)).toBe(
      'Euler said <span class="padify-math" data-latex="e^{i\\pi} + 1 = 0"></span>',
    );
  });
});

describe('tables', () => {
  it('plantTable splices a rows×cols table at the caret', () => {
    const model = modelOf('');
    plantTable(model, 0, 2, 3);
    expect(out(model)).toBe(
      '<table><tbody><tr><td></td><td></td><td></td></tr><tr><td></td><td></td><td></td></tr></tbody></table><div><br></div>',
    );
    expect(model.querySelectorAll('tr').length).toBe(2);
    expect(model.querySelectorAll('td').length).toBe(6);
  });

  it('plantTable from inside a list item escapes the list (ul followed by div)', () => {
    const model = modelOf(
      '<ul data-rich-checklist="true"><li data-checked="false">groceries</li></ul>',
    );
    plantTable(model, 9, 2, 1); // caret at the end of the item
    const painted = model;
    const ul = painted.querySelector('ul')!;
    expect(ul.nextElementSibling?.tagName).toBe('DIV'); // the pin the e2e makes
    expect(painted.querySelector('li table')).toBeNull(); // never nested in the item
  });

  it('runTableAction inserts and deletes rows and columns', () => {
    const model = modelOf(
      '<table><tbody><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></tbody></table>',
    );
    const table = model.querySelector('table') as HTMLTableElement;
    const cell = table.querySelector('td') as HTMLTableCellElement;
    runTableActionAt(model, table, cell, 'col-right');
    expect(out(model)).toBe(
      '<table><tbody><tr><td>a</td><td></td><td>b</td></tr><tr><td>c</td><td></td><td>d</td></tr></tbody></table>',
    );
    runTableActionAt(model, table, cell, 'row-below');
    expect(model.querySelectorAll('tr').length).toBe(3);
    runTableActionAt(model, table, cell, 'table-delete');
    expect(out(model)).toBe('');
  });

  it('plantRule inserts a divider and a trailing paragraph at the end', () => {
    const model = modelOf('text end');
    plantRule(model, 8);
    const markup = out(model);
    expect(markup).toContain('<hr>');
    expect(markup.endsWith('<div><br></div>')).toBe(true);
  });

  it('plantRule from inside a list escapes it', () => {
    const model = modelOf('<ul><li>item</li></ul>');
    plantRule(model, 4);
    expect(model.querySelector('li hr')).toBeNull();
    expect(out(model)).toContain('<hr>');
  });
});

describe('scripts', () => {
  it('splitScriptChain splits nested wrappers at the caret with a guard', () => {
    const model = modelOf('ab<sup>X<sup>Y</sup>u</sup>cd');
    // Caret between Y and u — after Y, before the outer's 'u': the e2e
    // seed position (a0 b1 X2 Y3 — the caret at Y's end, offset 4).
    const result = splitScriptChain(model, 4, 'sup', null);
    expect(result.changed).toBe(true);
    const markup = out(model);
    // A guard carries the caret out of every level; the scripted ink keeps
    // its runs (X in the outer, Y in the inner); the sup count is 2.
    expect(markup).toContain('\u200B');
    expect(markup).toContain('<sup>Y</sup>');
    expect(markup).toContain('X');
    expect(model.querySelectorAll('sup').length).toBe(2);
  });
});

describe('insertPlainText', () => {
  it('inserts at the caret and replaces a coverage', () => {
    const model = modelOf('hello ');
    const result = insertPlainText(model, [6, 6], 'world');
    expect(result.changed).toBe(true);
    expect(out(model)).toBe('hello world');
    expect(result.intent).toEqual({
      spot: { kind: 'text', node: model.lastChild as Text, raw: 5 },
    });

    insertPlainText(model, [0, 5], 'goodbye');
    expect(out(model)).toBe('goodbye world');
  });
});

describe('the ranged-selection boundary round (issues #61, #62)', () => {
  it('a heading applied from a line-2 start never formats line 1', () => {
    const model = modelOf('<div>AAA</div><div>BBB</div><div>CCC</div>');
    expect(applyBlockTag(model, [3, 9], 'h1').changed).toBe(true);
    expect(out(model)).toBe('<div>AAA</div><h1>BBB</h1><h1>CCC</h1>');
  });

  it('a triple-click of line 2 turns line 2 only into a list', () => {
    const model = modelOf('<div>AAA</div><div>BBB</div>');
    expect(toggleListKind(model, [3, 6], 'ul').changed).toBe(true);
    expect(out(model)).toBe('<div>AAA</div><ul><li>BBB</li></ul>');
  });

  it('a selection from a root-text boundary covers the FOLLOWING block only', () => {
    const model = modelOf('intro text<div>line</div>');
    expect(applyBlockTag(model, [10, 14], 'h1').changed).toBe(true);
    expect(out(model)).toBe('intro text<h1>line</h1>');
  });

  it('a selection rooted INSIDE root text still materializes its whole run', () => {
    const model = modelOf('intro text<div>line</div>');
    expect(applyBlockTag(model, [2, 14], 'h1').changed).toBe(true);
    expect(out(model)).toBe('<h1>intro text</h1><h1>line</h1>');
  });

  it('the checklist button converts a bullet list IN PLACE (issue #61)', () => {
    const model = modelOf('<ul><li>alpha</li><li>beta</li></ul><div>tail</div>');
    expect(toggleListKind(model, [2, 2], 'checklist').changed).toBe(true);
    expect(out(model)).toBe(
      '<ul data-rich-checklist="true"><li data-checked="false">alpha</li><li data-checked="false">beta</li></ul><div>tail</div>',
    );
  });

  it('the checklist button inside a table cell is a clean no-op (no stray list at the end)', () => {
    const model = modelOf('<table><tbody><tr><td>cell</td></tr></tbody></table>');
    expect(toggleListKind(model, [1, 1], 'checklist').changed).toBe(false);
    expect(out(model)).toBe('<table><tbody><tr><td>cell</td></tr></tbody></table>');
  });
});

describe('classic-note model ops hardening', () => {
  it('toggleMark and removeInlineFormatting preserve uncovered prefixes and suffixes', () => {
    const m1 = modelOf('<b>hello world</b>');
    expect(toggleMark(m1, [6, 11], 'b').changed).toBe(true);
    expect(out(m1)).toBe('<b>hello </b>world');

    const m2 = modelOf('<b><i>hello world</i></b>');
    expect(removeInlineFormatting(m2, [6, 11]).changed).toBe(true);
    expect(out(m2)).toBe('<b><i>hello </i></b>world');
  });

  it('applyPendingMarksOp turns marks off mid-word and places caret on the newly plain text node', () => {
    const model = modelOf('<b>boXld</b>');
    const result = applyPendingMarksOp(
      model,
      [2, 3],
      [{ tag: 'b', familyTags: ['b', 'strong'], mode: 'off' }],
    );
    expect(result.changed).toBe(true);
    expect(out(model)).toBe('<b>bo</b>X<b>ld</b>');
    expect(result.intent).toMatchObject({
      spot: { kind: 'text', raw: 1 },
    });
  });

  it('deleteCoveredRange restores placeholder br when a block is emptied', () => {
    const model = modelOf('<div>alpha</div><div><b>beta</b></div>');
    expect(deleteCoveredRange(model, [5, 9]).changed).toBe(true);
    expect(out(model)).toBe('<div>alpha</div><div><br></div>');
  });

  it('replaceBeforeCaretOp respects Shift+Enter newlines in a bare stream', () => {
    const model = modelOf('first line\n--');
    const res = replaceBeforeCaretOp(model, 13, '--', '—', (prefix) => prefix === '');
    expect(res.changed).toBe(true);
    expect(out(model)).toBe('first line\n—');
  });

  it('replaceBeforeCaretOp on a pair that IS its block leaves no skeleton br behind', () => {
    // The delete path keeps an emptied block a caret anchor with a skeleton
    // br; the splice re-fills that block, and the skeleton under the fresh
    // text rendered a phantom blank line (CI: `(tm)` alone on a line kept
    // a br and every later line read one row low).
    const model = modelOf('<div>see © here</div><div>(tm)</div>');
    const res = replaceBeforeCaretOp(model, 14, '(tm)', '™', () => true);
    expect(res.changed).toBe(true);
    expect(out(model)).toBe('<div>see © here</div><div>™</div>');
    expect(res.intent).toMatchObject({ spot: { kind: 'text', raw: 1 } });
  });

  it('replaceBeforeCaretOp keeps a br the block carried before the pair', () => {
    // A pre-existing br (older builds stored soft breaks) is stored content,
    // not the delete's skeleton — the splice must not eat it.
    const model = modelOf('<div>(tm)<br></div>');
    const res = replaceBeforeCaretOp(model, 4, '(tm)', '™', () => true);
    expect(res.changed).toBe(true);
    expect(out(model)).toBe('<div>™<br></div>');
  });

  it('shiftBareStreamTabs handles <br> and \\n bare streams accurately', () => {
    const model = modelOf('alpha<br>\tbeta');
    const res = shiftBareStreamTabs(model, [7, 7], -1);
    expect(res.changed).toBe(true);
    expect(out(model)).toBe('alpha<br>beta');

    const multi = modelOf('<b>one</b>\n<i>two</i>');
    expect(shiftBareStreamTabs(multi, [0, 7], 1).changed).toBe(true);
    expect(out(multi)).toBe('<b>\tone</b>\n\t<i>two</i>');
  });
});

describe('plantVoiceCard', () => {
  const REF = 'padify-att:att-0123456789abcdef01234567';
  const REF2 = 'padify-att:att-fedcba9876543210fedcba98';

  it('appends a trailing <br> at the end of bare text and lands the caret after the card', () => {
    const model = modelOf('before');
    const res = plantVoiceCard(model, 6, REF, 1200);
    expect(res.changed).toBe(true);
    expect(out(model)).toBe(`before<audio src="${REF}" data-duration="1200"></audio><br>`);
    expect(res.intent).toEqual({
      spot: { kind: 'element', node: model, childIndex: 2 },
    });
  });

  it('splits out of a paragraph without nesting and appends a trailing <p><br></p>', () => {
    const model = modelOf('<p>alpha beta</p>');
    const res = plantVoiceCard(model, 10, REF, 2500);
    expect(res.changed).toBe(true);
    expect(out(model)).toBe(
      `<p>alpha beta</p><audio src="${REF}" data-duration="2500"></audio><p><br></p>`,
    );
    expect(model.querySelector('p audio')).toBeNull();
    expect(res.intent).toEqual({
      spot: { kind: 'element', node: model.lastElementChild!, childIndex: 0 },
    });
  });

  it('places the card before a blank paragraph without stacking an extra blank line', () => {
    const model = modelOf('<p>top</p><p><br></p>');
    const blank = model.lastElementChild!;
    const res = plantVoiceCard(model, 3, REF, 900, { kind: 'element', node: blank, childIndex: 0 });
    expect(res.changed).toBe(true);
    expect(out(model)).toBe(
      `<p>top</p><audio src="${REF}" data-duration="900"></audio><p><br></p>`,
    );
    expect(res.intent).toEqual({
      spot: { kind: 'element', node: blank, childIndex: 0 },
    });
  });

  it('honors prefer spot when planting a second card after an existing card', () => {
    const model = modelOf(`before<audio src="${REF}" data-duration="1200"></audio><br>`);
    const res = plantVoiceCard(model, 6, REF2, 1500, {
      kind: 'element',
      node: model,
      childIndex: 2,
    });
    expect(res.changed).toBe(true);
    expect(out(model)).toBe(
      `before<audio src="${REF}" data-duration="1200"></audio><audio src="${REF2}" data-duration="1500"></audio><br>`,
    );
  });

  it('treats blocks containing an audio card as non-blank and skips voice chrome during Tab', () => {
    const holder = modelOf(`<div><audio src="${REF}" data-duration="1000"></audio></div>`);
    expect(blockIsTextuallyBlank(holder.firstElementChild as HTMLElement)).toBe(false);

    const surface = document.createElement('div');
    surface.innerHTML =
      `alpha\n<figure class="padify-voice"><audio src="${REF}" data-duration="1000"></audio>` +
      `<span class="padify-voice-time">0:00 / 0:42</span>` +
      `<span class="padify-voice-transcribe">Transcribe</span></figure>\nbeta`;
    expect(shiftBareStreamTabs(surface, [0, 10], 1).changed).toBe(true);
    expect(surface.innerHTML).toContain('\talpha');
    expect(surface.innerHTML).toContain('\tbeta');
    expect(surface.querySelector('.padify-voice-time')!.textContent).toBe('0:00 / 0:42');
    expect(surface.querySelector('.padify-voice-transcribe')!.textContent).toBe('Transcribe');
  });
});
