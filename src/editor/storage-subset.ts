/**
 * The storage format subset — the single definition of what a note's
 * HTML may be.
 *
 * Every layer that interprets note content reads the format from here:
 * storage load (tabs.ts), the cloud round trip, the share viewer's
 * server-side twin — and the editor itself. The document-model engine
 * parses its live surface through these same rules, so the engine's
 * model can only ever occupy the subset: anything outside it is not
 * representable, which is what makes the engine's output canonical
 * without a cleanup pass.
 *
 * The rules are pure functions over markup — they work identically in
 * the browser, in jsdom (the unit suite) and in a detached document,
 * because they only ever use DOMParser, createElement and innerHTML.
 *
 * The corpus contract for this subset lives in storage-format.test.ts:
 * the canonical form of every construct the subset admits is pinned
 * there as a fixed point of sanitizeNoteHtml. Anything that serializes
 * a note — today the storage sanitizer, tomorrow the model engine's
 * serializer — must emit exactly those forms.
 */

/**
 * The tags a note may contain. Inline tags are the classic formatting
 * subset; the block + link tags are the rich text note vocabulary; sup/sub/
 * hr serve the scripts and rules; the checklist data attributes and the
 * table subset (table/thead/tbody/tr/td/th) complete the Docs-style
 * controls. Everything else is unwrapped to its text on load.
 */
const ALLOWED_TAGS = new Set([
  'B',
  'STRONG',
  'I',
  'EM',
  'U',
  'S',
  'STRIKE',
  'DEL',
  'BR',
  'DIV',
  'SPAN',
  'P',
  'H1',
  'H2',
  'H3',
  'UL',
  'OL',
  'LI',
  'AUDIO',
  'BLOCKQUOTE',
  'PRE',
  'SUP',
  'SUB',
  'HR',
  'A',
  'TABLE',
  'THEAD',
  'TBODY',
  'TR',
  'TD',
  'TH',
]);

/**
 * Tags whose CONTENT is code or metadata, never displayable text — the
 * walk drops the element AND its children instead of unwrapping. The
 * paste path now feeds foreign markup through this sanitizer (styled
 * paste — see app.ts), and unwrapping <script>/<style> would paste the
 * program text itself into the note.
 */
const DROP_CONTENT_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'TITLE',
  'NOSCRIPT',
  'TEMPLATE',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'XMP',
  'TEXTAREA',
  'SELECT',
  'BUTTON',
  'INPUT',
]);

/**
 * Attributes a surviving tag may keep. Everything else is stripped — the
 * editor only ever produces these itself. `href` is gated to safe
 * schemes below; `style` is gated to the property allowlist beneath it;
 * the checklist data attributes are gated to their fixed vocabularies.
 */
const ALLOWED_ATTRS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['A', new Set(['href'])],
  ['SPAN', new Set(['style'])],
  ['DIV', new Set(['style'])],
  ['P', new Set(['style'])],
  ['H1', new Set(['style'])],
  ['H2', new Set(['style'])],
  ['H3', new Set(['style'])],
  ['UL', new Set(['data-rich-checklist'])],
  ['LI', new Set(['style', 'data-checked'])],
  ['BLOCKQUOTE', new Set(['style'])],
  ['PRE', new Set(['style'])],
  ['TD', new Set(['style'])],
  ['TH', new Set(['style'])],
]);

/**
 * The math-shell class and the shape of its stored LaTeX source. A shell
 * survives as exactly `<span class="padify-math" data-latex="…"></span>`
 * — no style, no rendered children, nothing else (see editor/math.ts).
 */
const MATH_CLASS = 'padify-math';
const MATH_LATEX_PATTERN = /^[\s\S]{1,2000}$/;

/**
 * The voice-recording card's vocabulary. A recording survives as exactly
 * `<audio src="padify-att:<id>" data-duration="<ms>"></audio>` — an empty
 * element (fallback children are never ours), its bytes living in the
 * attachment store like every image's. The src gate is the attachment
 * scheme ONLY: no external audio URL ever renders, and a foreign or
 * malformed src drops the whole element (there is no text inside an
 * audio tag worth unwrapping).
 *
 * The id shape is inlined because this module must stay import-free (the
 * share viewer's sanitizer is generated from this single file by
 * scripts/build-share.mjs, which transforms it without bundling). The
 * shape — `[A-Za-z0-9_-]{8,64}` — is shared/wire.ts's ATTACHMENT_ID_SOURCE;
 * share-sanitizer.corpus.test.ts keeps the inline copy and the wire's
 * pattern agreeing on the same strings.
 */
