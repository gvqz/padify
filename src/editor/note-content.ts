/**
 * Note content helpers — the format-level functions that live above any one
 * consumer: title derivation, the plain-text projection of stored HTML, the
 * legacy single-note migration, and the legacy welcome-prose bytes the
 * boot sweep retires.
 *
 * These grew up inside tabs.ts (the only note consumer there was) and moved
 * out when the cross-domain imports started: white-noise-player reached into
 * tabs.ts for escapeHtml, snapshots for htmlToText, the share layers for
 * deriveTabTitle — every one a thread pulling the tab MODEL into features
 * that only wanted a content projection. The functions are pure (DOM probing
 * only), depend on nothing but the note-types registry and lib/escape, and
 * deliberately take a structural note shape (below) so importing them can
 * never cycle back into tabs.ts.
 */

import { escapeHtml } from '../lib/escape';
import { shortcutLabel } from '../lib/platform';
import {
  contentKindFor,
  DEFAULT_NOTE_TYPE,
  isHtmlContent,
  noteTypeLabel,
  type NoteType,
} from './note-types';

export { escapeHtml };

/**
 * The note fields the content helpers read. `NoteTab` (tabs.ts) satisfies
 * this structurally — the shape is local on purpose so this module never
 * imports the tab model (that would be a cycle: tabs imports this).
 */
export interface TitledNote {
  /** User-provided name; null derives the title from the content. */
  name: string | null;
  /** The note's content, in its type's format. */
  content: string;
  /** The note kind — absent means the default (standard). */
  noteType?: NoteType;
}

const MAX_TITLE_LENGTH = 42;

/**
 * The legacy welcome prose, byte-exact — the welcome amputation (#170).
 * Nothing mints it (fresh installs have started on a blank page since the
 * blank-boot switch), the boot sweep retires any pristine local copy on the
 * next start, and the store holds none (verified 2026-12-24). The bytes
 * stay exported for the sweep's predicate and its tests; the sync layer's
 * seed-twin drop keeps recognizing them as a pulled-row defense. Editing a
 * character here would turn every still-pristine legacy seed into a "real"
 * note — the sweep would miss it, and sync would upload it.
 */
export const LEGACY_WELCOME_HTML = [
  'Welcome! Padify is an offline-capable notepad which is a Progressive Web App.',
  '',
  'The app serves the following features:',
  '',
  '- Your notes are saved in real-time as you type.',
  '- Multiple notes live in the sidebar on the left — plus bold, italic,',
  '  underline and strikethrough formatting that renders right inside the',
  '  editor (right-click to try it).',
  '- Note types: use the arrow beside "New note" to create rich text',
  '  notes with headings, lists, quotes, code blocks and links.',
  '- Voice typing: click the mic in the top bar (or press ' +
    shortcutLabel('alt+v').toLowerCase() +
    ') and just talk.',
  '- Optional cloud sync: click the cloud icon in the top bar to back up',
  '  your notes and pick them up on any other device.',
  '- Signed in? Share any note with a read-only link that expires on its',
  '  own and can be cancelled any time (share icon in the top bar).',
  '- Installable on supported browsers for offline usage.',
  '- "Add To Home Screen" feature on Android-supported devices to launch the app from the home screen.',
  '- Dark mode.',
  '- Privacy-focused - Never collects your precious data.',
  '- Light-weight - Loads almost instantly.',
  '- Writing sessions with a pick-a-duration timer.',
  '- View Note Statistics.',
  '- History: opens on the note you are writing — its versions, newest',
  "  first — with every note's versions and 30 days of deleted notes one",
  '  tab away (the History button in the top bar).',
  '- Fun typing explosion effects — confetti, fireworks, shooting stars and more.',
  '- Optional break reminders after long writing sessions.',
  '- Keyboard shortcuts for common actions.',
  '- Full-screen mode for a distraction-free writing experience.',
  '- Floating window (in supported browsers) to effectively take notes across other apps.',
  '- Download notes as plain text, PDF, HTML, and DOCX file.',
  '- Play music while you write — free song search with no account — plus built-in ambience tracks.',
  '',
  "CAUTION: Since the app stores your notes on your own device, it's",
  'recommended that you take a backup of your notes more often using the',
  '"Download Notes" button or by pressing the "' + shortcutLabel('mod+s') + '" keys.',
  '',
  '<b>Delete this text and start writing your notes</b>',
].join('\n');

