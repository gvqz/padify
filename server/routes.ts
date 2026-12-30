/**
 * Padify API — the router.
 *
 * Every endpoint is one row in the ROUTES table below: method, path
 * pattern, auth requirement, rate-limit bucket, handler. The dispatcher
 * applies the cross-cutting rules uniformly — CORS preflight, the
 * per-bucket rate limits, session resolution, the 401 gate — so a new
 * route is a row, not a correctly-ordered if-branch.
 *
 * The old if/else chain had two structural traps this removes:
 *  • positional auth — a public route only worked if it physically sat
 *    above the userForRequest() call; moving a route silently changed
 *    its auth story.
 *  • no 405 — a wrong method on a known path answered 404, hiding the
 *    mistake from every client and every API explorer. Now it answers
 *    405 with an Allow header built from the table.
 *
 * Auth order is deliberate and test-pinned: authed routes take the cheap
 * 'api-pre' address bucket FIRST (S9 — the session read used to run
 * before any limiter, so an anonymous caller spraying garbage bearer
 * tokens bought one database round trip per request at 300/min,
 * sustained, before any limiter ever saw the request), then resolve the
 * session, then take the 'api' bucket keyed on the account when present,
 * and only then 401. The pre-bucket is sized three times the api line:
 * honest traffic never meets it, an address-paced residual remains for
 * a signed-in user behind a forged-header flood (the same residual the
 * anonymous buckets already carry — see clientKey). Same for the
 * fallthrough: an unknown /api path passes the same gate before its 404.
 */

import { readBootStamp, readCurrentStamp } from './boot-stamp';
import { type Db } from './db';
import { corsHeaders, json } from './http';
import { rateLimited, clientKey } from './ratelimit';
import { userForRequest, destroySession, type SessionUser } from './auth';
// The id border's one attachment shape (shared/wire.ts) — the route path
// embeds the same source every gate tests, so a shape change is one edit.
import { ATTACHMENT_ID_SOURCE } from '../shared/wire';
import { handleNotesGet, handleNotesPut } from './notes';
import {
  handleSharesGet,
  handleSharesPost,
  handleSharesPatch,
  handlePublicShareGet,
  handlePublicShareAttachmentGet
} from './shares';
import { handleSignup, handleSignin, handlePasswordChange, handleSessionsRevoke } from './auth-routes';
import {
  handlePairingClaim,
  handlePairingCreate,
  handlePairingStatus,
} from './pairing';
import {
  handleAttachmentsList,
  handleAttachmentPost,
  handleAttachmentGet,
  handleAttachmentDelete
} from './attachments';
import { handleUsageGet } from './usage';
import { musicHealthSnapshot } from './music';
import {
  handleMusicCapabilities,
  handleMusicSearch,
  handleMusicDirectSearch,
  handleMusicPopular,
  handleMusicRelated,
  handleMusicResolve,
  handleMusicStream
} from './music';
import { handleMusicSyncGet, handleMusicSyncPut } from './music-sync';

export type RouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Route handlers see (db, request, user, params). `user` is undefined for
 * public routes and guaranteed non-undefined for 'required' routes; the
 * table below adapts each domain handler's natural signature.
 */
export type RouteHandler = (
  db: Db,
  request: Request,
  user: SessionUser | undefined,
  params: string[]
) => Promise<Response>;

export interface Route {
  method: RouteMethod;
  /** Executed against the pathname; capture groups arrive as params. */
  pattern: RegExp;
  /**
   * 'public'  — no session resolved, no 'api' bucket consumed; the route's
   *             own bucket (if any) applies before the handler.
   * 'required'— session resolved, 'api' bucket taken (keyed on the account
   *             when present), 401 when missing.
   * 'optional'— like 'required' but missing session is not an error
   *             (signout works signed-out).
   */
  auth: 'public' | 'required' | 'optional';
  bucket?:
    | 'auth'
    | 'share'
    | 'music-search'
    | 'music-stream'
    | 'music-resolve'
    | 'pair'
    | 'health';
  handler: RouteHandler;
}

const ATTACHMENT_PATH = new RegExp(`^/api/attachments/(${ATTACHMENT_ID_SOURCE})$`);
const SHARE_TOKEN_PATH = /^\/api\/share\/([A-Za-z0-9_-]+)$/;
// The share viewer's image endpoint — token first (the authorization),
// then the wire's one attachment id shape, so a malformed id never even
// reaches the handler. The body route's `$`-anchored token path cannot
// match this two-segment path; no shadowing, no dispatch surprise.
const SHARE_ATTACHMENT_PATH = new RegExp(
  `^/api/share/([A-Za-z0-9_-]+)/att/(${ATTACHMENT_ID_SOURCE})$`
);

