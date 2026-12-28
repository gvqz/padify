/**
 * The Markdown renderer's contract — every construct of the documented
 * subset, pinned to its exact HTML, plus the security invariants that make
 * the preview safe to innerHTML: raw HTML never survives as markup the
 * policy did not allowlist, link hrefs and image srcs only ever pass the
 * safe-href gate.
 *
 * The math assertions pin the `padify-math` shells (the storage container,
 * not KaTeX's rendering) — the surface layer runs renderMathIn over them.
 */
import { describe, expect, it } from 'vitest';
import { renderMarkdownToHtml } from './render';
import { walkInvariants } from './render.testkit';

describe('renderMarkdownToHtml — headings', () => {
  it('renders ATX headings level 1 through 6 (each with its GitHub anchor id)', () => {
    expect(renderMarkdownToHtml('# One')).toBe('<h1 id="one">One</h1>');
    expect(renderMarkdownToHtml('###### Six')).toBe('<h6 id="six">Six</h6>');
  });

  it('duplicate heading slugs get the -1 suffix (GitHub dedupe)', () => {
    expect(renderMarkdownToHtml('# Dup\n\n# Dup')).toBe(
      '<h1 id="dup">Dup</h1>\n<h1 id="dup-1">Dup</h1>',
    );
  });

  it('seven hashes are a paragraph, not a heading', () => {
    expect(renderMarkdownToHtml('####### seven')).toBe('<p>####### seven</p>');
  });

  it('a hash glued to text is a paragraph (#hashtag is not a heading)', () => {
    expect(renderMarkdownToHtml('#hashtag')).toBe('<p>#hashtag</p>');
  });

  it('strips the closing decoration of ATX headings', () => {
    expect(renderMarkdownToHtml('# Closed #')).toBe('<h1 id="closed">Closed</h1>');
    expect(renderMarkdownToHtml('### Closed ###')).toBe('<h3 id="closed">Closed</h3>');
  });

  it('renders setext underlines as h1/h2', () => {
    expect(renderMarkdownToHtml('Title\n===')).toBe('<h1 id="title">Title</h1>');
    expect(renderMarkdownToHtml('Title\n---')).toBe('<h2 id="title">Title</h2>');
  });

  it('a setext underline spans the whole paragraph', () => {
    expect(renderMarkdownToHtml('a\nb\n===')).toBe('<h1 id="a-b">a\nb</h1>');
  });

  it('a dash line under nothing is a thematic break, not setext', () => {
    expect(renderMarkdownToHtml('---')).toBe('<hr>');
    expect(renderMarkdownToHtml('\n---\n')).toBe('<hr>');
  });

  it('heading text renders inline markup', () => {
    expect(renderMarkdownToHtml('## **bold** head')).toBe(
      '<h2 id="bold-head"><b>bold</b> head</h2>',
    );
  });
});

describe('renderMarkdownToHtml — thematic breaks & code fences', () => {
  it('recognises every thematic-break shape', () => {
    expect(renderMarkdownToHtml('***')).toBe('<hr>');
    expect(renderMarkdownToHtml('- - -')).toBe('<hr>');
    expect(renderMarkdownToHtml('___')).toBe('<hr>');
  });

  it('renders fenced code blocks with the info string as a class', () => {
    expect(renderMarkdownToHtml('```js\nconst x = 1;\n```')).toBe(
      '<pre><code class="language-js">const x = 1;\n</code></pre>',
    );
  });

  it('tilde fences work, and the closing fence may be longer', () => {
    expect(renderMarkdownToHtml('~~~\na\n~~~~')).toBe('<pre><code>a\n</code></pre>');
  });

  it('an unclosed fence runs to the end of the source', () => {
    expect(renderMarkdownToHtml('```\nnever closed')).toBe(
      '<pre><code>never closed\n</code></pre>',
    );
  });

  it('code content escapes — a fence is not an HTML smuggle route', () => {
    expect(renderMarkdownToHtml('```\n<script>alert(1)</script>\n```')).toBe(
      '<pre><code>&lt;script&gt;alert(1)&lt;/script&gt;\n</code></pre>',
    );
  });

  it('a hostile info string is escaped into the class, never emitted as markup', () => {
    expect(renderMarkdownToHtml('```"><script>\ncode\n```')).toBe(
      '<pre><code class="language-&quot;&gt;&lt;script&gt;">code\n</code></pre>',
    );
  });

  it('a fence interrupts a paragraph', () => {
    expect(renderMarkdownToHtml('text\n```\ncode\n```\nafter')).toBe(
      '<p>text</p>\n<pre><code>code\n</code></pre>\n<p>after</p>',
    );
  });
});

