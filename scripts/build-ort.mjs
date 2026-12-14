/**
 * Post-build ORT cleanup — one wasm copy, not two.
 *
 * Vite emits the transformers-bundled `assets/ort-wasm-*.wasm` because the
 * dependency contains a URL reference. The transcription worker never
 * fetches it: it sets `env.backends.onnx.wasm.wasmPaths` to `/vendor/ort/`
 * before constructing the pipeline date, so ORT resolves the wasm next to
 * the self-hosted glue (proved with a worker probe; the vendor path is the
 * only .wasm request). The emitted copy is 20.6 MB of dead deploy weight.
 *
 * The delete is guarded: without the vendor copy, the emitted asset stays
 * (a broken transcription is worse than a fat deploy).
 */
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const VENDOR_WASM = ['vendor', 'ort', 'ort-wasm-simd-threaded.jsep.wasm'];
const EMITTED_WASM = /^ort-wasm-.+\.wasm$/;

/**
 * Deletes the Vite-emitted ORT wasm duplicates, but only when the
 * self-hosted `vendor/ort/` copy exists. Returns what it removed.
 */
export function pruneDuplicateOrtWasm(distDir) {
  const vendorPath = join(distDir, ...VENDOR_WASM);
  if (!existsSync(vendorPath)) {
    return { removed: [], bytes: 0, kept: 'vendor/ort wasm missing' };
  }
  const assetsDir = join(distDir, 'assets');
  if (!existsSync(assetsDir)) {
    return { removed: [], bytes: 0, kept: 'no assets dir' };
  }
  const removed = [];
  let bytes = 0;
  for (const file of readdirSync(assetsDir)) {
    if (!EMITTED_WASM.test(file)) continue;
    const full = join(assetsDir, file);
    bytes += statSync(full).size;
    unlinkSync(full);
    removed.push(file);
  }
  return { removed, bytes, kept: null };
}

if (process.argv[1] && process.argv[1].endsWith('build-ort.mjs')) {
  const distDir = fileURLToPath(new URL('../dist', import.meta.url));
  const result = pruneDuplicateOrtWasm(distDir);
  if (result.removed.length === 0) {
    console.log(`[build-ort] no duplicate wasm removed (${result.kept ?? 'already clean'})`);
  } else {
    console.log(
      `[build-ort] removed ${result.removed.length} duplicate ORT wasm file(s), ${(result.bytes / (1024 * 1024)).toFixed(1)} MB: ${result.removed.join(', ')}`,
    );
  }
}
