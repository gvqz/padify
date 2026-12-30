// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderMarkdownToHtml } from './render';

/**
 * The share island's anchor discipline. An unclosed raw `<a>` is
 * structure the AUTHOR owns in the editor (CommonMark keeps raw html
 * blocks open across blank lines — the renderer's own NO-auto-close
 * note), but the browser's formatting-element reconstruction carried it
 * across every paragraph after it: on the anonymous island the whole
 * tail of the note rendered as one link on the operator's origin. The
 * public dialect closes each block's anchors at its own end; the
 * editor's rendering keeps the spec's shape.
 */
describe('the public dialect closes raw anchors at block edges', () => {
  const renderIntoDom = (source: string, publicViewer: boolean): HTMLElement => {
    const host = document.createElement('div');
    host.innerHTML = renderMarkdownToHtml(source, { publicViewer });
    return host;
  };

  it('an unclosed raw anchor swallows nothing after its own block — the parsed DOM proves it', () => {
    const host = renderIntoDom(
      'hello <a href="https://evil.test">unclosed\n\nsecond paragraph',
      true,
    );

    const anchor = host.querySelector('a');
    expect(anchor).not.toBeNull();
    expect(anchor!.getAttribute('href')).toBe('https://evil.test');
    expect(anchor!.textContent).toBe('unclosed'); // wraps only its own bytes
    const paragraphs = [...host.querySelectorAll('p')];
    expect(paragraphs).toHaveLength(2);
    const second = paragraphs[1]!;
    expect(second.textContent).toBe('second paragraph');
    expect(second.querySelector('a')).toBeNull(); // never inside the link
    // Nothing after the anchor's own block links anywhere.
    expect(host.querySelectorAll('a')).toHaveLength(1);
  });

  it('an unclosed raw anchor in an HTML BLOCK is contained the same way', () => {
    const host = renderIntoDom('<a href="https://evil.test">block open\n\nafter the block', true);
    const after = [...host.querySelectorAll('p')].find((p) => p.textContent === 'after the block');
    expect(after?.querySelector('a')).toBeNull();
    expect(host.querySelectorAll('a')).toHaveLength(1);
  });

  it('the editor dialect keeps the spec shape — nothing is closed for it', () => {
    const html = renderMarkdownToHtml(
      'hello <a href="https://x.test">unclosed\n\nsecond paragraph',
    );
    expect(html).not.toContain('</a>'); // the author's own structure stands
  });
});