/**
 * True when content is the byte-exact legacy welcome prose — the sweep's
 * needle, and the sync layer's seed-twin marker.
 */
export function isLegacyWelcomeHtml(content: string): boolean {
  return content === LEGACY_WELCOME_HTML;
}

/**
 * A pristine legacy welcome seed — the welcome amputation's sweep target
 * (#170): never named, still the default type, byte-exact prose (the same
 * triple the sync layer's seed-twin drop ever recognized). A rename, a
 * type switch, or one typed character makes the note real — and real
 * notes are never swept. Structural on TitledNote, so importing it can
 * never cycle back into tabs.ts.
 */
export function isLegacyWelcomeSeedTab(
  tab: Pick<TitledNote, 'name' | 'noteType' | 'content'>,
): boolean {
  return (
    tab.name === null &&
    (tab.noteType ?? DEFAULT_NOTE_TYPE) === DEFAULT_NOTE_TYPE &&
    isLegacyWelcomeHtml(tab.content)
  );
}

/**
 * Converts the legacy plain-text note (with markdown-style formatting
 * wrappers) into the rich HTML subset the editor stores. Newlines stay as
 * literal \n characters — the editor renders with white-space: pre-wrap.
 */
export function legacyTextToHtml(text: string): string {
  const escaped = escapeHtml(text);

  const unwrap = (pattern: RegExp, tag: string): string =>
    escaped.replace(pattern, (_match, inner: string) => `<${tag}>${inner}</${tag}>`);

  // Order matters: the longer asterisk run (bold) before the single-star
  // italic, underline's `__` before nothing else that clashes.
  return unwrap(/\*\*([^*\n]+?)\*\*/g, 'b')
    .replace(/__([^_\n]+?)__/g, '<u>$1</u>')
    .replace(/~~([^~\n]+?)~~/g, '<s>$1</s>')
    .replace(/\*([^*\n]+?)\*/g, '<i>$1</i>');
}

/** Plain text of a stored HTML snippet (newlines preserved). */
export function htmlToText(html: string, options: { math?: 'latex' | 'skip' } = {}): string {
  const mathMode = options.math ?? 'latex';
  const probe = document.createElement('template');
  probe.innerHTML = html;

  const parts: string[] = [];

  /** Block tags read as line boundaries, like innerText would report them. */
  const BLOCK_TAGS = new Set(['DIV', 'P', 'H1', 'H2', 'H3', 'BLOCKQUOTE', 'PRE', 'LI', 'HR']);

  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.nodeValue ?? '');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return;
    }

    const element = node as HTMLElement;
    if (element.tagName === 'BR') {
      parts.push('\n');
      return;
    }
    if (
      element.tagName === 'AUDIO' ||
      (element.classList && element.classList.contains('padify-voice'))
    ) {
      return;
    }
    // A math shell reads as its LaTeX source (previews/exports get the
    // equation, not KaTeX's markup or nothing) — unless the reader asked
    // to skip them: a TITLE is the note's own words, and `E=mc^2` at the
    // head of a label is the TeX leaking into the name (the November QA
    // pass caught the leak in the wild).
    if (element.classList && element.classList.contains('padify-math')) {
      if (mathMode === 'skip') {
        return;
      }
      parts.push(element.getAttribute('data-latex') ?? '');
      return;
    }
    // Checklist items read with their box state — the plain-text twin of
    // the rendered checkbox.
    if (element.tagName === 'LI') {
      const list = element.parentElement;
      if (list instanceof HTMLElement && list.hasAttribute('data-rich-checklist')) {
        if (parts.length > 0) {
          parts.push('\n');
        }
        parts.push(element.getAttribute('data-checked') === 'true' ? '[x] ' : '[ ] ');
        element.childNodes.forEach(walk);
        return;
      }
    }
    // Table rows read as lines, cells tab-separated (Docs' export shape).
    if (element.tagName === 'TR') {
      if (parts.length > 0) {
        parts.push('\n');
      }
      let cells = 0;
      element.childNodes.forEach((child) => {
        if (child.nodeType === Node.ELEMENT_NODE) {
          const tag = (child as HTMLElement).tagName;
          if (tag === 'TD' || tag === 'TH') {
            if (cells > 0) {
              parts.push('\t');
            }
            cells += 1;
            child.childNodes.forEach(walk);
          }
        }
      });
      return;
    }
    if (BLOCK_TAGS.has(element.tagName)) {
      // Block boundaries read as newlines, like innerText would report them.
      if ((element.textContent ?? '') === '') {
        parts.push('\n');
        return;
      }
      if (parts.length > 0) {
        parts.push('\n');
      }
      element.childNodes.forEach(walk);
      return;
    }
    element.childNodes.forEach(walk);
  };

  probe.content.childNodes.forEach(walk);
  // The styled-caret marker (U+200B) is editor plumbing, not content.
  return parts.join('').replace(/\u200B/g, '');
}

