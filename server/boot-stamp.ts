/**
 * The boot build stamp — read EAGERLY, once, when the importing module
 * loads. Never lazily on the first request.
 *
 * This is its own module because it is the one read whose TIMING is a
 * security property of the deploy, not an implementation detail: the
 * deploy script stamps the box's tree with the commit it just uploaded,
 * restarts the server, and verifies by polling /api/health until
 * `build` names that commit. A lazily cached stamp is a lying green
 * light — a long-running process that has never served a health request
 * reads whatever the stamp file says NOW, so a deploy that just stamped
 * the box heard the OLD process answer the NEW build id, called the
 * restart verified, and moved on while the box still ran the previous
 * code. That is exactly the 2026-12-01 outage's false green
 * (qa/evidence/incident-2026-12-01.md, link 3): the deploy verified
 * green, the platform recycled the process minutes later, the fresh
 * boot crashed on a schema the manifest never shipped, and the API went
 * dark for an hour. Eager, the stamp is the build this boot actually
 * started with; every later read is the deploy's stamp, and the
 * difference between them is exactly what `stale` means.
 *
 * (Pinned by src/server-health-stamp.test.ts — the eager capture and
 * the stale reporting are regression tests, not folklore.)
 */
import { readFileSync } from 'node:fs';

/** The boot's OWN build id — call ONCE, at module load, and store the
 * result for the process's lifetime. This is the read whose eager
 * timing the false-green story above is about. */
export function readBootStamp(): string | null {
  return readStampFile();
}

/** The stamp file's CURRENT content — safe to call per request: a
 * deploy may have re-stamped the tree since this process booted, and
 * the difference from the boot stamp is exactly what `stale` means. */
export function readCurrentStamp(): string | null {
  return readStampFile();
}

/** The stamp file the deploy writes next to the source it uploads.
 * Absent outside a deploy-stamped tree (dev, CI) → null. */
function readStampFile(): string | null {
  try {
    return readFileSync(new URL('./.build-id', import.meta.url), 'utf8').trim() || null;
  } catch {
    return null;
  }
}
