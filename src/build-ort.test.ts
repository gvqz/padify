// @vitest-environment node
// The ORT cleanup is a build step, but the guard is load-bearing: deleting
// the emitted wasm without the self-hosted fallback would break transcription.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pruneDuplicateOrtWasm } from '../scripts/build-ort.mjs';

let distDir: string;

beforeEach(() => {
  distDir = mkdtempSync(join(tmpdir(), 'padify-ort-'));
});

afterEach(() => {
  rmSync(distDir, { recursive: true, force: true });
});

function write(rel: string, bytes: number): void {
  const target = join(distDir, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, Buffer.alloc(bytes, 1));
}

describe('pruneDuplicateOrtWasm', () => {
  it('removes the Vite-emitted wasm when the vendor copy exists', () => {
    write('vendor/ort/ort-wasm-simd-threaded.jsep.wasm', 64);
    write('assets/ort-wasm-simd-threaded.jsep-abc123.wasm', 32);
    write('assets/main-abc.js', 8);

    const result = pruneDuplicateOrtWasm(distDir);

    expect(result.removed).toEqual(['ort-wasm-simd-threaded.jsep-abc123.wasm']);
    expect(result.bytes).toBe(32);
    expect(existsSync(join(distDir, 'assets/ort-wasm-simd-threaded.jsep-abc123.wasm'))).toBe(false);
    expect(existsSync(join(distDir, 'vendor/ort/ort-wasm-simd-threaded.jsep.wasm'))).toBe(true);
    expect(existsSync(join(distDir, 'assets/main-abc.js'))).toBe(true);
  });

  it('keeps the emitted wasm when the vendor fallback is missing', () => {
    write('assets/ort-wasm-simd-threaded.jsep-abc123.wasm', 32);

    const result = pruneDuplicateOrtWasm(distDir);

    expect(result.removed).toEqual([]);
    expect(result.kept).toMatch(/vendor/);
    expect(existsSync(join(distDir, 'assets/ort-wasm-simd-threaded.jsep-abc123.wasm'))).toBe(true);
  });
});
