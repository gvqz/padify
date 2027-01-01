import { describe, expect, it } from 'vitest';
import { renderTrackedDiff } from './conflicts';
import type { NoteConflict } from './tabs';

const conflict = (
  mine: string,
  theirs: string,
  overrides: Partial<NoteConflict> = {},
): NoteConflict => ({
  kind: 'edit',
  detectedAt: 1_000,
  mine: { name: null, content: mine },
  theirs: { name: null, content: theirs, updatedAt: 2_000 },
  ...overrides,
});

describe('renderTrackedDiff — the review body', () => {
  it('marks my lost words struck and their words underlined', () => {
    const html = renderTrackedDiff(conflict('<p>buy red milk</p>', '<p>buy blue milk</p>'));

    expect(html).toContain('<del');
    expect(html).toContain('red');
    expect(html).toContain('<ins');
    expect(html).toContain('blue');
    // The shared words read as plain text, not markup.
    expect(html).toContain('buy');
    expect(html).toContain('milk');
  });

  it('identical words with different formatting note it instead of soup', () => {
    const html = renderTrackedDiff(conflict('<p><b>words</b></p>', '<p><i>words</i></p>'));
    expect(html).toContain('Formatting also differs');
  });

  it('a name difference gets its own note', () => {
    const html = renderTrackedDiff(
      conflict('<p>body</p>', '<p>body</p>', {
        mine: { name: 'Mine', content: '<p>body</p>' },
        theirs: { name: 'Theirs', content: '<p>body</p>', updatedAt: 2 },
      }),
    );
    expect(html).toContain('Mine');
    expect(html).toContain('Theirs');
    expect(html).toContain('name differs');
  });

  it('the preview never renders the note — hostile markup dies in the pass', () => {
    const html = renderTrackedDiff(
      conflict('<p>plain & safe</p>', '<p>changed</p><img src=x onerror=alert(1)>'),
    );
    expect(html).not.toContain('<img');
    expect(html).not.toContain('onerror');
    expect(html).toContain('changed');
  });

  it('markdown notes diff as source text', () => {
    const html = renderTrackedDiff(
      conflict('# title\n\nmy body', '# title\n\ntheir body'),
      'markdown',
    );
    expect(html).toContain('my');
    expect(html).toContain('their');
  });
});

describe('renderTrackedDiff — kinds without a text reading', () => {
  // A drawing's scene envelope is JSON; the sheet used to word-diff the
  // two strings and show a wall of element records. The kind's plain-text
  // projection stands in — one labeled paragraph per side.
  const scene = (text: string, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      version: 1,
      savedAt: 1,
      elements: [{ id: 'a', type: 'text', text, version: 1, versionNonce: 1, ...extra }],
      appState: {},
    });

  it('a drawing reads as its words, never as JSON', () => {
    const html = renderTrackedDiff(conflict(scene('buy milk'), scene('buy oat milk')), 'drawing');

    expect(html).toContain('Your version');
    expect(html).toContain('buy milk');
    expect(html).toContain('The current version');
    expect(html).toContain('buy oat milk');
    expect(html).not.toContain('"type"');
    expect(html).not.toContain('versionNonce');
    expect(html).not.toContain('<del');
  });

  it('a textless drawing reads as a shape count', () => {
    const shapes = JSON.stringify({
      version: 1,
      savedAt: 1,
      elements: [
        { id: 'a', type: 'rectangle' },
        { id: 'b', type: 'ellipse' },
      ],
      appState: {},
    });
    const html = renderTrackedDiff(conflict(shapes, shapes), 'drawing');

    expect(html).toContain('Drawing — 2 elements');
  });

  it('bytes the kind cannot read stay their raw selves — the opaque discipline', () => {
    const html = renderTrackedDiff(conflict('{"not":"a scene"}', ''), 'drawing');

    // Escaped like every other reading — the raw bytes, as text.
    expect(html).toContain('{&quot;not&quot;:&quot;a scene&quot;}');
  });

  it('the name note rides along for non-text kinds too', () => {
    const html = renderTrackedDiff(
      conflict(scene('x'), scene('y'), {
        mine: { name: 'Mine', content: scene('x') },
        theirs: { name: 'Theirs', content: scene('y'), updatedAt: 2_000 },
      }),
      'drawing',
    );

    expect(html).toContain('The name differs too');
    expect(html).toContain('Mine');
    expect(html).toContain('Theirs');
  });
});
