import { describe, expect, it } from 'vitest';
import { sanitizeFileStem, stripExtension } from './file-name';

describe('sanitizeFileStem', () => {
  it('folds forbidden characters, collapses whitespace and keeps the rest', () => {
    expect(sanitizeFileStem('a/b\\c:d*e?f"g<h>i|j')).toBe('a b c d e f g h i j');
    expect(sanitizeFileStem('  spaced    out  ')).toBe('spaced out');
  });

  it('strips control characters and trims dots — the padify-file rule joins (C2)', () => {
    expect(sanitizeFileStem('a\tb\nc')).toBe('a b c');
    expect(sanitizeFileStem('a\u007fb')).toBe('a b');
    expect(sanitizeFileStem('.hidden')).toBe('hidden');
    expect(sanitizeFileStem('.hidden.')).toBe('hidden');
    expect(sanitizeFileStem(null, 'fallback')).toBe('fallback');
  });

  it('caps the stem at the filesystem-safe ceiling', () => {
    // 60 UTF-16 units keep the worst-case UTF-8 encoding (4 bytes per
    // unit) plus the extension under the 255-byte component limit every
    // filesystem enforces — an over-long stem used to fail the download
    // the moment it landed.
    expect(sanitizeFileStem('x'.repeat(500))).toHaveLength(60);
  });

  it('falls back to the caller word when nothing survivable is left', () => {
    expect(sanitizeFileStem('')).toBe('export');
    expect(sanitizeFileStem('///:::***', 'drawing')).toBe('drawing');
  });
});

describe('stripExtension', () => {
  it('drops a matching trailing extension, case-insensitively, and keeps foreign ones', () => {
    expect(stripExtension('note.html', 'html')).toBe('note');
    expect(stripExtension('NOTE.PNG', 'png')).toBe('NOTE');
    expect(stripExtension('archive.tar.gz', 'zip')).toBe('archive.tar.gz');
  });
});
