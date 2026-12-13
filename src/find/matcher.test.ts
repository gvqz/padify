/**
 * The find matcher's tests — the pure engine under the find bar and the
 * canvas find's shared options. The bar itself is UI (its face is pinned
 * by the e2e suite); what a unit test can pin is the CONTRACT: option
 * persistence, case/word sensitivity, cross-node matching, the KaTeX
 * clone skip, the pathological-input cap, and range mapping that never
 * throws on a repaint.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  buildMatcher,
  buildMatchSnippet,
  collectText,
  findInText,
  MAX_MATCHES,
  rangesForMatch,
} from './matcher';
import { FIND_OPTIONS_KEY, readFindOptions, writeFindOptions } from './find-options';

describe('find options — the shared localStorage seam', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('answers the defaults when nothing is stored', () => {
    expect(readFindOptions()).toEqual({ matchCase: false, wholeWord: false });
  });

  it('round-trips both toggles for the two engines to share', () => {
    writeFindOptions({ matchCase: true, wholeWord: true });
    expect(window.localStorage.getItem(FIND_OPTIONS_KEY)).toBe(
      JSON.stringify({ matchCase: true, wholeWord: true }),
    );
    expect(readFindOptions()).toEqual({ matchCase: true, wholeWord: true });
  });

  it('degrades to defaults on a corrupt entry — options never break Find', () => {
    window.localStorage.setItem(FIND_OPTIONS_KEY, '{not json');
    expect(readFindOptions()).toEqual({ matchCase: false, wholeWord: false });
  });

  it('reads a partially corrupt entry conservatively', () => {
    window.localStorage.setItem(FIND_OPTIONS_KEY, JSON.stringify({ matchCase: true }));
    expect(readFindOptions()).toEqual({ matchCase: true, wholeWord: false });
  });
});

describe('buildMatcher — match case', () => {
  it('folds case by default', () => {
    const hits = findInText(
      'Note NOTE note',
      buildMatcher('note', { matchCase: false, wholeWord: false })!,
    );
    expect(hits).toEqual([
      [0, 4],
      [5, 9],
      [10, 14],
    ]);
  });

  it('respects case when matchCase is on', () => {
    const hits = findInText(
      'Note NOTE note',
      buildMatcher('NOTE', { matchCase: true, wholeWord: false })!,
    );
    expect(hits).toEqual([[5, 9]]);
  });

  it('answers null for an empty query and never throws on metacharacters', () => {
    expect(buildMatcher('', { matchCase: false, wholeWord: false })).toBeNull();
    // Regex syntax in the note is DATA: `(` matches a literal paren.
    const hits = findInText('a (b) c', buildMatcher('(b', { matchCase: false, wholeWord: false })!);
    expect(hits).toEqual([[2, 4]]);
  });
});

describe('buildMatcher — whole word', () => {
  it('matches inside longer words when off', () => {
    const hits = findInText(
      'cat concatenate catalog',
      buildMatcher('cat', { matchCase: false, wholeWord: false })!,
    );
    // "cat" leads, hides inside con**cat**enate, leads again in catalog.
    expect(hits).toEqual([
      [0, 3],
      [7, 10],
      [16, 19],
    ]);
  });

  it('fences the match to word boundaries when on', () => {
    const hits = findInText(
      'cat concatenate catalog',
      buildMatcher('cat', { matchCase: false, wholeWord: true })!,
    );
    expect(hits).toEqual([[0, 3]]);
  });

  it('treats digits and underscores as word characters', () => {
    const text = 'v2 v2x v_2 v2';
    const hits = findInText(text, buildMatcher('v2', { matchCase: false, wholeWord: true })!);
    // The trailing v2 is a whole word; the one inside v2x is fenced off,
    // and v_2's underscore makes IT a word character too.
    expect(hits).toEqual([
      [0, 2],
      [11, 13],
    ]);
  });

  it('works on non-ASCII boundaries — \\b would miss these', () => {
    const text = 'мост мостовой';
    const hits = findInText(text, buildMatcher('мост', { matchCase: false, wholeWord: true })!);
    expect(hits).toEqual([[0, 4]]);
  });
});

describe('findInText — the cap', () => {
  it('stops at MAX_MATCHES so a pathological note cannot freeze the bar', () => {
    const text = 'ab '.repeat(MAX_MATCHES * 4);
    const hits = findInText(text, buildMatcher('ab', { matchCase: false, wholeWord: false })!);
    expect(hits.length).toBe(MAX_MATCHES);
  });
});

describe('collectText + rangesForMatch — the DOM engine', () => {
  let host: HTMLElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
  });

  afterEach(() => {
    host.remove();
  });

  it('joins inline boundaries — a match across <b> and plain text maps to two ranges', () => {
    host.innerHTML = '<p><b>hello </b>world</p>';
    const map = collectText(host);
    expect(map.text).toBe('hello world');
    const hits = findInText(
      map.text,
      buildMatcher('hello world', { matchCase: false, wholeWord: false })!,
    );
    expect(hits).toEqual([[0, 11]]);
    const ranges = rangesForMatch(map, hits[0][0], hits[0][1]);
    expect(ranges.length).toBe(2); // one per text node
    const joined = ranges.map((r) => r.toString()).join('');
    expect(joined).toBe('hello world');
  });

  it('skips the KaTeX accessibility clone, voice cards, and hidden metadata', () => {
    host.innerHTML =
      '<span class="katex-mathml"><math><semantics><annotation>E=mc^2</annotation></semantics></math></span>' +
      '<span class="katex-html">E=mc<sup>2</sup></span>' +
      '<figure class="padify-voice" contenteditable="false">' +
      '<audio src="padify-att:att-0123456789abcdef01234567">fallback audio text</audio>' +
      '<span class="padify-voice-time">0:00 / 0:42</span>' +
      '<span class="padify-voice-transcribe">Transcribe</span>' +
      '</figure>' +
      '<script>void 0</script>' +
      '<style>p{}</style>' +
      '<span>plain E=mc^2</span>';
    const map = collectText(host);
    // The nested mathml clone and rendered voice-card chrome never match Find.
    expect(map.text).not.toContain('Transcribe');
    expect(map.text).not.toContain('0:42');
    expect(map.text).not.toContain('fallback audio text');
    expect(map.text).toContain('E=mc2');
    const hits = findInText(
      map.text,
      buildMatcher('E=mc^2', { matchCase: false, wholeWord: false })!,
    );
    expect(hits.length).toBe(1);
    expect(
      findInText(map.text, buildMatcher('Transcribe', { matchCase: false, wholeWord: false })!),
    ).toEqual([]);
  });

  it('answers an empty map for an empty host', () => {
    expect(collectText(host)).toEqual({ text: '', segments: [] });
    expect(findInText('', buildMatcher('x', { matchCase: false, wholeWord: false })!)).toEqual([]);
  });
});

describe('buildMatchSnippet — result list previews', () => {
  it('collapses newlines/tabs and keeps clean document start/end without stray ellipses', () => {
    const text = '  first\nline\tmatch end  ';
    const idx = text.indexOf('match');
    const snippet = buildMatchSnippet(text, idx, idx + 5);
    expect(snippet).toEqual({
      before: 'first line ',
      match: 'match',
      after: ' end',
      moreBefore: false,
      moreAfter: false,
    });
  });

  it('truncates long context cleanly at word boundaries and sets moreBefore/moreAfter', () => {
    const text =
      'Alpha bravo charlie delta echo foxtrot golf hotel target india juliet kilo lima mike november oscar papa';
    const idx = text.indexOf('target');
    const snippet = buildMatchSnippet(text, idx, idx + 6, 18, 24);
    expect(snippet.match).toBe('target');
    expect(snippet.moreBefore).toBe(true);
    expect(snippet.moreAfter).toBe(true);
    expect(snippet.before.length).toBeLessThanOrEqual(18);
    expect(snippet.after.length).toBeLessThanOrEqual(24);
    expect(snippet.before.endsWith('hotel ')).toBe(true);
    expect(snippet.after.startsWith(' india')).toBe(true);
  });
});
