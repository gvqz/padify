/**
 * QR rendering — the one place the app turns a short URL into a scannable
 * matrix.
 *
 * The encoding math comes from qrcode-generator (MIT, Kazuhiko Arase — the
 * implementation most QR tutorials are based on); what lives here is the
 * RENDERING decision: the library's createSvgTag hardcodes black modules
 * and a fixed pixel size, and the cloud panel needs the QR as a theme-proof
 * white tile — cameras need contrast, so the tile stays white in both
 * themes and the modules stay near-black. Building the SVG from
 * isDark() ourselves keeps that in one small loop and lets the markup stay
 * crisp (shape-rendering: crispEdges) at any CSS size.
 */

import qrcodeFactory from 'qrcode-generator';

/** Error-correction level M: ~15% recoverable damage — ample for a phone
 * camera pointed at a screen; higher levels inflate the matrix for no
 * real-world gain here. */
const ERROR_CORRECTION = 'M' as const;

/**
 * Renders `text` as an inline SVG string: white background, near-black
 * modules, a two-module quiet zone (the scanner's margin). Deterministic
 * for a given input, so the tests can pin structure exactly.
 */
export function qrSvg(text: string): string {
  // Type number 0 = automatic version: the library picks the smallest
  // square that fits the payload at this EC level.
  const qr = qrcodeFactory(0, ERROR_CORRECTION);
  qr.addData(text);
  qr.make();

  const count = qr.getModuleCount();
  const quiet = 2;
  const size = count + quiet * 2;

  let path = '';
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (qr.isDark(row, col)) {
        path += `M${col + quiet} ${row + quiet}h1v1h-1z`;
      }
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" ` +
    `shape-rendering="crispEdges" role="img" aria-label="QR code">` +
    `<rect width="${size}" height="${size}" fill="#ffffff"/>` +
    `<path d="${path}" fill="#111111"/>` +
    `</svg>`
  );
}