const VOICE_SRC_PATTERN = /^padify-att:([A-Za-z0-9_-]{8,64})$/;
const VOICE_DURATION_PATTERN = /^\d{1,8}$/;

/**
 * The live wrapper's class (figure.padify-voice — see editor/voice-notes.ts):
 * the paint pass wraps the stored audio in chrome the browser can actually
 * show (the UA stylesheet hides a bare controls-less audio behind an
 * !important no author rule beats), and this vocabulary is what keeps that
 * chrome out of storage — the walk admits the wrapper's AUDIO child and
 * drops every other byte of the wrapper. Like the math shell's class, the
 * name is part of the format contract.
 */
const VOICE_CLASS = 'padify-voice';

/**
 * Data-attribute values that may survive, by attribute. The checklist mark
 * is a boolean flag and the item state a boolean pair — anything else is a
 * crafted payload, not editor output.
 */
const ALLOWED_DATA_ATTR_VALUES: ReadonlyMap<string, RegExp> = new Map([
  ['data-rich-checklist', /^true$/],
  ['data-checked', /^(true|false)$/],
]);

/**
 * CSS a stored note may keep, split by tag class. The editor only ever
 * produces these declarations itself (the Docs-style controls), but notes
 * also come back from storage and cloud sync — the allowlist is the wall
 * that keeps a crafted payload from carrying url()/expression() or layout
 * hijacks into the surface.
 */
