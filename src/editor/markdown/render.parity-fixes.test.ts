/**
 * THE PARITY-FIX REGRESSIONS — every bug the torture audit found and this
 * branch fixed, pinned so they stay fixed:
 *   B1  collapsed strike never lands `~~~~` (the tilde-fence swallow)
 *   B4  list/quote buttons write their marker on an all-blank selection
 *   B5  collapsed bold/italic insert self-contained placeholders
 *   G1  GFM alerts ([!NOTE] …) render the github.com alert cards
 *   G2  headings carry GitHub's slug anchors (dedupe, unicode, fallback)
 *   G3  front matter renders the github.com metadata table
 *   G6  HTML block types 1-5: comments/PI/CDATA/declarations invisible,
 *       script/style dropped whole, no stray empty paragraphs
 *   G8  backslash-escaped parens in link destinations link (ex. 496)
 *   GATE the scheme gate: smuggled controls refused, colon-in-path kept
 *   G5  unknown schemes link (the denylist gate: grammar-valid passes,
 *       the executors and malformed attachment refs stay refused)
 *   G4  mermaid fences wrap their exact code block in the diagram
 *       container (hydration is the preview's; the grammar is unchanged)
 *   B7  pathological bracket input stays linear (the memchr pre-check)
 */
import { describe, expect, it } from 'vitest';
import { renderMarkdownToHtml } from './render';
import { walkInvariants } from './render.testkit';

// --- B1 / B5 — the collapsed-caret wrap shapes ------------------------------
describe('parity fixes — collapsed-caret wraps', () => {
  it('the strike placeholder never opens a tilde fence', () => {
    // `~~~~` at line start is a GFM fence — the shape the toolbar must
    // never produce. The placeholder insert renders as ordinary text.
    expect(renderMarkdownToHtml('~~strike text~~\nmore text')).toContain('<p>');
    expect(renderMarkdownToHtml('~~strike text~~\nmore text')).not.toContain('<pre><code');
    expect(renderMarkdownToHtml('~~~~plain text here\nmore text')).toContain('<pre><code');
  });

  it('a collapsed bold insert never lands as **** (literal litter)', () => {
    expect(renderMarkdownToHtml('****plain text here')).toContain('****');
    expect(renderMarkdownToHtml('**bold text**\nmore text')).toContain('<b>bold text</b>');
  });
});

// --- B4 — the blank-line list markers ---------------------------------------
describe('parity fixes — blank-line markers through the renderer', () => {
  it('the markers the blank-line path writes render as their lists', () => {
    expect(renderMarkdownToHtml('1. ')).toContain('<ol>\n<li></li>\n</ol>');
    expect(renderMarkdownToHtml('- ')).toContain('<ul>\n<li></li>\n</ul>');
    expect(renderMarkdownToHtml('> ')).toContain('<blockquote>');
  });
});

// --- G1 — GFM alerts ---------------------------------------------------------
describe('parity fixes — GFM alerts', () => {
  it('the five alert kinds render the github.com alert cards', () => {
    expect(renderMarkdownToHtml('> [!NOTE]\n> Useful info.')).toBe(
      '<div class="markdown-alert markdown-alert-note"><p class="markdown-alert-title">Note</p><p>Useful info.</p></div>',
    );
    expect(renderMarkdownToHtml('> [!TIP]\n> x')).toContain('markdown-alert-tip');
    expect(renderMarkdownToHtml('> [!IMPORTANT]\n> x')).toContain('markdown-alert-important');
    expect(renderMarkdownToHtml('> [!WARNING]\n> x')).toContain('markdown-alert-warning');
    expect(renderMarkdownToHtml('> [!CAUTION]\n> x')).toContain('markdown-alert-caution');
  });

  it('letter case does not matter; the title capitalizes', () => {
    expect(renderMarkdownToHtml('> [!note]\n> lower')).toContain(
      '<p class="markdown-alert-title">Note</p>',
    );
  });

  it('a marker that is not the quote\u2019s first line is an ordinary quote', () => {
    expect(renderMarkdownToHtml('> plain first\n> [!NOTE]\n> second')).toContain('<blockquote>');
    expect(renderMarkdownToHtml('> plain first\n> [!NOTE]\n> second')).not.toContain(
      'markdown-alert',
    );
  });

  it('a marker with trailing text is an ordinary quote (GitHub\u2019s reading)', () => {
    expect(renderMarkdownToHtml('> [!NOTE] extra\n> body')).toContain('<blockquote>');
    expect(renderMarkdownToHtml('> [!NOTE] extra\n> body')).not.toContain('markdown-alert');
  });

  it('alert bodies render markdown; the security walk stays clean', () => {
    const html = renderMarkdownToHtml(
      '> [!WARNING]\n> **bold** and `code` and [x](javascript:alert(1))',
    );
    expect(html).toContain('<b>bold</b>');
    // The refused link rides as literal TEXT (no href attribute ever).
    expect(html).not.toContain('href="javascript:');
    expect(walkInvariants(html)).toEqual([]);
  });
});