const ROUTES: Route[] = [
  // ---- public ----------------------------------------------------------
  {
    method: 'GET',
    pattern: /^\/api\/health$/,
    auth: 'public',
    // Liveness was the one unmetered door: an anonymous flood drew one
    // uncapped syscall per request (the stamp read IS the staleness
    // signal, so it cannot be cached away). The bucket is generous — the
    // watchdog probes twice an hour, humans never — but a scanner is
    // bounded now.
    bucket: 'health',
    handler: async (_db, request) => handleHealth(request)
  },
  {
    method: 'GET',
    pattern: SHARE_TOKEN_PATH,
    auth: 'public',
    // Share tokens are unguessable, but the endpoint itself is public and
    // unauthenticated — cap the request rate so a scraper cannot hammer
    // the shares table (and the database behind it) through it.
    bucket: 'share',
    handler: (db, request, _user, params) => handlePublicShareGet(db, request, params[0]!)
  },
  {
    method: 'GET',
    pattern: SHARE_ATTACHMENT_PATH,
    auth: 'public',
    // The viewer's images ride the SAME bucket as the body — a link with
    // ten images is one visitor's honest load, and the per-address pace
    // still caps mining the owner's store through the token.
    bucket: 'share',
    handler: (db, request, _user, params) =>
      handlePublicShareAttachmentGet(db, request, params[0]!, params[1]!)
  },
  {
    method: 'GET',
    pattern: /^\/api\/music\/capabilities$/,
    auth: 'public',
    handler: (_db, request) => handleMusicCapabilities(request)
  },
  {
    method: 'GET',
    pattern: /^\/api\/music\/search$/,
    auth: 'public',
    bucket: 'music-search',
    handler: (_db, request) => handleMusicSearch(request)
  },
  {
    method: 'GET',
    pattern: /^\/api\/music\/direct-search$/,
    auth: 'public',
    bucket: 'music-search',
    handler: (_db, request) => handleMusicDirectSearch(request)
  },
  {
    method: 'GET',
    pattern: /^\/api\/music\/popular$/,
    auth: 'public',
    bucket: 'music-search',
    handler: (_db, request) => handleMusicPopular(request)
  },
  {
    method: 'GET',
    pattern: /^\/api\/music\/related$/,
    auth: 'public',
    bucket: 'music-search',
    handler: (_db, request) => handleMusicRelated(request)
  },
  {
    method: 'GET',
    pattern: /^\/api\/music\/resolve$/,
    auth: 'public',
    // No bucket here on purpose: the handler peeks the resolve cache and
    // charges the bucket only on actual yt-dlp work (see handleMusicResolve)
    // — cached answers are free, or two users skipping a playlist 429'd
    // each other under the default shared proxy bucket.
    handler: (db, request) => handleMusicResolve(db, request)
  },
  {
    method: 'GET',
    pattern: /^\/api\/music\/stream$/,
    auth: 'public',
    // Signed HMAC stream tokens limit this strictly to URLs minted by
    // /api/music/resolve, but the tokens are REPLAYABLE by anyone who
    // holds one for their 4h life — an anonymous amplifier the 2026-12
    // audit drove a host from 72 MB to 522 MB RSS with. The bucket paces
    // floods and replays; it is sized (240/min, the peek line) so a
    // player Range-scrubbing through a track never meets it — a seek is
    // a handful of requests, not hundreds per minute.
    bucket: 'music-stream',
    handler: (_db, request) => handleMusicStream(request)
  },

  // ---- auth (rate limited, no session needed) --------------------------
  {
    method: 'POST',
    pattern: /^\/api\/auth\/signup$/,
    auth: 'public',
    bucket: 'auth',
    handler: (db, request) => handleSignup(db, request)
  },
  {
    method: 'POST',
    pattern: /^\/api\/auth\/signin$/,
    auth: 'public',
    bucket: 'auth',
    handler: (db, request) => handleSignin(db, request)
  },
  {
    // Account lifecycle stage one (issue #159): the password change and
    // the sign-out-everywhere door. Both ride the 'auth' bucket — the
    // change runs scrypt against the CURRENT password, and that brute
    // surface is exactly what the tighter auth pace exists for.
    method: 'POST',
    pattern: /^\/api\/auth\/password$/,
    auth: 'required',
    bucket: 'auth',
    handler: (db, request, user) => handlePasswordChange(db, request, user!)
  },
  {
    method: 'POST',
    pattern: /^\/api\/auth\/sessions\/revoke$/,
    auth: 'required',
    handler: (db, request, user) => handleSessionsRevoke(db, request, user!)
  },
  {
    // Device pairing — the OFFERING side is a signed-in call (the row in
    // the authenticated half below); the CLAIMING side is anonymous but
    // brute-forceable in principle (a 6-digit space), so it rides its own
    // tighter bucket rather than the general auth pace.
    method: 'POST',
    pattern: /^\/api\/auth\/pair\/claim$/,
    auth: 'public',
    bucket: 'pair',
    handler: (db, request) => handlePairingClaim(db, request)
  },

  // ---- authenticated ----------------------------------------------------
  {
    method: 'POST',
    pattern: /^\/api\/auth\/signout$/,
    auth: 'optional',
    handler: async (db, request) => {
      await destroySession(db, request);
      return json(request, { ok: true });
    }
  },
  {
    // S13: the offering door mints a live code per call — a signed-in
    // hammer burns DB writes against the one-live-code-per-account cap,
    // so it rides the tight pair bucket instead of the wide api line.
    // The STATUS route stays on the api line on purpose: the offering
    // panel polls it every two seconds (30/min honest), well over the
    // pair bucket's line, and its impact is one indexed read.
    method: 'POST',
    pattern: /^\/api\/auth\/pair$/,
    auth: 'required',
    bucket: 'pair',
    handler: (db, request, user) => handlePairingCreate(db, request, user!)
  },
  {
    method: 'POST',
    pattern: /^\/api\/auth\/pair\/status$/,
    auth: 'required',
    handler: (db, request, user) => handlePairingStatus(db, request, user!)
  },
  {
    method: 'GET',
    pattern: /^\/api\/me$/,
    auth: 'required',
    handler: async (_db, request, user) => json(request, { user })
  },
  {
    method: 'GET',
    pattern: /^\/api\/notes$/,
    auth: 'required',
    handler: (db, request, user) => handleNotesGet(db, request, user!)
  },
  {
    method: 'PUT',
    pattern: /^\/api\/notes$/,
    auth: 'required',
    handler: (db, request, user) => handleNotesPut(db, request, user!)
  },
  {
    method: 'GET',
    pattern: /^\/api\/music\/sync$/,
    auth: 'required',
    handler: (db, request, user) => handleMusicSyncGet(db, request, user!)
  },
  {
    method: 'PUT',
    pattern: /^\/api\/music\/sync$/,
    auth: 'required',
    handler: (db, request, user) => handleMusicSyncPut(db, request, user!)
  },
  {
    method: 'GET',
    pattern: /^\/api\/usage$/,
    auth: 'required',
    handler: (db, request, user) => handleUsageGet(db, request, user!)
  },
  {
    method: 'GET',
    pattern: /^\/api\/shares$/,
    auth: 'required',
    handler: (db, request, user) => handleSharesGet(db, request, user!)
  },
  {
    method: 'POST',
    pattern: /^\/api\/shares$/,
    auth: 'required',
    handler: (db, request, user) => handleSharesPost(db, request, user!)
  },
  {
    method: 'PATCH',
    pattern: /^\/api\/shares$/,
    auth: 'required',
    handler: (db, request, user) => handleSharesPatch(db, request, user!)
  },
  {
    method: 'GET',
    pattern: /^\/api\/attachments$/,
    auth: 'required',
    handler: (db, request, user) => handleAttachmentsList(db, request, user!)
  },
  {
    method: 'POST',
    pattern: /^\/api\/attachments$/,
    auth: 'required',
    handler: (db, request, user) => handleAttachmentPost(db, request, user!)
  },
  {
    method: 'GET',
    pattern: ATTACHMENT_PATH,
    auth: 'required',
    handler: (db, request, user, params) => handleAttachmentGet(db, request, user!, params[0]!)
  },
  {
    method: 'DELETE',
    pattern: ATTACHMENT_PATH,
    auth: 'required',
    handler: (db, request, user, params) => handleAttachmentDelete(db, request, user!, params[0]!)
  }
];