describe('renderMarkdownToHtml — paragraphs & text', () => {
  it('wraps plain text in paragraphs', () => {
    expect(renderMarkdownToHtml('hello')).toBe('<p>hello</p>');
  });

  it('blank lines split paragraphs; leading/trailing blanks vanish', () => {
    expect(renderMarkdownToHtml('one\n\ntwo')).toBe('<p>one</p>\n<p>two</p>');
    expect(renderMarkdownToHtml('\n\none\n\n')).toBe('<p>one</p>');
  });

  it('escapes the HTML-significant characters of literal text', () => {
    expect(renderMarkdownToHtml('a & b < c > d "e"')).toBe(
      '<p>a &amp; b &lt; c &gt; d &quot;e&quot;</p>',
    );
  });

  it('raw HTML: script/style blocks drop whole; declined tags escape; allowlisted tags rebuild sanitized', () => {
    // A script BLOCK (tag alone, opening the document) is dropped whole —
    // tag AND program text — exactly what GitHub's sanitizer shows.
    expect(renderMarkdownToHtml('<script>alert(1)</script>')).toBe('');
    // img is allowlisted — the REBUILD keeps the (relative, schemeless)
    // src, drops onerror, and adds the lazy/no-referrer hardening.
    expect(renderMarkdownToHtml('<img src=x onerror=alert(1)>')).toBe(
      '<img src="x" loading="lazy" decoding="async" referrerpolicy="no-referrer">',
    );
  });

  it('raw HTML: the rebuild keeps img alt and ol start (the walk already promised them)', () => {
    // markdownHtmlAttrAllowed has always listed these — the policy just
    // never emitted them, so every pasted image lost its alt text and
    // every pasted numbered list restarted at 1.
    expect(renderMarkdownToHtml('<img src=x alt="a red door">')).toBe(
      '<img src="x" alt="a red door" loading="lazy" decoding="async" referrerpolicy="no-referrer">',
    );
    expect(renderMarkdownToHtml('<ol start="3"><li>late</li></ol>')).toBe(
      '<ol start="3"><li>late</li></ol>',
    );
    // alt is TEXT: it is entity-escaped on emission, never markup.
    expect(renderMarkdownToHtml('<img src=x alt="a &quot;quoted&quot; <b>bold</b>">')).toBe(
      '<img src="x" alt="a &quot;quoted&quot; &lt;b&gt;bold&lt;/b&gt;" loading="lazy" decoding="async" referrerpolicy="no-referrer">',
    );
    // start is NUMERIC: anything but digits drops the attribute.
    expect(renderMarkdownToHtml('<ol start="3,5"><li>x</li></ol>')).toBe('<ol><li>x</li></ol>');
  });

  it('CRLF input behaves like LF', () => {
    expect(renderMarkdownToHtml('a\r\n\r\nb')).toBe('<p>a</p>\n<p>b</p>');
  });

  it('two trailing spaces make a hard break; one does not', () => {
    expect(renderMarkdownToHtml('a  \nb')).toBe('<p>a<br>b</p>');
    expect(renderMarkdownToHtml('a \nb')).toBe('<p>a \nb</p>');
  });

  it('a trailing backslash makes a hard break', () => {
    expect(renderMarkdownToHtml('a\\\nb')).toBe('<p>a<br>b</p>');
  });
});

describe('renderMarkdownToHtml — inline code', () => {
  it('renders code spans', () => {
    expect(renderMarkdownToHtml('use `const x` now')).toBe('<p>use <code>const x</code> now</p>');
  });

  it('a longer run needs a matching longer close', () => {
    expect(renderMarkdownToHtml('``a ` b``')).toBe('<p><code>a ` b</code></p>');
    expect(renderMarkdownToHtml('`no closing')).toBe('<p>`no closing</p>');
  });

  it('code content escapes and folds newlines to spaces', () => {
    expect(renderMarkdownToHtml('`a<b\nc>`')).toBe('<p><code>a&lt;b c&gt;</code></p>');
  });

  it('one padding space is trimmed from both ends, but not all of them', () => {
    expect(renderMarkdownToHtml('` code `')).toBe('<p><code>code</code></p>');
    expect(renderMarkdownToHtml('`  code  `')).toBe('<p><code> code </code></p>');
  });

  it('emphasis markers inside a code span are literal', () => {
    expect(renderMarkdownToHtml('*`*b*`*')).toBe('<p><i><code>*b*</code></i></p>');
  });
});

describe('renderMarkdownToHtml — emphasis', () => {
  it('bold, italic, and both', () => {
    expect(renderMarkdownToHtml('**bold**')).toBe('<p><b>bold</b></p>');
    expect(renderMarkdownToHtml('*em*')).toBe('<p><i>em</i></p>');
    expect(renderMarkdownToHtml('***both***')).toBe('<p><i><b>both</b></i></p>');
  });

  it('underscore flavors match asterisk flavors', () => {
    expect(renderMarkdownToHtml('__bold__')).toBe('<p><b>bold</b></p>');
    expect(renderMarkdownToHtml('_em_')).toBe('<p><i>em</i></p>');
  });

  it("strikethrough takes one or two tildes (github's reading); three is literal", () => {
    expect(renderMarkdownToHtml('~~gone~~')).toBe('<p><s>gone</s></p>');
    expect(renderMarkdownToHtml('~single~')).toBe('<p><s>single</s></p>');
    expect(renderMarkdownToHtml('a ~~~b~~~ c')).toBe('<p>a ~~~b~~~ c</p>');
  });

  it('intraword underscores never emphasise (snake_case stays whole)', () => {
    expect(renderMarkdownToHtml('snake_case_here')).toBe('<p>snake_case_here</p>');
  });

  it('intraword asterisks do emphasise', () => {
    expect(renderMarkdownToHtml('a*b*c')).toBe('<p>a<i>b</i>c</p>');
  });

  it('whitespace edges never open or close emphasis', () => {
    // `* text *` is a LIST in CommonMark (a marker followed by a space) —
    // the list suite pins that; here the no-space forms stay literal.
    expect(renderMarkdownToHtml('** spaced **')).toBe('<p>** spaced **</p>');
    expect(renderMarkdownToHtml('a * b * c')).toBe('<p>a * b * c</p>');
  });

  it('unclosed runs stay literal', () => {
    expect(renderMarkdownToHtml('*just text')).toBe('<p>*just text</p>');
    expect(renderMarkdownToHtml('**just text')).toBe('<p>**just text</p>');
  });

  it('leftover delimiters sit beside the emphasis they helped (the reference side)', () => {
    expect(renderMarkdownToHtml('***x**')).toBe('<p>*<b>x</b></p>');
    expect(renderMarkdownToHtml('**x***')).toBe('<p><b>x</b>*</p>');
  });

  it('emphasis wraps code spans and links', () => {
    expect(renderMarkdownToHtml('**a `code` b**')).toBe('<p><b>a <code>code</code> b</b></p>');
  });

  it('backslash escapes keep a marker literal', () => {
    expect(renderMarkdownToHtml('\\*not em\\*')).toBe('<p>*not em*</p>');
    expect(renderMarkdownToHtml('a \\* b')).toBe('<p>a * b</p>');
  });
});