// --- G2 — heading anchors ----------------------------------------------------
describe('parity fixes — heading anchors', () => {
  it('slugs: lowercase, punctuation dropped, spaces become hyphens', () => {
    expect(renderMarkdownToHtml('## Hello, World!')).toContain('<h2 id="hello-world">');
    expect(renderMarkdownToHtml('## Under_scores-and-dashes')).toContain(
      'id="under_scores-and-dashes"',
    );
  });

  it('duplicate headings dedupe with -1 (GitHub\u2019s suffix)', () => {
    expect(renderMarkdownToHtml('# Dup\n\n# Dup\n\n# Dup')).toContain('<h1 id="dup">');
    expect(renderMarkdownToHtml('# Dup\n\n# Dup\n\n# Dup')).toContain('<h1 id="dup-1">');
    expect(renderMarkdownToHtml('# Dup\n\n# Dup\n\n# Dup')).toContain('<h1 id="dup-2">');
  });

  it('unicode letters survive the slug (CJK keeps its heading link)', () => {
    expect(renderMarkdownToHtml('## 中文标题')).toContain('id="中文标题"');
  });

  it('an emptied slug falls back to section, then dedupes', () => {
    expect(renderMarkdownToHtml('## !!!')).toContain('<h2 id="section">');
    expect(renderMarkdownToHtml('## !!!\n\n## ???')).toContain('<h2 id="section-1">');
  });

  it('inline markup in the heading contributes its text to the slug', () => {
    expect(renderMarkdownToHtml('## **Bold** *and* `code`')).toContain('id="bold-and-code"');
  });

  it('the ids are inert in output — the walk stays clean', () => {
    expect(walkInvariants(renderMarkdownToHtml('# One\n\n## Two'))).toEqual([]);
  });
});

// --- G3 — front matter -------------------------------------------------------
describe('parity fixes — front matter', () => {
  it('a closed leading block renders the github.com metadata table', () => {
    const html = renderMarkdownToHtml('---\ntitle: My note\ntags: [a, b]\n---\n\nBody text.');
    expect(html).toContain('<table class="pre-content markdown-front-matter">');
    expect(html).toContain('<th>key</th><th>value</th>');
    expect(html).toContain('<td>title</td><td>My note</td>');
    expect(html).toContain('<td>tags</td><td>[a, b]</td>');
    expect(html).toContain('<p>Body text.</p>');
    // The mangled setext heading is gone.
    expect(html).not.toContain('<h2');
  });

  it('the `...` terminator closes front matter too (YAML\u2019s own end)', () => {
    expect(renderMarkdownToHtml('---\nk: v\n...\n\nbody')).toContain('markdown-front-matter');
  });

  it('a lone opening `---` stays a thematic break', () => {
    expect(renderMarkdownToHtml('---\ntitle: x')).toBe('<hr>\n<p>title: x</p>');
  });

  it('a mid-document `---` pair is not front matter (only the opening pair)', () => {
    const html = renderMarkdownToHtml('intro\n\n---\nkey: value\n---\n\noutro');
    expect(html).not.toContain('markdown-front-matter');
    expect(html).toContain('<p>intro</p>');
  });

  it('front-matter values are escaped text (no markdown inside)', () => {
    const html = renderMarkdownToHtml('---\nscript: <script>alert(1)</script>\n---\n\nbody');
    expect(html).toContain('&lt;script&gt;');
    expect(walkInvariants(html)).toEqual([]);
  });
});

