/**
 * The e2e suite's global teardown — wired via the config's
 * `globalTeardown` key (playwright.config.ts), replacing the named
 * export that used to live in the config file itself: Playwright only
 * resolves the CONFIG KEY (a path — lib/common/index.js resolveScript
 * over userConfig.globalTeardown), never a function exported from the
 * config module, so the cleanup this file carries silently never ran
 * and every run leaked its padify-e2e-* scratch directory (the
 * throwaway API database included).
 */
import { rmSync } from 'node:fs';

export default function globalTeardown(): void {
  const runDir = process.env.PADIFY_E2E_RUN_DIR;
  if (!runDir) {
    // The config module always sets it before the suite starts; a miss
    // means the wiring changed — say so instead of failing silently.
    console.warn('[padify-e2e] no PADIFY_E2E_RUN_DIR — nothing to clean up');
    return;
  }
  rmSync(runDir, { recursive: true, force: true });
}