describe('renderMarkdownToHtml — links & images', () => {
  it('renders links with the safe-href rel', () => {
    expect(renderMarkdownToHtml('[Padify](https://example.com)')).toBe(
      '<p><a href="https://example.com" rel="noopener noreferrer">Padify</a></p>',
    );
  });

  it('link labels render inline markup', () => {
    expect(renderMarkdownToHtml('[**bold link**](https://example.com)')).toBe(
      '<p><a href="https://example.com" rel="noopener noreferrer"><b>bold link</b></a></p>',
    );
  });

  it('mailto, anchors and relative paths pass the gate', () => {
    expect(renderMarkdownToHtml('[a](mailto:x@y.z)')).toContain('href="mailto:x@y.z"');
    expect(renderMarkdownToHtml('[a](#section)')).toContain('href="#section"');
    expect(renderMarkdownToHtml('[a](/path)')).toContain('href="/path"');
  });

  it('javascript: URLs leave the whole construct as literal text', () => {
    expect(renderMarkdownToHtml('[click](javascript:alert(1))')).toBe(
      '<p>[click](javascript:alert(1))</p>',
    );
  });

  it('data: URLs are refused the same way (the link dies; inline HTML still resolves)', () => {
    expect(renderMarkdownToHtml('[x](data:text/html,<b>hi</b>)')).toBe(
      '<p>[x](data:text/html,<b>hi</b>)</p>',
    );
  });

  it('protocol-relative destinations are refused in every dialect — no colon, all danger', () => {
    // '//evil.test' never carries a colon and inherits the DOCUMENT's
    // scheme, port and origin — the phishing primitive on the share
    // viewer. No note legitimately carries one; the whole construct
    // renders as its literal text, exactly like javascript:.
    expect(renderMarkdownToHtml('[clone](//evil.test/phish)')).toBe(
      '<p>[clone](//evil.test/phish)</p>',
    );
    // A backslash resolves as a slash in the browser: '/\evil.test' is
    // '//evil.test' once resolved, and it used to pass the no-colon fast
    // path as "a path". CommonMark unescapes '\e' to 'e', so the escaped
    // destination is spelled with a doubled backslash.
    expect(renderMarkdownToHtml('[clone](/\\evil.test/phish)')).toBe(
      '<p>[clone](/\\evil.test/phish)</p>',
    );
    expect(renderMarkdownToHtml('[clone]( //evil.test/phish )')).toBe(
      '<p>[clone]( //evil.test/phish )</p>',
    );
    // The reference-definition path meets the same verdict.
    expect(renderMarkdownToHtml('[def]: //evil.test/x\n\n[clone][def]')).toBe(
      '<p>[clone][def]</p>',
    );
  });

  it('session-scoped schemes (blob:, about:) are refused in the editor too', () => {
    // A blob: URL is a handle into ONE page session's store — dead after
    // a reload, meaningless in a synced note; about: navigates the
    // browser's own chrome. The preview's own attachment images swap
    // padify-att: for blob URLs AFTER this gate, so no legitimate byte
    // ever carried one through here. The link dies as a blob: link; the
    // refused construct falls to the text pass, where the plain https
    // domain inside it may still autolink (a safe href the gate admits).
    const blob = renderMarkdownToHtml('[b](blob:https://app.test/uuid)');
    expect(blob).not.toContain('href="blob:');
    expect(blob).not.toContain('href="about:');
    expect(blob).toContain('app.test/uuid');
    expect(renderMarkdownToHtml('[a](about:blank)')).not.toContain('href="about:');
  });

  it('the public dialect allowlists explicit schemes — the editor keeps its spec parity', () => {
    // The anonymous island's reading ({ publicViewer: true }): hostile
    // content for strangers on the operator's origin, so an explicit
    // scheme must be http/https/mailto. The editor's own reading keeps
    // the spec-parity denylist — the same irc: autolink stays a link
    // there (render.parity-fixes pins it).
    expect(renderMarkdownToHtml('[ok](https://example.test)', { publicViewer: true })).toContain(
      'href="https://example.test"',
    );
    expect(renderMarkdownToHtml('[mail](mailto:a@b.test)', { publicViewer: true })).toContain(
      'href="mailto:a@b.test"',
    );
    expect(renderMarkdownToHtml('[app](android-app://com.evil/hook)', { publicViewer: true })).toBe(
      '<p>[app](android-app://com.evil/hook)</p>',
    );
    expect(renderMarkdownToHtml('<irc://foo.bar:2233/baz>', { publicViewer: true })).toBe(
      '<p>&lt;irc://foo.bar:2233/baz&gt;</p>',
    );
    // Raw-HTML anchors in the public dialect meet the same allowlist —
    // the rebuild keeps its hardening rel and drops the refused href.
    expect(
      renderMarkdownToHtml('<a href="android-app://com.evil/hook">app</a>', { publicViewer: true }),
    ).toBe('<p><a rel="noopener noreferrer">app</a></p>');
  });

  it('a quoted title rides the anchor as its tooltip', () => {
    expect(renderMarkdownToHtml('[a](https://example.com "Title")')).toBe(
      '<p><a href="https://example.com" title="Title" rel="noopener noreferrer">a</a></p>',
    );
  });

  it('nested brackets survive in the label', () => {
    expect(renderMarkdownToHtml('[a [b] c](https://example.com)')).toContain('>a [b] c</a>');
  });

  it('images render as real <img> tags — lazy, async, referrer-stripped', () => {
    expect(renderMarkdownToHtml('![alt text](https://example.com/i.png)')).toBe(
      '<p><img src="https://example.com/i.png" alt="alt text" loading="lazy" decoding="async" referrerpolicy="no-referrer"></p>',
    );
  });

  it('an image title rides along as the tooltip; a linked image nests inside the anchor', () => {
    expect(renderMarkdownToHtml('![alt](https://example.com/i.png "T")')).toContain('title="T"');
    expect(
      renderMarkdownToHtml('[![badge](https://example.com/b.png)](https://example.com/)'),
    ).toBe(
      '<p><a href="https://example.com/" rel="noopener noreferrer"><img src="https://example.com/b.png" alt="badge" loading="lazy" decoding="async" referrerpolicy="no-referrer"></a></p>',
    );
  });

  it('an unsafe image URL keeps the whole construct as literal text', () => {
    expect(renderMarkdownToHtml('![x](javascript:alert(1))')).toBe(
      '<p>![x](javascript:alert(1))</p>',
    );
    expect(renderMarkdownToHtml('![y](data:image/svg+xml,<svg>)')).toBe(
      '<p>![y](data:image/svg+xml,&lt;svg&gt;)</p>',
    );
  });

  it('the app attachment scheme renders for a well-formed ref — the preview resolves it later', () => {
    expect(renderMarkdownToHtml('![shot](padify-att:att-0123456789abcdef01234567)')).toBe(
      '<p><img src="padify-att:att-0123456789abcdef01234567" alt="shot" loading="lazy" decoding="async" referrerpolicy="no-referrer"></p>',
    );
    // The raw-HTML <img> path meets the same gate (a lone img renders at
    // block level, without the <p> wrapper).
    expect(
      renderMarkdownToHtml('<img src="padify-att:att-0123456789abcdef01234567" alt="raw">'),
    ).toBe(
      '<img src="padify-att:att-0123456789abcdef01234567" alt="raw" loading="lazy" decoding="async" referrerpolicy="no-referrer">',
    );
  });

  it('a malformed attachment ref is refused like any other scheme', () => {
    // The id shape is the gate's to keep: traversal dots, a second colon,
    // junk — none of it is a ref the store could ever answer.
    for (const dest of [
      'padify-att:../../etc',
      'padify-att:att-x',
      'padify-att:att-has:colon',
      'padify-att:att spaces here!!',
    ]) {
      expect(renderMarkdownToHtml(`![x](${dest})`)).toBe(`<p>![x](${dest})</p>`);
    }
  });

  it('an href percent-encodes for the attribute context', () => {
    expect(renderMarkdownToHtml('[x](https://example.com/?q="a&b")')).toContain(
      'href="https://example.com/?q=%22a&amp;b%22"',
    );
  });
});