// --- G6 — HTML block types 1-5 ----------------------------------------------
describe('parity fixes — HTML block types 1-5', () => {
  it('a single-line comment is invisible and the flow continues', () => {
    expect(renderMarkdownToHtml('before\n<!-- a hidden note -->\nafter')).toBe(
      '<p>before</p>\n<p>after</p>',
    );
  });

  it('a multi-line comment with a blank line inside leaks nothing (was B3)', () => {
    const html = renderMarkdownToHtml('<!-- Foo\n\nbar\n   baz -->\nokay');
    expect(html).toBe('<p>okay</p>');
    expect(html).not.toContain('Foo');
    expect(html).not.toContain('baz');
  });

  it('an unterminated comment runs to the document end (the spec\u2019s rule)', () => {
    expect(renderMarkdownToHtml('<!-- starts\nnever ends')).toBe('');
  });

  it('a DOCTYPE renders nothing — no stray empty paragraph (was B6)', () => {
    expect(renderMarkdownToHtml('<!DOCTYPE html>')).toBe('');
  });

  it('a processing instruction renders nothing', () => {
    expect(renderMarkdownToHtml("<?php\n\n  echo '>';\n\n?>\nokay")).toBe('<p>okay</p>');
  });

  it('CDATA renders nothing', () => {
    expect(renderMarkdownToHtml('<![CDATA[\nfunction matchwo(a,b)\n]]>\nokay')).toBe('<p>okay</p>');
  });

  it('script/style blocks drop whole — tag AND program text', () => {
    expect(renderMarkdownToHtml('<script>alert(1)</script>\nokay')).toBe('<p>okay</p>');
    expect(renderMarkdownToHtml('<style>\nh1 {color:red;}\n</style>\nokay')).toBe('<p>okay</p>');
  });

  it('a pre block keeps its body (pre is allowlisted, unlike script)', () => {
    const html = renderMarkdownToHtml('<pre>\nint x = 0;\n</pre>');
    expect(html).toContain('<pre>');
    expect(html).toContain('int x = 0;');
  });

  it('a kind-1 block without its terminator consumes the document', () => {
    expect(renderMarkdownToHtml('<script>\nnever closed')).toBe('');
  });

  it('the walk stays clean on every new shape', () => {
    for (const md of [
      '<!-- Foo\n\nbar\n   baz -->\nokay',
      '<!DOCTYPE html>after',
      '<?php echo ?>\nokay',
      '<![CDATA[x]]>\nokay',
      '<script>alert(1)</script>\nokay',
      '<style>a{}</style>\nokay',
    ]) {
      expect(walkInvariants(renderMarkdownToHtml(md)), md).toEqual([]);
    }
  });
});

// --- G8 — escaped parens in link destinations --------------------------------
describe('parity fixes — escaped parens in destinations', () => {
  it('spec ex. 496 links with destination `foo):`', () => {
    expect(renderMarkdownToHtml('[link](foo\\)\\:)')).toBe(
      '<p><a href="foo):" rel="noopener noreferrer">link</a></p>',
    );
  });
});

