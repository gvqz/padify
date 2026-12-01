#!/usr/bin/env bun
/**
 * Boot smoke — start the real API the way production starts it, and
 * prove it listens, answers, and stays alive.
 *
 * WHY THIS EXISTS (the 2026-12-01 outage, prevention item): the pairing
 * push passed every CI check — 2,185 unit tests, e2e against a live API
 * — yet cold-booted DEAD on the box: its boot sweep threw on a table the
 * deployed schema lacked, the uncaught throw died before Bun.serve, and
 * the platform's start backoff kept the API dark for an hour. Nothing in
 * the pipeline ever booted the server the way the box boots it.
 *
 * The e2e suite does boot the real API, but with the dev shape: no
 * PATH_PREFIX, no $IP. This smoke runs the PRODUCTION shape —
 * PATH_PREFIX=/padifyapi (apache fronts the API at that subpath; the
 * server strips it itself), IP/PORT from env (how PaaS supervisors hand
 * over the listen address) — against a throwaway SQLite file, then:
 *
 *   1. polls the production URL shape .../padifyapi/api/health until it
 *      answers 200 ok:true (a boot that dies before Bun.serve never
 *      answers, and the poll times out red);
 *   2. asserts an unknown path under the prefix 404s — the router, not
 *      just the socket, is wired;
 *   3. sleeps a liveness window and probes again — a boot task that
 *      throws AFTER the first answer still kills the process, and this
 *      catches it;
 *   4. SIGTERMs and requires a clean exit — the drain path (a half-
 *      finished sync push must never be cut mid-flight) is production
 *      behavior too.
 *
 * Zero npm dependencies — needs only the `bun` on PATH. CI runs this as
 * a gate job BEFORE the deploy workflow fires, so a commit that boots
 * dead can never reach the box. Local: `npm run boot:smoke`.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = 4199;
const PREFIX = '/padifyapi';
const BOOT_TIMEOUT_MS = 15_000;
const POLL_EVERY_MS = 300;
const LIVE_WINDOW_MS = 3_000;
const EXIT_TIMEOUT_MS = 12_000;

let failures = 0;
const fail = (message) => {
  failures++;
  console.error(`[boot-smoke] FAIL ${message}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probe(pathname) {
  const response = await fetch(`http://127.0.0.1:${PORT}${pathname}`);
  let body = null;
  try {
    body = await response.json();
  } catch {
    // non-JSON bodies fail their assertions where it matters
  }
  return { status: response.status, body };
}

async function main() {
  const work = await mkdtemp(join(tmpdir(), 'padify-boot-smoke-'));
  const child = spawn('bun', ['server/index.ts'], {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      // The production shape — the box's supervisor hands the listen
      // address over as IP/PORT, apache fronts the API at /padifyapi,
      // and the throwaway DB file stands in for Turso's HTTP libSQL
      // (same wire shape the e2e suite uses, never a real database).
      IP: '127.0.0.1',
      PORT: String(PORT),
      PATH_PREFIX: PREFIX,
      TURSO_DATABASE_URL: `file:${join(work, 'smoke.db')}`,
    },
  });
  const output = [];
  child.stdout.on('data', (d) => output.push(d));
  child.stderr.on('data', (d) => output.push(d));
  const dumpTail = () => {
    const text = Buffer.concat(output).toString('utf8').trim();
    console.error(`[boot-smoke] --- server output (tail) ---
${text.slice(-2000) || '(empty)'}`);
  };

  try {
    // 1. Boot: poll the production URL shape until it answers ok:true.
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    let health = null;
    let lastError = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        break; // died before ever answering — the outage's exact shape
      }
      try {
        const attempt = await probe(`${PREFIX}/api/health`);
        if (attempt.status === 200 && attempt.body?.ok === true) {
          health = attempt;
          break;
        }
        lastError = `status ${attempt.status}`;
      } catch (error) {
        lastError = error?.code ?? String(error);
      }
      await sleep(POLL_EVERY_MS);
    }
    if (!health) {
      dumpTail();
      fail(
        child.exitCode !== null
          ? `the server DIED BEFORE ANSWERING (exit ${child.exitCode}) — the 2026-12-01 boot-crash shape (last poll error: ${lastError})`
          : `health never answered ok:true within ${BOOT_TIMEOUT_MS} ms (last poll error: ${lastError})`,
      );
      process.exit(1);
    }
    console.log(
      `[boot-smoke] health answers under the production prefix (${PREFIX}/api/health → 200 ok:true)`,
    );

    // 2. The router is wired, and the prefix is stripped: an unknown
    //    non-API path 404s, while an unknown /api path answers 401
    //    (anonymous) — unknown must not mean unprobed, that auth gate
    //    running is itself production behavior worth pinning.
    const notApi = await probe(`${PREFIX}/not-under-the-api`);
    if (notApi.status !== 404) {
      fail(`unknown non-API path answered ${notApi.status}, expected 404`);
    }
    const unknownApi = await probe(`${PREFIX}/api/not-a-route`);
    if (unknownApi.status !== 401) {
      fail(
        `unknown anonymous API path answered ${unknownApi.status}, expected 401 (the auth gate must run even on unknown paths)`,
      );
    }

    // 3. Liveness window: a boot task that throws after the first
    //    answer still kills the process — probe again after a pause.
    await sleep(LIVE_WINDOW_MS);
    const alive = await probe(`${PREFIX}/api/health`);
    if (alive.status !== 200 || alive.body?.ok !== true) {
      dumpTail();
      fail(`the server stopped answering after ${LIVE_WINDOW_MS} ms (status ${alive.status})`);
    } else if (child.exitCode !== null) {
      dumpTail();
      fail(`the server process exited (code ${child.exitCode}) while health still answered`);
    } else {
      console.log(
        `[boot-smoke] still alive after the ${LIVE_WINDOW_MS} ms window — no delayed boot crash`,
      );
    }

    // 4. Production drains on SIGTERM and exits clean.
    child.kill('SIGTERM');
    const exitDeadline = Date.now() + EXIT_TIMEOUT_MS;
    while (Date.now() < exitDeadline && child.exitCode === null && child.signalCode === null) {
      await sleep(100);
    }
    if (child.exitCode !== 0) {
      dumpTail();
      fail(
        `SIGTERM produced exit code ${child.exitCode} / signal ${child.signalCode}, expected a clean exit 0`,
      );
    } else {
      console.log('[boot-smoke] SIGTERM drained and exited 0');
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }

  if (failures > 0) {
    console.error(`[boot-smoke] ${failures} failure(s)`);
    process.exit(1);
  }
  console.log(
    '[boot-smoke] the production boot shape serves, routes, stays alive, and drains clean',
  );
}

main().catch((error) => {
  console.error(`[boot-smoke] crashed: ${error?.stack ?? error}`);
  process.exit(1);
});