describe('renderMarkdownToHtml — math', () => {
  it('inline $…$ becomes a padify-math shell carrying the LaTeX', () => {
    expect(renderMarkdownToHtml('$x^2$')).toBe(
      '<p><span class="padify-math" data-latex="x^2" contenteditable="false"></span></p>',
    );
  });

  it('$$…$$ on its own lines becomes a display block wrapper around the shell', () => {
    expect(renderMarkdownToHtml('$$E=mc^2$$')).toBe(
      '<div class="md-math-block"><span class="padify-math" data-latex="E=mc^2" contenteditable="false"></span></div>',
    );
    expect(renderMarkdownToHtml('$$\nE=mc^2\n$$')).toBe(
      '<div class="md-math-block"><span class="padify-math" data-latex="E=mc^2" contenteditable="false"></span></div>',
    );
  });

  it('display math does not wrap in a paragraph (no div-in-p)', () => {
    expect(renderMarkdownToHtml('$$x$$\n\ntext')).toBe(
      '<div class="md-math-block"><span class="padify-math" data-latex="x" contenteditable="false"></span></div>\n<p>text</p>',
    );
  });

  it('\\(…\\) delimiters render inline math', () => {
    expect(renderMarkdownToHtml('\\(x+1\\)')).toBe(
      '<p><span class="padify-math" data-latex="x+1" contenteditable="false"></span></p>',
    );
  });

  it('currency dollars are not math (space edges refuse the match)', () => {
    expect(renderMarkdownToHtml('5$ and 6$')).toBe('<p>5$ and 6$</p>');
    expect(renderMarkdownToHtml('it costs $ 5')).toBe('<p>it costs $ 5</p>');
  });

  it('an unclosed $ is a dollar', () => {
    expect(renderMarkdownToHtml('100% of $5')).toBe('<p>100% of $5</p>');
  });

  it('escaped \\$ stays a dollar', () => {
    expect(renderMarkdownToHtml('\\$5')).toBe('<p>$5</p>');
  });

  it('LaTeX escapes for the attribute context', () => {
    expect(renderMarkdownToHtml('$a"<b>$')).toContain('data-latex="a&quot;&lt;b&gt;"');
  });
});