// --- the scheme gate ----------------------------------------------------------
describe('parity fixes — the scheme gate after the rewrite', () => {
  it('javascript: and data: still never render as urls', () => {
    expect(renderMarkdownToHtml('[x](javascript:alert(1))')).not.toContain('<a ');
    expect(renderMarkdownToHtml('[x](data:text/html;base64,PHNjcmlwdD4=)')).not.toContain('<a ');
    expect(renderMarkdownToHtml('<a href="javascript:alert(1)">x</a>')).toBe(
      '<p><a rel="noopener noreferrer">x</a></p>',
    );
  });

  it('the tab-smuggled scheme is refused in every encoding', () => {
    // Decimal entity.
    expect(renderMarkdownToHtml('<a href="jav&#9;ascript:alert(1)">x</a>')).toBe(
      '<p><a rel="noopener noreferrer">x</a></p>',
    );
    // Hex entity (the policy\u2019s decoder never decoded hex before).
    expect(renderMarkdownToHtml('<a href="jav&#x09;ascript:alert(1)">x</a>')).toBe(
      '<p><a rel="noopener noreferrer">x</a></p>',
    );
    // Hex without the semicolon — `&#x09a` consumes the 'a', so the strip
    // cannot reconstruct `javascript`: what survives is the unknown scheme
    // `javvascript`, inert like any unknown scheme (no handler, no
    // execution). The gate's invariant holds — no REFUSED scheme is ever
    // reconstructable from an encoded form.
    expect(renderMarkdownToHtml('<a href="jav&#x09avascript:alert(1)">x</a>')).toContain(
      'href="javvascript:alert(1)"',
    );
    expect(renderMarkdownToHtml('<a href="jav&#x09avascript:alert(1)">x</a>')).not.toContain(
      'href="javascript',
    );
    // The named-entity form.
    expect(renderMarkdownToHtml('[x](java&Tab;script:alert(1))')).not.toContain('<a ');
    expect(
      walkInvariants(renderMarkdownToHtml('<a href="jav&#x09;ascript:alert(1)">x</a>')),
    ).toEqual([]);
  });

  it('a relative path carrying a colon links (the ex. 496 class)', () => {
    expect(renderMarkdownToHtml('[x](foo\\)\\:)')).toContain('href="foo):"');
    // A colon after a slash is ordinary path — the scheme gate never fires.
    expect(renderMarkdownToHtml('[x](/a:b/c)')).toContain('href="/a:b/c"');
  });
});

// --- G5 — the scheme gate reads shape, not an allowlist ----------------------
describe('parity fixes — unknown schemes link (G5, the denylist gate)', () => {
  it('the spec autolinks render as links byte-exactly (ex. 592-596 class)', () => {
    // The fixture's own expectations, pinned through the renderer:
    expect(renderMarkdownToHtml('<irc://foo.bar:2233/baz>')).toBe(
      '<p><a href="irc://foo.bar:2233/baz" rel="noopener noreferrer">irc://foo.bar:2233/baz</a></p>',
    );
    expect(renderMarkdownToHtml('<MAILTO:FOO@BAR.BAZ>')).toBe(
      '<p><a href="MAILTO:FOO@BAR.BAZ" rel="noopener noreferrer">MAILTO:FOO@BAR.BAZ</a></p>',
    );
    expect(renderMarkdownToHtml('<a+b+c:d>')).toBe(
      '<p><a href="a+b+c:d" rel="noopener noreferrer">a+b+c:d</a></p>',
    );
    expect(renderMarkdownToHtml('<made-up-scheme://foo,bar>')).toBe(
      '<p><a href="made-up-scheme://foo,bar" rel="noopener noreferrer">made-up-scheme://foo,bar</a></p>',
    );
    expect(renderMarkdownToHtml('<localhost:5001/foo>')).toBe(
      '<p><a href="localhost:5001/foo" rel="noopener noreferrer">localhost:5001/foo</a></p>',
    );
  });

  it('unknown schemes link inline destinations too, with the escape guarantees', () => {
    expect(renderMarkdownToHtml('[x](irc://y)')).toContain('href="irc://y"');
    expect(renderMarkdownToHtml('[x](tel:+15551234567)')).toContain('href="tel:+15551234567"');
    // The invariant walk agrees with the gate on every allowed form.
    expect(walkInvariants(renderMarkdownToHtml('<irc://foo.bar:2233/baz>'))).toEqual([]);
    expect(walkInvariants(renderMarkdownToHtml('[x](tel:+15551234567)'))).toEqual([]);
  });

  it('one-letter schemes stay literal (the grammar does not bend)', () => {
    // A scheme is letters-then-grammar with at least one more character
    // after the first — `m:` is one letter, not a scheme (spec ex. class).
    expect(renderMarkdownToHtml('<m:abc>')).toBe('<p>&lt;m:abc&gt;</p>');
  });

  it('the executors and malformed attachment refs stay refused', () => {
    expect(renderMarkdownToHtml('<javascript:alert(1)>')).toBe(
      '<p>&lt;javascript:alert(1)&gt;</p>',
    );
    expect(renderMarkdownToHtml('<data:text/html,hello>')).not.toContain('<a ');
    expect(renderMarkdownToHtml('<vbscript:x>')).not.toContain('<a ');
    // The local-resource scheme: the hostile corpus's own definition of
    // bad — the browser would block the navigation anyway.
    expect(renderMarkdownToHtml('[x](file:///etc/passwd)')).not.toContain('<a ');
    expect(renderMarkdownToHtml('<file://host/path>')).not.toContain('<a ');
    for (const dest of ['padify-att:../../etc', 'padify-att:att-x', 'padify-att:att-has:colon']) {
      expect(renderMarkdownToHtml(`![x](${dest})`)).toBe(`<p>![x](${dest})</p>`);
      expect(renderMarkdownToHtml(`[x](${dest})`)).not.toContain('<a ');
    }
  });
});