/** Derives the tab label: user name, else the format's own first line. */
export function deriveTabTitle(tab: TitledNote): string {
  if (tab.name && tab.name.trim()) {
    return tab.name.trim();
  }

  // Non-html formats title from their raw content — never from the HTML
  // reading of it (htmlToText would eat the markup-shaped data whole).
  if (!isHtmlContent(tab.noteType)) {
    const kind = contentKindFor(tab.noteType);
    if (kind === 'text') {
      const title = titleFromLines(tab.content.split('\n'));
      if (title) {
        return title;
      }
    }
    return noteTypeLabel(tab.noteType ?? DEFAULT_NOTE_TYPE);
  }

  // The title reads the note's WORDS, not its equations — a math shell's
  // LaTeX must never head a tab label (the TeX-leak fix; the share and
  // export readers keep the latex reading through the default).
  const title = titleFromLines(htmlToText(tab.content, { math: 'skip' }).split('\n'));
  if (title) {
    return title;
  }

  return 'Untitled';
}

/**
 * The first line that can carry a title, cleaned for display — the note
 * naming algorithm the tab strip and the browser tab both ride.
 *
 * Versus the old "first non-empty line, truncated at 42" this skips the
 * furniture a first line so often carries, so notes name themselves the
 * way their author thinks of them:
 *  - markdown scaffolding comes off (`# Heading` → `Heading`, `> quote`
 *    → `quote`, `- item` / `1. item` → `item`, `[x] task` → `task`);
 *  - separator-only lines (`---`, `***`) are skipped, not named after;
 *  - internal whitespace collapses to single spaces;
 *  - a line with no letters or digits (a stray dash, a lone ellipsis)
 *    counts as empty instead of becoming the title;
 *  - long titles cut at a word boundary — no more names ending in half
 *    a word before the ellipsis.
 */
function titleFromLines(lines: string[]): string | null {
  for (const raw of lines) {
    let line = raw.trim();
    if (line === '') {
      continue;
    }

    // Markdown furniture, repeatedly so nested shapes (`> - item`) peel.
    for (;;) {
      const peeled = line
        .replace(/^#{1,6}\s+/, '')
        .replace(/^>\s?/, '')
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+[.)]\s+/, '')
        .replace(/^\[[ xX]\]\s*/, '');
      if (peeled === line) {
        break;
      }
      line = peeled.trim();
    }
    if (line === '') {
      continue;
    }

    // Separator rules (---, ***, ___) and anything without a word
    // character: a title of dashes helps nobody.
    if (/^[-*_\s]+$/.test(line)) {
      continue;
    }
    if (!/[\p{L}\p{N}]/u.test(line)) {
      continue;
    }

    // Every whitespace run — tabs and stray breaks included — becomes one
    // space: a title carrying a raw tab renders as a hole in the chip.
    line = line.replace(/\s+/g, ' ');
    return truncateTitle(line);
  }
  return null;
}

/** Truncates at MAX_TITLE_LENGTH on a word boundary, ellipsis-terminated. */
function truncateTitle(line: string): string {
  if (line.length <= MAX_TITLE_LENGTH) {
    return line;
  }
  const cut = line.slice(0, MAX_TITLE_LENGTH - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const base = lastSpace > MAX_TITLE_LENGTH * 0.5 ? cut.slice(0, lastSpace) : cut;
  return base.replace(/[\s,;:.\-–—!?]+$/, '') + '…';
}