describe('renderMarkdownToHtml — lists', () => {
  it('renders tight bullet lists', () => {
    expect(renderMarkdownToHtml('- a\n- b')).toBe('<ul>\n<li>a</li>\n<li>b</li>\n</ul>');
    expect(renderMarkdownToHtml('* a\n* b')).toBe('<ul>\n<li>a</li>\n<li>b</li>\n</ul>');
  });

  it('a changed marker kind starts a NEW list (CommonMark — the editor agrees)', () => {
    // Bullet char change: two lists.
    expect(renderMarkdownToHtml('* a\n+ b')).toBe(
      '<ul>\n<li>a</li>\n</ul>\n<ul>\n<li>b</li>\n</ul>',
    );
    // Bullet -> ordered, adjacent: two lists.
    expect(renderMarkdownToHtml('- a\n1. b')).toBe(
      '<ul>\n<li>a</li>\n</ul>\n<ol>\n<li>b</li>\n</ol>',
    );
    // Ordered delimiter change: two lists (the second keeps its own
    // numbering — item "2)" starts a fresh <ol> at 2).
    expect(renderMarkdownToHtml('1. a\n2) b')).toBe(
      '<ol>\n<li>a</li>\n</ol>\n<ol start="2">\n<li>b</li>\n</ol>',
    );
  });

  it('lists of different kinds stay separate across blank lines (no merged <ul>)', () => {
    // The regression: a bullet list, a blank, an ordered list and a task
    // list used to collapse into ONE <ul> — numbers and checkboxes lost.
    const html = renderMarkdownToHtml(
      '- bullet\n\n1. first\n2. second\n\n- [ ] task one\n- [x] task two',
    );
    // Three sibling lists, in order, none swallowing another's items.
    expect(html).toBe(
      '<ul>\n<li>bullet</li>\n</ul>\n<ol>\n<li>first</li>\n<li>second</li>\n</ol>' +
        '\n<ul>\n<li><input type="checkbox" disabled> task one</li>' +
        '\n<li><input type="checkbox" disabled checked> task two</li>\n</ul>',
    );
  });

  it('renders ordered lists, keeping a non-1 start', () => {
    expect(renderMarkdownToHtml('1. a\n2. b')).toBe('<ol>\n<li>a</li>\n<li>b</li>\n</ol>');
    expect(renderMarkdownToHtml('3. a')).toBe('<ol start="3">\n<li>a</li>\n</ol>');
    expect(renderMarkdownToHtml('1) a')).toBe('<ol>\n<li>a</li>\n</ol>');
  });

  it('a marker glued to text is not a list (*emphasis* and -5 stay text)', () => {
    expect(renderMarkdownToHtml('***bold***')).toBe('<p><i><b>bold</b></i></p>');
    expect(renderMarkdownToHtml('-5 degrees')).toBe('<p>-5 degrees</p>');
  });

  it('blank lines between items make the list loose (paragraph wrappers)', () => {
    expect(renderMarkdownToHtml('- a\n\n- b')).toBe(
      '<ul>\n<li><p>a</p></li>\n<li><p>b</p></li>\n</ul>',
    );
  });

  it('indented lines nest as content of their item', () => {
    expect(renderMarkdownToHtml('- a\n  - b')).toBe(
      '<ul>\n<li>a\n<ul>\n<li>b</li>\n</ul></li>\n</ul>',
    );
  });

  it('deeply indented continuation lines belong to the current item', () => {
    expect(renderMarkdownToHtml('- a\n  more text')).toBe('<ul>\n<li>a\nmore text</li>\n</ul>');
  });

  it('a blank line then indented content stays inside the item — and loosens it', () => {
    expect(renderMarkdownToHtml('- a\n\n  more')).toBe(
      '<ul>\n<li><p>a</p>\n<p>more</p></li>\n</ul>',
    );
  });

  it('lazy continuation text joins the item paragraph', () => {
    expect(renderMarkdownToHtml('- a\nlazy')).toBe('<ul>\n<li>a\nlazy</li>\n</ul>');
  });

  it('a shallower marker ends the inner list and starts a sibling of the outer one', () => {
    expect(renderMarkdownToHtml('- a\n  - b\n- c')).toBe(
      '<ul>\n<li>a\n<ul>\n<li>b</li>\n</ul></li>\n<li>c</li>\n</ul>',
    );
  });

  it('task list items render checkboxes with their state', () => {
    expect(renderMarkdownToHtml('- [ ] todo\n- [x] done')).toBe(
      '<ul>\n<li><input type="checkbox" disabled> todo</li>\n<li><input type="checkbox" disabled checked> done</li>\n</ul>',
    );
  });

  it('a fence inside an item becomes a code block inside the li', () => {
    expect(renderMarkdownToHtml('- item\n\n  ```\n  code\n  ```')).toBe(
      '<ul>\n<li><p>item</p>\n<pre><code>code\n</code></pre></li>\n</ul>',
    );
  });

  it('a list interrupts a paragraph', () => {
    expect(renderMarkdownToHtml('text\n- item')).toBe('<p>text</p>\n<ul>\n<li>item</li>\n</ul>');
  });

  it('a star followed by a space is a list item, not broken emphasis', () => {
    // CommonMark: `* not em *` IS a one-item list; the emphasis reading
    // never applies because whitespace edges cannot open.
    expect(renderMarkdownToHtml('* not em *')).toBe('<ul>\n<li>not em *</li>\n</ul>');
  });

  it('empty items are legal and hold only their nested content', () => {
    expect(renderMarkdownToHtml('-\n  nested')).toBe('<ul>\n<li>nested</li>\n</ul>');
  });
});

