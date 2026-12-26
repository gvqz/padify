/**
 * file-name.ts — the download family's one file-name rule (C2: there
 * used to be THREE spellings of it — this module's, padify-file.ts's and
 * download-menu.ts's own inline copy — with diverging character classes:
 * the operative export-center rule lacked the control-character and
 * leading-dot trimming padify-file.ts explicitly forbids omitting, and
 * the download menu's had no length cap at all, so an over-long note
 * name sailed past every filesystem's 255-byte component limit). Every
 * export surface now calls this one function; the caller picks the
 * ceiling (60 for stem-plus-extension math, 80 for padify-file's own
 * contract) and the fallback word.
 *
 * The discipline: control characters, path separators and the shell's
 * rude punctuation fold to spaces, runs of whitespace collapse,
 * leading/trailing dots trim (a name of dots is invisible on Windows and
 * hidden on Unix), and an answer that lands empty falls back to the
 * caller's word — 'export' for the center, 'drawing' for the canvas's
 * exports.
 */

/**
 * The stem's character ceiling: 60 UTF-16 units keep the worst-case UTF-8
 * encoding (4 bytes per unit) plus the extension under every filesystem's
 * 255-byte filename-component limit. A stem carved from an over-long note
 * name used to sail past it and the download failed the moment it landed.
 */
const STEM_MAX_CHARS = 60;

/** Strips the characters no download name ever carried — the ONE rule. */
export function sanitizeFileStem(
  raw: string | null,
  fallback = 'export',
  maxChars = STEM_MAX_CHARS,
): string {
  // Matching control characters is the point here, not an accident.
  // eslint-disable-next-line no-control-regex -- a filename must never carry them
  const stripped = (raw ?? '').replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, ' ');
  const stem = stripped
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, maxChars)
    .trim();
  return stem === '' ? fallback : stem;
}

/** Drops a trailing extension equal to the given one — the user typing
 * "note.png" into a stem field must not export "note.png.png". */
export function stripExtension(stem: string, extension: string): string {
  const suffix = `.${extension.toLowerCase()}`;
  return stem.toLowerCase().endsWith(suffix) ? stem.slice(0, -suffix.length) : stem;
}
