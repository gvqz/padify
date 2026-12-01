import { describe, expect, it } from 'vitest';
import { qrSvg } from './qr';

// The QR wrapper's contract is structural: the same text renders the same
// matrix, the tile is white with near-black modules (cameras need
// contrast — see qr.ts), and the geometry is a valid QR square (21 + 4k
// modules for version k, plus the quiet zone). Real scannability is pinned
// end-to-end by the e2e pairing spec, which reads the code's digits — the
// matrix itself is exercised here.

describe('qrSvg', () => {
  it('is deterministic for the same input', () => {
    expect(qrSvg('https://padify.test/#pair=384512')).toBe(
      qrSvg('https://padify.test/#pair=384512'),
    );
  });

  it('renders a white tile with near-black modules and a quiet zone', () => {
    const svg = qrSvg('pair');
    expect(svg).toContain('<rect width="');
    expect(svg).toContain('fill="#ffffff"');
    expect(svg).toContain('fill="#111111"');
    expect(svg).toContain('shape-rendering="crispEdges"');
  });

  it('sizes the square to a legal QR version plus the quiet zone', () => {
    // 14 bytes is version 1's capacity at EC M: 21 modules + 2×2 quiet
    // zone. One byte more pushes the encoder to version 2: 25 + 4 = 29.
    expect(qrSvg('A'.repeat(14))).toMatch(/viewBox="0 0 25 25"/);
    expect(qrSvg('A'.repeat(21))).toMatch(/viewBox="0 0 29 29"/);
  });

  it('encodes longer payloads (the pairing URL) without complaint', () => {
    const url = 'https://padify.example/app/index.html#pair=123456';
    const svg = qrSvg(url);
    expect(svg).toMatch(/viewBox="0 0 \d+ \d+"/);
    // The path carries at least one dark module — a 0-length path would
    // mean the encoder silently emitted a blank tile.
    expect(svg).toMatch(/<path d="M\d+ \d+h1v1h-1z/);
  });
});