describe('renderMarkdownToHtml — blockquotes', () => {
  it('renders quoted paragraphs', () => {
    expect(renderMarkdownToHtml('> quoted')).toBe('<blockquote><p>quoted</p></blockquote>');
  });

  it('nested markers nest', () => {
    expect(renderMarkdownToHtml('>> deep')).toBe(
      '<blockquote><blockquote><p>deep</p></blockquote></blockquote>',
    );
  });

  it('lazy continuation joins the quoted paragraph', () => {
    expect(renderMarkdownToHtml('> a\nlazy')).toBe('<blockquote><p>a\nlazy</p></blockquote>');
  });

  it('a blank line closes the quote', () => {
    expect(renderMarkdownToHtml('> a\n\nb')).toBe('<blockquote><p>a</p></blockquote>\n<p>b</p>');
  });

  it('a list inside a quote renders inside it', () => {
    expect(renderMarkdownToHtml('> - a\n> - b')).toBe(
      '<blockquote><ul>\n<li>a</li>\n<li>b</li>\n</ul></blockquote>',
    );
  });
});

describe('renderMarkdownToHtml — tables', () => {
  it('renders a GFM table with alignment', () => {
    expect(renderMarkdownToHtml('| A | B |\n|---|:-:|\n| 1 | 2 |')).toBe(
      '<table>\n<thead>\n<tr><th>A</th><th style="text-align:center">B</th></tr>\n</thead>\n' +
        '<tbody><tr><td>1</td><td style="text-align:center">2</td></tr></tbody>\n</table>',
    );
  });

  it('left and right alignment', () => {
    const html = renderMarkdownToHtml('| A | B |\n|:--|--:|\n| x | y |');
    expect(html).toContain('<th style="text-align:left">A</th>');
    expect(html).toContain('<th style="text-align:right">B</th>');
  });

  it('column counts must agree — otherwise it is a paragraph', () => {
    expect(renderMarkdownToHtml('| A | B |\n|---|\n| 1 |')).toBe('<p>| A | B |\n|---|\n| 1 |</p>');
  });

  it('the delimiter row must be a delimiter row', () => {
    expect(renderMarkdownToHtml('| A |\n| x |\n| 1 |')).toBe('<p>| A |\n| x |\n| 1 |</p>');
  });

  it('escaped pipes stay inside their cell', () => {
    expect(renderMarkdownToHtml('| a \\| b |\n|---|\n| c |')).toContain('<th>a | b</th>');
  });

  it('cells render inline markup', () => {
    expect(renderMarkdownToHtml('| **A** |\n|---|\n| `x` |')).toContain('<th><b>A</b></th>');
  });

  it('extra cells beyond the header are dropped (GFM)', () => {
    const html = renderMarkdownToHtml('| A |\n|---|\n| 1 | 2 |');
    expect(html).toContain('<tr><td>1</td></tr>');
  });

  it('a table interrupts a paragraph (the reference reading)', () => {
    // The fuzzer caught this: micromark (and github.com) start the table
    // wherever the header + delimiter pair stands, even under an open
    // paragraph — the old pin ("cannot interrupt") was the renderer's own
    // invention, and the oracle disagreed.
    const html = renderMarkdownToHtml('text\n| A |\n|---|\n| 1 |');
    expect(html).toContain('<p>text</p>');
    expect(html).toContain('<th>A</th>');
    expect(html).toContain('<td>1</td>');
  });

  it('a failed pair leaves the paragraph flowing', () => {
    // Header 2 cells, delimiter 1: no table — every line stays paragraph.
    expect(renderMarkdownToHtml('text\n| A | B |\n|---|\n| 1 |')).toBe(
      '<p>text\n| A | B |\n|---|\n| 1 |</p>',
    );
  });
});

describe('renderMarkdownToHtml — security invariants', () => {
  it('no tag in the output ever came from the source unexamined (walked invariants)', () => {
    const attacks = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '<a href="javascript:alert(1)">x</a>',
      '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
      '<style>body{background:url(javascript:alert(1))}</style>',
      '![x](javascript:alert(1))',
      '[x](javascript:alert(1))',
      '[x](data:text/html;base64,PHNjcmlwdD4=)',
      '![y](data:image/svg+xml,<svg onload=alert(1)>)',
      '<b onmouseover=alert(1)>hover</b>',
      '```\n</code></pre><script>alert(1)</script>\n```',
      '<a href="jav&#x09;ascript:alert(1)">x</a>',
      '<a href="jav&#x09avascript:alert(1)">x</a>',
      '<div style="background:url(javascript:alert(1))">x</div>',
      '<svg onload=alert(1)>',
    ];
    for (const attack of attacks) {
      const html = renderMarkdownToHtml(attack);
      // The invariant walk is the judge: only allowlisted tags with
      // allowlisted attributes, no smuggled scheme, no event handler.
      expect(walkInvariants(html), attack).toEqual([]);
      expect(html).not.toMatch(/<(script|iframe|style|svg)\b/i);
      // Live tags only — escaped text may show the payload verbatim.
      expect(html).not.toMatch(/<[a-z][^>]*\son(error|mouseover|load)=/i);
      expect(html.toLowerCase()).not.toMatch(/(href|src)="\s*javascript:/i);
    }
  });

  it('every href in the output passed the safe-href gate', () => {
    const html = renderMarkdownToHtml(
      '[a](https://x.com) [b](javascript:alert(1)) [c](data:x) [d](vbscript:x)',
    );
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
    expect(hrefs).toEqual(['https://x.com']);
  });

  it('the only attributes the renderer writes are its own', () => {
    const html = renderMarkdownToHtml(
      '# h\n[x](https://x.com) ![y](https://x.com/i.png) $a$\n- [ ] t\n\n| a |\n|:--|\n| b |\n\nA note[^1].\n\n[^1]: def',
    );
    const attributes = [...html.matchAll(/([\w-]+)="([^"]*)"/g)].map((match) => match[1]);
    expect(new Set(attributes)).toEqual(
      new Set([
        'href',
        'rel',
        'class',
        'data-latex',
        'contenteditable',
        'type',
        'style',
        'id',
        'src',
        'alt',
        'loading',
        'decoding',
        'referrerpolicy',
      ]),
    );

    // The opt-in scroll anchors add exactly one more name — and only
    // when asked (the default render above carries none of them).
    const anchored = renderMarkdownToHtml('# h\n\nbody', { sourceLines: true });
    const anchoredAttributes = [...anchored.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => m[1]);
    expect(anchoredAttributes).toContain('data-sl');
    expect(new Set(anchoredAttributes.filter((name) => name === 'data-sl')).size).toBe(1);
  });
});

