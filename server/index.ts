/**
 * Padify API — boot and serve.
 *
 * The HTTP surface lives in routes.ts (the route table + dispatcher) and
 * the domain modules it wires; this file is deliberately the only place
 * that touches Bun, and keeps only the boot sequence: create the
 * database, apply the schema, sweep expired sessions, the music cache and
 * the trash, and answer every request through route().
 */

import { applySchema, createDb } from './db';
import { sweepMusicCache } from './music';
import { sweepOrphanAttachments } from './attachments';
import { sweepTrashedNotes } from './notes';
import { sweepStaleShares } from './shares';
import { sweepExpiredPairings } from './pairing';
import { MAX_BODY_BYTES, json, pathPrefixFromEnv, stripPathPrefix } from './http';
import { route, setSelfRetireHook } from './routes';
import { MAX_ATTACHMENT_BYTES } from './attachments';

const PORT = Number(process.env.PORT ?? 3041);
const PATH_PREFIX = pathPrefixFromEnv(process.env.PATH_PREFIX);

// Deployment observability: a prefixed deployment (the box shape) is always
// behind a front proxy, but with TRUST_PROXY_HOPS unset the rate limiter
// trusts no X-Forwarded-For value — every ANONYMOUS caller then shares the
// single global 'local' bucket, and one client can 429 signin, pairing,
// shares and music for everyone at once. The per-account buckets (api,
// lockout) are unaffected; only the anonymous ones are global. One line
// at boot, exactly when the deployment shape says a proxy fronts us but
// the trust setting does not know about it.
const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS ?? '0') || 0;
if (PATH_PREFIX && trustProxyHops <= 0) {
  console.warn(
    '[padify-api] PATH_PREFIX is set (a proxy fronts this API) but TRUST_PROXY_HOPS is not — every anonymous caller shares one global rate bucket. ' +
      'Set TRUST_PROXY_HOPS to the number of trusted proxies so per-client buckets apply (docs/CLOUD_SETUP.md).',
  );
}

// PaaS supervisors (alwaysdata sites, the reference deployment) hand the
// listen address over as env: an IPv6 on their internal network in $IP and
// the site's assigned port in $PORT. Local runs get the previous behavior —
// every interface, the default port.
const HOSTNAME = process.env.IP ?? '0.0.0.0';

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

const db = await createDb();
await applySchema(db);

/**
 * The maintenance pass: expired sessions, dead music-cache rows, dead
 * share links, trash past retention, device-pairing codes past their
 * five-minute window (their claim receipts cascade), attachments no note
 * references anymore (after the shared grace window — see
 * sweepOrphanAttachments). Runs at boot AND hourly below — the boot pass
 * alone put every one of these windows on the deploy calendar (the
 * alwaysdata box runs for weeks between restarts), so each table just
 * grew until the next deploy.
 */
async function sweepAll(): Promise<void> {
  await db.run('delete from sessions where expires_at <= ?', [Date.now()]);
  await sweepMusicCache(db);
  const sweptShares = await sweepStaleShares(db);
  if (sweptShares > 0) {
    console.log(`[padify-api] share sweep: pruned ${sweptShares} dead link(s)`);
  }
  const sweptTrash = await sweepTrashedNotes(db);
  if (sweptTrash > 0) {
    console.log(`[padify-api] trash sweep: retired ${sweptTrash} note(s) past retention`);
  }
  const sweptPairings = await sweepExpiredPairings(db);
  if (sweptPairings > 0) {
    console.log(`[padify-api] pairing sweep: retired ${sweptPairings} dead code(s)`);
  }
  const sweptAttachments = await sweepOrphanAttachments(db);
  if (sweptAttachments > 0) {
    console.log(`[padify-api] attachment sweep: deleted ${sweptAttachments} orphaned blob(s)`);
  }
}

// The boot sweep is maintenance, not a prerequisite for traffic: a sweep
// that cannot run must never stop the API from serving. The 2026-12-01
// outage was the opposite choice — a sweep hit a table the deployed
// schema lacked, the uncaught throw died before Bun.serve, and the
// platform's boot backoff kept the site dark. Every failure here is
// logged and retried by the hourly pass below; the routes answer with a
// 500 on the specific paths the broken sweep would have touched.
try {
  await sweepAll();
} catch (error) {
  console.error('[padify-api] boot sweep failed — serving anyway; the hourly pass retries', error);
}
// …and again periodically: hourly is far tighter than any of the windows
// needs ("30 days, then gone", 30-day sessions, a 7-day link grace) and
// cheap enough — four indexed statements — to never matter. unref'd so
// the timer never holds the process open (tests import this module's
// siblings, and supervisors own the lifecycle).
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const sweeper = setInterval(() => {
  void sweepAll().catch((error) => {
    console.warn('[padify-api] periodic sweep failed — retrying next hour', error);
  });
}, SWEEP_INTERVAL_MS);
sweeper.unref?.();

// ---------------------------------------------------------------------------
// Serve + shutdown
// ---------------------------------------------------------------------------

// Drain bookkeeping: SIGTERM/SIGINT must not cut requests mid-flight (a
// half-finished sync push is exactly the kind of write the seq reservation
// exists to protect), so the fetch wrapper counts what is in flight and
// the shutdown path waits for the counter to hit zero before exiting.
let inFlight = 0;
let drained: (() => void) | null = null;

const server = Bun.serve({
  port: PORT,
  hostname: HOSTNAME,
  // Memory guardrails for small always-on hosts: cap request bodies at the
  // runtime level (the default allows 128 MB to be buffered before any
  // handler runs) and keep Bun's development error pages (with stack traces)
  // out of responses. The handler already returns safe JSON errors itself.
  // The ceiling covers attachment uploads (raw bytes, capped at
  // MAX_ATTACHMENT_BYTES by the handler) plus header slack; JSON routes
  // keep their own tighter 2 MB check in readJson.
  maxRequestBodySize: MAX_ATTACHMENT_BYTES + MAX_BODY_BYTES,
  idleTimeout: 60,
  development: false,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const routedPath = stripPathPrefix(pathname, PATH_PREFIX);
    inFlight++;
    try {
      return await route(db, request, routedPath);
    } catch (error) {
      console.error(`[padify-api] ${request.method} ${pathname} failed:`, error);
      return json(request, { error: 'Something went wrong on the server. Try again.' }, 500);
    } finally {
      inFlight--;
      if (drained && inFlight === 0) {
        drained();
      }
    }
  }
});

/** Hard ceiling on how long a drain may take before we stop waiting. */
const DRAIN_TIMEOUT_MS = 10_000;

let shuttingDown = false;

const shutdown = (signal: string): void => {
  // A second signal during a drain means "exit NOW" — the operator knows
  // something the graceful path does not.
  if (shuttingDown) {
    process.exit(0);
  }
  shuttingDown = true;

  console.log(`[padify-api] ${signal} received — draining ${inFlight} in-flight request(s)`);
  server.stop(); // stop accepting; active connections finish their work

  const exit = (): void => {
    db.close?.();
    process.exit(0);
  };

  if (inFlight === 0) {
    exit();
    return;
  }

  const force = setTimeout(exit, DRAIN_TIMEOUT_MS);
  force.unref();
  drained = () => {
    clearTimeout(force);
    exit();
  };
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// The health handler's self-retire (a stale build, PADIFY_EXIT_ON_NEW_BUILD)
// drains the same way a signal does — it used to exit bare, cutting the
// request that was mid-flight while it answered.
setSelfRetireHook(() => shutdown('self-retire'));

console.log(`[padify-api] listening on http://${HOSTNAME}:${PORT}`);