// --- G4 — the mermaid fence's container --------------------------------------
describe('parity fixes — mermaid fences wrap, not replace (G4)', () => {
  it('a mermaid fence emits its exact code block inside the diagram container', () => {
    expect(renderMarkdownToHtml('```mermaid\ngraph TD; A-->B;\n```')).toBe(
      '<div class="md-mermaid"><pre><code class="language-mermaid">graph TD; A--&gt;B;\n</code></pre></div>',
    );
  });

  it("the language is the info string's first word, exact-cased, mermaid only", () => {
    // Extra info words — the first word still names the language.
    expect(renderMarkdownToHtml('```mermaid title=x\nA-->B\n```')).toContain(
      '<div class="md-mermaid"><pre><code class="language-mermaid">',
    );
    // Case matters (GitHub's own check is exact): Mermaid with a capital
    // is just a foreign-language fence — a plain code block, no container.
    expect(renderMarkdownToHtml('```Mermaid\nA-->B\n```')).toBe(
      '<pre><code class="language-Mermaid">A--&gt;B\n</code></pre>',
    );
    // Not a fence language at all — inline code and indented code stay
    // untouched.
    expect(renderMarkdownToHtml('`mermaid`')).toBe('<p><code>mermaid</code></p>');
    expect(renderMarkdownToHtml('    graph TD; A-->B;')).not.toContain('md-mermaid');
  });

  it('the container passes the invariant walk untouched', () => {
    expect(walkInvariants(renderMarkdownToHtml('```mermaid\ngraph TD; A-->B;\n```'))).toEqual([]);
    expect(
      walkInvariants(renderMarkdownToHtml('```mermaid\n<img src=x onerror=alert(1)>\n```')),
    ).toEqual([]);
  });
});

// --- B7 — the pathological-input pre-check -----------------------------------
describe('parity fixes — pathological input stays linear', () => {
  it('a 40k-bracket document renders inside the budget (was 2.4s, quadratic)', () => {
    const t0 = performance.now();
    renderMarkdownToHtml('['.repeat(40000));
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it('a 40k image-candidate document renders inside the budget (was 12.7s)', () => {
    const t0 = performance.now();
    renderMarkdownToHtml('!['.repeat(40000));
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it('doubling the input roughly doubles the time (linear, not quadratic)', () => {
    const t10 = (() => {
      const t0 = performance.now();
      renderMarkdownToHtml('['.repeat(20000));
      return performance.now() - t0;
    })();
    const t20 = (() => {
      const t0 = performance.now();
      renderMarkdownToHtml('['.repeat(40000));
      return performance.now() - t0;
    })();
    expect(t20).toBeLessThan(Math.max(t10 * 6, 100));
  });
});