describe('renderMarkdownToHtml — footnotes', () => {
  it('renders a reference and its definitions section, pinned exactly', () => {
    expect(renderMarkdownToHtml('A note[^1].\n\n[^1]: The definition.')).toBe(
      '<p>A note<sup class="md-footnote-ref" id="md-fnref-1"><a href="#md-fn-1">1</a></sup>.</p>\n' +
        '<section class="md-footnotes"><hr><ol class="md-footnotes-list">' +
        '<li id="md-fn-1" class="md-footnote-item"><p>The definition.</p>' +
        '<a href="#md-fnref-1" class="md-footnote-backref">↩</a></li>' +
        '</ol></section>',
    );
  });

  it('numbers by first reference, not by label or definition order', () => {
    const html = renderMarkdownToHtml('Second[^b] then first[^a].\n\n[^a]: def a\n[^b]: def b');
    expect(html).toContain('id="md-fnref-1"><a href="#md-fn-1">1</a></sup> then');
    expect(html).toContain('first<sup class="md-footnote-ref" id="md-fnref-2">');
  });

  it('a repeated reference reuses its number', () => {
    const html = renderMarkdownToHtml('One[^x] and again[^x].\n\n[^x]: def');
    expect((html.match(/href="#md-fn-1"/g) ?? []).length).toBe(2);
    expect(html).not.toContain('md-fn-2');
  });

  it('definition text renders through the block pass (markup resolves, HTML sanitizes)', () => {
    const html = renderMarkdownToHtml(
      'A[^1].\n\n[^1]: **Bold** and <img src=x> and [a link](https://x.com)',
    );
    expect(html).toContain(
      '<li id="md-fn-1" class="md-footnote-item"><p><b>Bold</b> and <img src="x" loading="lazy" decoding="async" referrerpolicy="no-referrer"> and <a href="https://x.com" rel="noopener noreferrer">a link</a></p>',
    );
  });

  it('indented continuation lines fold into the definition; a lazy line too', () => {
    const indented = renderMarkdownToHtml('A[^1].\n\n[^1]: first line\n    indented continuation');
    expect(indented).toContain('first line\nindented continuation');
    const lazy = renderMarkdownToHtml('A[^1].\n\n[^1]: first line\nlazy continuation');
    expect(lazy).toContain('first line\nlazy continuation');
  });

  it('a reference without a definition stays literal brackets', () => {
    expect(renderMarkdownToHtml('No def here[^ghost].')).toBe('<p>No def here[^ghost].</p>');
  });

  it('a definition without any reference stays a paragraph', () => {
    const html = renderMarkdownToHtml('[^unused]: a definition with no reference');
    expect(html).toBe('<p>[^unused]: a definition with no reference</p>');
  });

  it('code fences and code spans are immune — a [^1] inside them is a literal', () => {
    const html = renderMarkdownToHtml(
      '`[^1]` inline\n\n```\ncode [^1] inside\n```\n\nReal[^1].\n\n[^1]: def',
    );
    expect(html).toContain('<code>[^1]</code>');
    expect(html).toContain('code [^1] inside');
    expect(html).toContain('class="md-footnote-ref"');
  });

  it('references work inside blockquotes and list items; the section is document-scoped', () => {
    const html = renderMarkdownToHtml(
      '> A quote with a ref[^1].\n\n- item with[^2] a ref\n\n[^1]: first\n[^2]: second',
    );
    expect(html).toContain('<blockquote><p>A quote with a ref<sup');
    expect(html).toContain('<li>item with<sup');
    expect((html.match(/<section class="md-footnotes">/g) ?? []).length).toBe(1);
  });

  it('duplicate definitions: the first wins, the later ones are consumed silently', () => {
    const html = renderMarkdownToHtml('A[^1].\n\n[^1]: the one that counts\n[^1]: the impostor');
    expect(html).toContain('the one that counts');
    expect(html).not.toContain('the impostor');
    expect(html).not.toContain('[^1]:');
  });

  it('a definition interrupts a paragraph (GFM)', () => {
    const html = renderMarkdownToHtml(
      'A paragraph line\n[^1]: not part of the paragraph\n\nB[^1].',
    );
    expect(html).toContain('<p>A paragraph line</p>');
    expect(html).not.toContain('A paragraph line\n');
  });

  it('the section appears at the very end, after every body block', () => {
    const html = renderMarkdownToHtml('Start[^1].\n\n| a |\n| --- |\n| 1 |\n\n[^1]: def');
    expect(
      html.endsWith(
        '<li id="md-fn-1" class="md-footnote-item"><p>def</p><a href="#md-fnref-1" class="md-footnote-backref">↩</a></li></ol></section>',
      ),
    ).toBe(true);
  });
});