const COLOR_VALUE_PATTERN =
  /^(#[0-9a-f]{3,8}|rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(,\s*(0?\.\d+|1)\s*)?\)|[a-z]+)$/i;
const FONT_FAMILY_VALUE_PATTERN = /^[-a-z0-9\s,'’]{1,120}$/i;

const INLINE_STYLE_PROPS: ReadonlyMap<string, RegExp> = new Map([
  ['color', COLOR_VALUE_PATTERN],
  ['background-color', COLOR_VALUE_PATTERN],
  ['font-size', /^\d+(\.\d+)?(px|pt)$/],
  ['font-family', FONT_FAMILY_VALUE_PATTERN],
]);

const BLOCK_STYLE_PROPS: ReadonlyMap<string, RegExp> = new Map([
  ['text-align', /^(left|center|right|justify)$/i],
  ['margin-left', /^\d+(\.\d+)?px$/],
]);

function sanitizeStyle(raw: string, inline: boolean): string | null {
  const allowed = inline ? INLINE_STYLE_PROPS : BLOCK_STYLE_PROPS;
  const kept: string[] = [];
  for (const declaration of raw.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    const prop = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration.slice(colon + 1).trim();
    const pattern = allowed.get(prop);
    if (pattern && pattern.test(value)) {
      // "background-color: transparent" carries no information — the
      // default — and native block merges (Chromium's Backspace) litter
      // the merged run with it. Dropping it at the wall keeps merges
      // from seeding the note with dead spans.
      if (prop === 'background-color' && /^transparent$/i.test(value)) {
        continue;
      }
      kept.push(`${prop}: ${value}`);
    }
  }
  return kept.length > 0 ? kept.join('; ') : null;
}

/**
 * Link schemes a stored href may never use. `javascript:`/`data:`/
 * `vbscript:` execute code or embed content in the page — refused
 * absolutely. `padify-att:` is the markdown side's attachment scheme:
 * VALID refs return through safeHrefForMarkdown's own attachment gate
 * before this judgment ever runs, so anything arriving here is a
 * malformed ref — refused, exactly as it always was. `file:` is the
 * local-resource scheme (the browser blocks the navigation anyway; the
 * hostile corpus still calls it the enemy — refused, belt and braces).
 *
 * Every OTHER scheme that parses as a URI scheme (RFC 3986 grammar:
 * letters, then letters/digits/+/-/.  — `irc:`, `tel:`, `magnet:`,
 * `xmpp:`, even `made-up-scheme:`) is allowed in the EDITOR dialect: the
 * browser hands an unknown scheme to an external handler or refuses it,
 * it never resolves against the app's own origin, and the spec's autolink
 * grammar plus GitHub's rendered autolinks both judge by shape, not by a
 * growling allowlist (the G5 parity tranche — spec ex. 592–596 render as
 * links). The PUBLIC dialect inverts this judgment — see
 * PUBLIC_HREF_SCHEMES below.
 */
/** The scheme NAMES an href may never carry (the executors + the
 * attachment scheme's malformed refs + the local-resource scheme the
 * hostile corpus defines as the enemy — see the block comment above),
 * plus the OS-HANDLER HIJACKERS: `intent:` (Android app intents with
 * EXTRA fields), `market:` (Play Store installs), `ms-msdt:` /
 * `search-ms:` / `ms-word:`-style Office and Windows-Search protocol
 * launches, and `view-source:` (Chrome's chrome:// escape hatch — a
 * view-source:javascript: chain once reached script execution). None of
 * them render content in the page — they hand the string to the OPERATING
 * SYSTEM, whose handler is an app, a store listing or an Office document.
 * A note that carries one is a click away from launching whatever the
 * user's machine associates with that scheme; the subset refuses them
 * exactly like the script executors, keeping the link's text. */
const REFUSED_HREF_SCHEMES = new Set([
  'javascript',
  'data',
  'vbscript',
  'file',
  'padify-att',
  'intent',
  'market',
  'ms-msdt',
  'search-ms',
  'view-source',
  'chrome',
  'moz-extension',
  'extension',
  // Session-scoped / local-resource families the format cannot reason
  // about: a `blob:` URL is a handle into ONE page session's store (it is
  // dead bytes after a reload, let alone a sync), and `about:` navigates
  // the browser's own chrome. A note legitimately carries neither — the
  // preview's resolver swaps `padify-att:` refs for blob URLs at RENDER
  // time, after this gate — so both are refused rather than admitted by
  // omission (the last denylist family the design had no opinion on).
  'blob',
  'about',
]);

/**
 * The PUBLIC dialect's scheme allowlist — the anonymous share viewer's
 * answer to "what may a link be". A denylist never covers the schemes
 * that do not exist yet, and the viewer renders hostile content for
 * strangers on the operator's origin: an `android-app:` deep link or a
 * next year's handler scheme fires from a document users read as inert
 * content. The gate inverts there: http/https/mailto only, everything
 * else with an explicit scheme renders as its literal text. The editor
 * keeps the spec-parity denylist above (autolinks stay links, parity
 * ex. 592–596) — its reader is the signed-in author of the note.
 */
const PUBLIC_HREF_SCHEMES = new Set(['http', 'https', 'mailto']);

/** Scheme grammar — a href whose colon opens this shape carries a scheme. */
const HREF_SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

function hrefAllowed(href: string, publicViewer = false): boolean {
  // Browsers strip leading whitespace before they sniff a scheme or a
  // protocol-relative origin, so the judgment strips first.
  const trimmed = href.trim();
  // Browsers read a backslash as a slash in http(s) URLs, so the checks
  // below judge the normalized spelling: '/\\evil.com' is '//evil.com'
  // the moment the browser resolves it, and it sailed through the
  // root-relative door below as "a path".
  const normalized = trimmed.replace(/\\/g, '/');
  // Protocol-relative ('//host/path') inherits the DOCUMENT's scheme and
  // rides the page's origin context: on the share viewer that is the
  // phishing primitive the allowlist exists for ([link](//evil.com/clone)
  // inheriting scheme, port and origin). No note legitimately carries
  // one — refused in BOTH dialects, before the relative-path door.
  if (normalized.startsWith('//')) {
    return false;
  }
  if (normalized.startsWith('#') || normalized.startsWith('/')) {
    return true; // fragments and root-relative paths — no scheme, no danger
  }
  const scheme = HREF_SCHEME.exec(trimmed);
  if (scheme !== null) {
    const name = scheme[1]!.toLowerCase();
    if (publicViewer) {
      return PUBLIC_HREF_SCHEMES.has(name); // allowlist — the anonymous island
    }
    return !REFUSED_HREF_SCHEMES.has(name); // spec-parity denylist — the editor
  }
  // A colon that is not scheme grammar (a space, a leading digit — the
  // browser could still sniff it) stays refused, exactly as before.
  return false;
}

/**
 * Rendering-only variations of the storage policy. The DEFAULT is the
 * storage format itself (what the editor writes and reloads); read-only
 * renderers — today the public share viewer, whose sanitizer is GENERATED
 * from this file by scripts/build-share.mjs — pass options to adapt the
 * same policy for display.
 */
export interface SanitizeOptions {
  /**
   * Hardens surviving anchors for read-only rendering: target="_blank"
   * plus rel="noopener noreferrer nofollow". The stored format never
   * carries these (they are presentation, not content), so the option
   * exists for surfaces that render unknown-safe markup to third parties.
   */
  hardenLinks?: boolean;
  /**
   * Renders math shells as their LaTeX source text instead of keeping the
   * empty `<span class="padify-math" data-latex="…">` shell. A read-only
   * viewer without KaTeX would otherwise show nothing where an equation
   * belongs — the shell is a storage container, not a display form.
   */
  mathToText?: boolean;
  /**
   * The ANONYMOUS island dialect (the generated share viewer's call sites
   * all set this): an explicit scheme must be http/https/mailto — the
   * allowlist, not the editor's spec-parity denylist, decides. A share
   * page renders hostile content to strangers on the operator's origin;
   * unknown and OS-handler schemes (`android-app:`, next year's browser
   * scheme) render as literal text there. The editor's own reading of a
   * note never sets this.
   */
  publicViewer?: boolean;
}

/**
 * The one safe-href gate: drops javascript:/data:/vbscript: and friends
 * (the anchor keeps its text, just without a target). Exported since the
 * Markdown renderer appeared — its preview links pass the same bar the
 * stored subset does, and a second copy of the pattern would drift.
 */
export function sanitizeHref(raw: string, publicViewer = false): string | null {
  const href = raw.trim();
  return href.length > 0 && hrefAllowed(href, publicViewer) ? href : null;
}

/**
 * Strips stored HTML down to the formatting subset the editor produces:
 * known inline/block tags survive (with their one allowed attribute where
 * declared), everything else is unwrapped to its text. Guards the innerHTML
 * round-trip against stray markup.
 *
 * With no options this is the storage-format canonicalizer (what a note's
 * HTML IS); with the SanitizeOptions flags it is also the read-only render
 * policy — one allowlist, two dialects, and the public share viewer's copy
 * is generated from this source (scripts/build-share.mjs) so the two can
 * never drift apart again.
 */
export function sanitizeNoteHtml(html: string, options: SanitizeOptions = {}): string {
  // One-entry memo. The sanitize pass is a whole-document DOMParser run,
  // and a single 500ms typing pause used to pay it multiple times for the
  // SAME bytes: absorb parses+sanitizes, getHtml re-sanitizes the model's
  // serialization, the label path re-sanitizes the stored string again.
  // Pure function, identical input — the memo only skips redundant work.
  // (Different options always miss: they produce different dialects.)
  const memoKey = `${options.hardenLinks ? 'H' : ''}${options.mathToText ? 'M' : ''}${
    options.publicViewer ? 'P' : ''
  }\u0000${html}`;
  if (memo?.key === memoKey) {
    return memo.value;
  }

  const parsed = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');

  const walk = (node: Node): Node[] => {
    if (node.nodeType === Node.TEXT_NODE) {
      return [node];
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return [];
    }

    const element = node as HTMLElement;

    // Code/metadata elements vanish whole — their text is a program or a
    // stylesheet, never the note's words (see DROP_CONTENT_TAGS).
    if (DROP_CONTENT_TAGS.has(element.tagName)) {
      return [];
    }

    /**
     * The voice-card admission, shared by the two shapes that carry it:
     * a bare AUDIO tag and the live wrapper's audio child. Gated src,
     * capped duration, empty element — a forged card (any foreign src,
     * any smuggled attribute) drops whole; there is nothing inside one
     * worth unwrapping to text.
     */
    const admitVoiceCard = (): Node[] => {
      const audio = element.tagName === 'AUDIO' ? element : element.querySelector('audio');
      if (!audio) {
        return [];
      }
      const src = audio.getAttribute('src') ?? '';
      if (!VOICE_SRC_PATTERN.test(src)) {
        return [];
      }
      const card = document.createElement('AUDIO');
      card.setAttribute('src', src);
      const duration = audio.getAttribute('data-duration');
      if (duration !== null && VOICE_DURATION_PATTERN.test(duration)) {
        card.setAttribute('data-duration', duration);
      }
      return [card];
    };

    // The voice card's live wrapper — judged BEFORE the unwrap verdict
    // below, so the chrome never walks out as text (see VOICE_CLASS).
    if (element.tagName === 'FIGURE' && element.classList.contains(VOICE_CLASS)) {
      return admitVoiceCard();
    }

    const children: Node[] = [];
    element.childNodes.forEach((child) => {
      children.push(...walk(child));
    });

    if (!ALLOWED_TAGS.has(element.tagName)) {
      return children;
    }

    const clone = document.createElement(element.tagName);

    // Voice recordings are their own vocabulary (like the math shells):
    // the bare stored form.
    if (element.tagName === 'AUDIO') {
      return admitVoiceCard();
    }

    // Math shells are their own vocabulary: fixed class + capped LaTeX
    // source, rendered children never store (the shell is the truth).
    if (element.tagName === 'SPAN' && element.classList.contains(MATH_CLASS)) {
      const latex = element.getAttribute('data-latex') ?? '';
      if (latex === '') {
        // No source at all — a forged or hand-damaged shell: unwrap to
        // whatever content it carried (the old behavior).
        return children;
      }
      if (!MATH_LATEX_PATTERN.test(latex)) {
        // Over-cap source can't keep the shell invariant — but the user's
        // equation must not silently vanish either (it rendered live, then
        // the next save deleted it). Degrade to the equation's source
        // text, exactly like the mathToText reader path below.
        return [document.createTextNode(latex)];
      }
      if (options.mathToText) {
        // A reader without KaTeX gets the equation's source, not an
        // invisible empty span (what the shell renders as, unpainted).
        return [document.createTextNode(latex)];
      }
      clone.setAttribute('class', MATH_CLASS);
      clone.setAttribute('data-latex', latex);
      return [clone];
    }

    const allowedAttrs = ALLOWED_ATTRS.get(element.tagName);
    if (allowedAttrs) {
      allowedAttrs.forEach((attr) => {
        const value = element.getAttribute(attr);
        if (value === null) {
          return;
        }
        if (attr === 'href') {
          const safe = sanitizeHref(value, options.publicViewer === true);
          if (safe !== null) {
            clone.setAttribute(attr, safe);
            if (options.hardenLinks) {
              // Read-only rendering: the link opens in its own tab, walled
              // off from the viewer's origin and followed without leaking
              // the share URL as a referrer.
              clone.setAttribute('target', '_blank');
              clone.setAttribute('rel', 'noopener noreferrer nofollow');
            }
          }
          return;
        }
        if (attr === 'style') {
          const safe = sanitizeStyle(value, element.tagName === 'SPAN');
          if (safe !== null) {
            clone.setAttribute(attr, safe);
          }
          return;
        }
        const dataPattern = ALLOWED_DATA_ATTR_VALUES.get(attr);
        if (dataPattern) {
          if (dataPattern.test(value)) {
            clone.setAttribute(attr, value);
          }
          return;
        }
        clone.setAttribute(attr, value);
      });
    }

    children.forEach((child) => clone.appendChild(child));
    return [clone];
  };

  const container = parsed.body;
  const out: Node[] = [];
  container.childNodes.forEach((child) => out.push(...walk(child)));

  const fragment = document.createElement('template');
  out.forEach((node) => fragment.content.appendChild(node));
  const value = fragment.innerHTML;
  memo = { key: memoKey, value };
  return value;
}

/** The one-entry memo behind sanitizeNoteHtml (see the comment there). */
let memo: { key: string; value: string } | null = null;
