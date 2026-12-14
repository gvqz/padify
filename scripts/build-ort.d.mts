/** Type declarations for scripts/build-ort.mjs, consumed by its test. */

export interface OrtPruneResult {
  removed: string[];
  bytes: number;
  kept: string | null;
}

export declare function pruneDuplicateOrtWasm(distDir: string): OrtPruneResult;