describe('renderMarkdownToHtml — pathological nesting', () => {
  it('caps nesting depth: a 900-deep outline renders fast, content preserved', () => {
    // The shape that used to cost ~O(N^3): depth 900 measured 7 s of
    // main-thread block (the word-count pill pays this render on every
    // typing pause). Past the cap the deeper markers degrade to paragraph
    // text — every word must survive, structure flattens.
    const lines: string[] = [];
    for (let depth = 0; depth < 900; depth += 1) {
      lines.push(`${'  '.repeat(depth)}- level ${depth}`);
    }
    const source = lines.join('\n');

    const started = Date.now();
    const html = renderMarkdownToHtml(source);
    const elapsed = Date.now() - started;

    // The content is all there (escaped text of the deepest items).
    expect(html).toContain('level 899');
    expect(html).toContain('level 0');
    // And it rendered in interactive time, not seconds. The budget is
    // 3s, not 0.5s: the regression this guards against measured ~7
    // SECONDS (the pre-cap O(N³) walk), so the wide margin still catches
    // it with 2x to spare — while shared CI runners, which measured
    // 510-530ms green before the torture suite and ~1-2.2s since (the
    // suite's own per-item invariant work is ~40ms locally; the rest is
    // worker contention), stop failing the build on noise (see the
    // worklog's flake notes).
    //
    // 2026-10-30: the walk itself was then de-quadratized — isBlank and
    // indentWidth now decide from the line's END / via Irregexp's native
    // scan, and renderInlineParagraph trims the tail before the join
    // (positionTicks put 93% of a 610ms render on indentWidth's forward
    // space loop alone; a $-anchored tail-trim regex over the joined
    // ~800KB was the other quadratic). Local went 1088ms -> ~150ms; the
    // first CI run of the source-view rework had measured 3359ms — RED
    // on this very assertion. The 3s budget stays: it still separates
    // noise (~0.5s) from the regression it exists to catch (~7s).
    expect(elapsed).toBeLessThan(3000);
    // The cap means far fewer than 900 nested <ul>s.
    const ulCount = (html.match(/<ul>/g) ?? []).length;
    expect(ulCount).toBeLessThan(60);
  });

  it('reasonable nesting (a dozen levels) still renders as real lists', () => {
    const lines: string[] = [];
    for (let depth = 0; depth < 12; depth += 1) {
      lines.push(`${'  '.repeat(depth)}- item ${depth}`);
    }
    const html = renderMarkdownToHtml(lines.join('\n'));
    const ulCount = (html.match(/<ul>/g) ?? []).length;
    expect(ulCount).toBe(12); // every level nests honestly
  });
});

// ---------------------------------------------------------------------------
// sourceLines — the split view's scroll anchors (opt-in only)
// ---------------------------------------------------------------------------

describe('renderMarkdownToHtml — the sourceLines anchors', () => {
  it('is off by default: not a single data-sl in the output', () => {
    const html = renderMarkdownToHtml('# Title\n\npara\n\n- a\n- b');
    expect(html).not.toContain('data-sl');
  });

  it('stamps every top-level block with its 0-based document line', () => {
    const html = renderMarkdownToHtml(
      '# Title\n\nfirst paragraph\nspans two lines\n\n```js\ncode\n```\n\n- one\n- two\n\n> quoted\n\nlast',
      { sourceLines: true },
    );
    // Heading starts at line 0; the paragraph at line 2 (after the blank);
    // the fence at line 5; the list at line 9; the blockquote at line 12;
    // the closing paragraph at line 14.
    expect(html).toContain('<h1 data-sl="0"');
    expect(html).toContain('<p data-sl="2"');
    expect(html).toContain('<pre data-sl="5"');
    expect(html).toContain('<ul data-sl="9"');
    expect(html).toContain('<blockquote data-sl="12"');
    expect(html).toContain('<p data-sl="14"');
  });

  it('setext headings anchor at the paragraph, not the underline', () => {
    const html = renderMarkdownToHtml('intro\n\nthe title\n===', { sourceLines: true });
    expect(html).toContain('<h1 data-sl="2"');
  });

  it('front matter shifts the body anchors by its own lines', () => {
    const html = renderMarkdownToHtml('---\ntitle: x\n---\n\nbody', { sourceLines: true });
    expect(html).toContain('<table data-sl="0"');
    expect(html).toContain('<p data-sl="4"');
  });

  it('container contents never carry anchors — the outer block is the anchor', () => {
    const html = renderMarkdownToHtml('> quote line one\n> continued\n\n- item\n  - nested', {
      sourceLines: true,
    });
    const dataSlCount = (html.match(/data-sl=/g) ?? []).length;
    expect(dataSlCount).toBe(2); // the blockquote + the outer list, nothing inside
  });

  it('tables and thematic breaks anchor at their opening line', () => {
    const html = renderMarkdownToHtml('a | b\n- | -\n1 | 2\n\n---\n\ntail', {
      sourceLines: true,
    });
    expect(html).toContain('<table data-sl="0"');
    expect(html).toContain('<hr data-sl="4"');
    expect(html).toContain('<p data-sl="6"');
  });
});
