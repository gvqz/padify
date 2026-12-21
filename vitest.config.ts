import { defineConfig } from 'vitest/config';
import { EXCALIDRAW_VENDOR_ALIASES } from './vite.config';

// Test setup for the Padify client. Kept separate from vite.config.ts on
// purpose: the build config carries SW/deploy concerns tests don't need —
// but vitest REPLACES vite.config entirely when this file exists, so the
// one thing it must carry over is the vendored-vendor alias table: the
// scene-format pin (editor/drawing/scene-pin.test.ts) imports
// '@excalidraw/excalidraw' directly, and that name only resolves onto the
// vendored source tree (nothing installs it from npm anymore).
//
// jsdom is required because some "survivor" modules (tabs.ts sanitization,
// htmlToText) operate on real DOM APIs (DOMParser, document.createElement).
export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts', 'shared/**/*.test.ts'],
    reporters: 'default',
    // Node 25+ ships the experimental Web Storage API default-on, so the
    // native localStorage/sessionStorage land in the worker before jsdom
    // (and the editor specs' fake-indexeddb) can install their own — the
    // editor characterization specs then die on the half-initialized
    // storage ("Cannot read properties of undefined (reading 'clear')",
    // 319 failures under 26.15.0, measured 2026-12-16; see SANDBOX_QUIRKS
    // §9). The flag restores the pre-25 shape and is a recognized no-op on
    // 22.4+ and 24, so one config serves every Node the repo runs. The
    // flags must ride each pool's poolOptions — a top-level test.execArgv
    // is not honored by the worker pools.
    poolOptions: {
      forks: { execArgv: ['--no-experimental-webstorage'] },
      threads: { execArgv: ['--no-experimental-webstorage'] },
    },
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['src/**/*.test.ts', 'src/**/__fixtures__/**'],
      // `all: true` counts every source file, tested or not: the
      // untested set is the POINT of the report — 15.5k LOC of it was
      // invisible until the 2026-12-21 review counted by hand.
      all: true,
      reporter: ['text-summary', 'lcov'],
      // The ratchet. Baseline 2026-12-21: 66.19 lines / 82.48 branches /
      // 81.97 functions; the floor sits ~1 point under it. Raise the
      // floor only when the number genuinely moved up — never to hide a
      // regression (the same discipline qa/perf/README.md teaches for
      // perf budgets). `npm run test:coverage` runs with it; the plain
      // `npm run test` never loads coverage at all.
      thresholds: { lines: 65, statements: 65, branches: 81, functions: 80 },
    },
  },
  resolve: {
    alias: EXCALIDRAW_VENDOR_ALIASES,
  },
});