/** Liveness probe: 200 with the running build's identity. For the e2e
 * config (which waits on it before running a spec), for any uptime
 * monitor — and for the deploy script, whose restart verification polls
 * this endpoint until `build` names the commit it just uploaded. A
 * deploy that "succeeded" while the box kept serving the previous
 * process is exactly the silent failure this field turns loud.
 *
 * The id comes from server/.build-id, a one-line file the deploy writes
 * next to the source it uploads (absent locally → undefined; the field
 * is additive so old clients and old probes keep working).
 *
 * The deploy cannot signal this process: the box's program runs on the
 * platform's web node, invisible to the SSH node the deploy lands on
 * (proven by an empty process table while health kept answering). So a
 * deploy finishes its job HERE: with PADIFY_EXIT_ON_NEW_BUILD=1, a
 * health call that notices a stamp NEWER than the one this process
 * booted with answers once more — `stale: true` — and then exits, so
 * the platform's supervisor boots the fresh code the files already
 * carry. Off by default: the flag belongs in the site's start command
 * (docs/CLOUD_SETUP.md §2), because a platform that does not restart a
 * stopped program would trade a stale API for a dead one.
 *
 * The boot build is read EAGERLY, once, when this module loads — never
 * lazily on the first request. A lazy cache is a lying green light: a
 * long-running process that has never served a health request reads
 * whatever the stamp file says NOW, so a deploy that just stamped the
 * box heard the OLD process answer the NEW build id, called the restart
 * verified, and moved on while the box still ran the previous code —
 * the 2026-12-01 outage's false green. Eager, the stamp is the build
 * this boot actually started with; every later read is the deploy's
 * stamp, and the difference between them is exactly what `stale` means.
 * The read itself lives in boot-stamp.ts (its timing is a deploy
 * property, so the module carries the full story) and the eagerness is
 * pinned by src/server-health-stamp.test.ts. */
const bootBuildId: string | null = readBootStamp();
let exitScheduled = false;

/**
 * How the process retires itself on a stale build. The default is a bare
 * exit; server/index.ts installs its graceful drain here (server.stop, then
 * wait for in-flight requests — the half-finished push this exit used to cut
 * is exactly what the drain exists for). A routes graph imported without the
 * server (the tests) keeps the plain exit.
 */
let retireProcess: () => void = () => process.exit(0);

export function setSelfRetireHook(hook: (() => void) | null): void {
  retireProcess = hook ?? (() => process.exit(0));
}

function bootBuild(): string | null {
  return bootBuildId;
}

function handleHealth(request: Request): Response {
  const boot = bootBuild();
  const stamped = readCurrentStamp();
  const stale = !!stamped && stamped !== boot;
  if (stale && !exitScheduled && process.env.PADIFY_EXIT_ON_NEW_BUILD === '1') {
    // Answer first, die a beat later — the socket flushes, the supervisor
    // sees a stopped program and starts the one the files describe. The
    // retire goes through the drain index.ts installs (a bare exit cut
    // whatever request was mid-flight — the drain's whole reason to exist).
    exitScheduled = true;
    setTimeout(() => retireProcess(), 250);
  }
  return json(request, {
    ok: true,
    build: boot ?? undefined,
    stale: stale || undefined,
    // The music truth — liveness used to say nothing about it: a
    // bot-walled host serves `ok: true` while every song degrades to
    // 30-second previews. `botWalled` is null until resolve traffic
    // produces evidence one way or the other (no probes run for this).
    // The watchdog reads this field; older builds simply omit it.
    music: musicHealthSnapshot(),
  });
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export async function route(db: Db, request: Request, pathname: string): Promise<Response> {
  // The access log (SEC-8): one structured line per request — method,
  // path, status, duration, and the trusted-side client key. Never the
  // bearer token, never a body. Without it, the answer to "what happened
  // at 03:00" was "nothing recorded": a slow enumeration campaign or a
  // quota-filling bot was invisible unless it tripped one of the two
  // instrumented warnings, and post-incident forensics had no input.
  const started = Date.now();
  try {
    const response = await dispatch(db, request, pathname);
    accessLog(request, pathname, response.status, started);
    return response;
  } catch (err) {
    accessLog(request, pathname, 500, started);
    throw err;
  }
}

/** One line, every request — the operator's only per-request signal. */
function accessLog(request: Request, pathname: string, status: number, started: number): void {
  const ms = Date.now() - started;
  console.log(`[padify-api] ${request.method} ${pathname} ${status} ${ms}ms from ${clientKey(request)}`);
}

async function dispatch(db: Db, request: Request, pathname: string): Promise<Response> {
  const method = request.method;

  if (method === 'OPTIONS') {
    // Preflights are metered (SEC-8): the CORS answer costs a header
    // build per request and used to be the one unmetered door on the
    // API — an anonymous flood of OPTIONS drew it at line rate. The
    // bucket is generous (an app boot fires a handful of preflights; a
    // page load, a dozen) — it exists to pace floods, not honest loads.
    if (rateLimited(request, 'preflight')) {
      return json(request, { error: 'Too many requests — slow down a little.' }, 429);
    }
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  // Routes matching the path at all (any method) decide auth vs 405.
  const samePath = ROUTES.filter((r) => r.pattern.test(pathname));
  const matched = ROUTES.find(
    (r) => r.pattern.test(pathname) && r.method === (method as RouteMethod),
  );

  if (matched) {
    const params = matched.pattern.exec(pathname)?.slice(1) ?? [];
    if (matched.auth === 'public') {
      if (matched.bucket && rateLimited(request, matched.bucket)) {
        return tooManyRequests(request, matched.bucket);
      }
      return matched.handler(db, request, undefined, params);
    }
    // The cheap pre-bucket first (S9): an anonymous caller spraying
    // garbage bearer tokens is paced HERE — before the session lookup
    // that used to hand it one database round trip per request.
    if (rateLimited(request, 'api-pre')) {
      return json(request, { error: 'Too many requests — slow down a little.' }, 429);
    }
    const user = await userForRequest(db, request);
    // Keyed on the account when one is present (see rateLimited): signed-in
    // traffic cannot be paced by address games, and anonymous traffic falls
    // back to the client key — 'local' unless TRUST_PROXY_HOPS is set.
    if (rateLimited(request, 'api', user?.id)) {
      return json(request, { error: 'Too many requests — slow down a little.' }, 429);
    }
    if (!user && matched.auth === 'required') {
      return json(request, { error: 'Not signed in.' }, 401);
    }
    // The route's OWN bucket (S13): an authenticated route can carry a
    // tighter pace than the api line — the pairing offer door mints a
    // database write per call and honest usage (one code per panel open)
    // stays far under. Keyed on the account like the api bucket, so the
    // signed-in hammer cannot escape by rotating addresses.
    if (matched.bucket && rateLimited(request, matched.bucket, user?.id)) {
      return tooManyRequests(request, matched.bucket);
    }
    return matched.handler(db, request, user ?? undefined, params);
  }

  if (samePath.length > 0) {
    // Known path, wrong method. The pre-bucket, then auth (a 401 must
    // not reveal which methods exist), then the probe pace, then 405
    // with the allowed set.
    if (rateLimited(request, 'api-pre')) {
      return json(request, { error: 'Too many requests — slow down a little.' }, 429);
    }
    const needsAuth = samePath.some((r) => r.auth !== 'public');
    const user = needsAuth ? await userForRequest(db, request) : null;
    // Every probe is paced, all-public paths included: without this, a
    // wrong-method request on a path whose routes are all public (the
    // share-token route, signin) answered 405 without ever touching a
    // bucket — a scraper could probe those routes' method sets at line
    // rate while the real GET/POST stays capped.
    if (rateLimited(request, 'api', user?.id)) {
      return json(request, { error: 'Too many requests — slow down a little.' }, 429);
    }
    if (needsAuth && !user && samePath.some((r) => r.auth === 'required')) {
      return json(request, { error: 'Not signed in.' }, 401);
    }
    const allow = [...new Set(samePath.map((r) => r.method))].join(', ');
    return json(
      request,
      { error: 'Method not allowed.' },
      405,
      { allow: `${allow}, OPTIONS` }
    );
  }

  if (!pathname.startsWith('/api/')) {
    return json(request, { error: 'Not found.' }, 404);
  }
  // The music subtree is public — unknown paths under it 404 directly,
  // without resolving a session or taking an 'api' bucket.
  if (pathname.startsWith('/api/music/')) {
    return json(request, { error: 'Not found.' }, 404);
  }

  // Unknown authenticated-zone path: the pre-bucket and the auth gate
  // still run (unknown must not mean unprobed) before the 404.
  if (rateLimited(request, 'api-pre')) {
    return json(request, { error: 'Too many requests — slow down a little.' }, 429);
  }
  const user = await userForRequest(db, request);
  if (rateLimited(request, 'api', user?.id)) {
    return json(request, { error: 'Too many requests — slow down a little.' }, 429);
  }
  if (!user) {
    return json(request, { error: 'Not signed in.' }, 401);
  }
  return json(request, { error: 'Not found.' }, 404);
}

function tooManyRequests(
  request: Request,
  bucket: 'auth' | 'share' | 'music-search' | 'music-stream' | 'music-resolve' | 'pair' | 'health'
): Response {
  const message =
    bucket === 'auth'
      ? 'Too many attempts — wait a moment and try again.'
      : bucket === 'music-search' || bucket === 'music-stream'
        ? 'Too many searches — wait a moment and try again.'
        : 'Too many requests — wait a moment and try again.';
  return json(request, { error: message }, 429);
}
