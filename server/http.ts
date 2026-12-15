/**
 * Padify API — shared HTTP plumbing: CORS, JSON responses, body reading.
 *
 * Everything a route needs to answer a request, independent of any
 * domain. Handlers stayed testable because none of this touches Bun's
 * server runtime — Node has the same fetch globals (see
 * src/server-handlers.test.ts).
 */

import { MAX_BODY_BYTES } from '../shared/wire';

export { MAX_BODY_BYTES };

/**
 * Strips the deployment's mount prefix off an incoming pathname.
 *
 * Supervisors that hand out a subpath of a shared domain (alwaysdata
 * sites, the reference deployment) proxy the FULL original path to the
 * process: an app mounted at host/padifyapi serves /padifyapi/api/health.
 * The router speaks plain /api/…, so the prefix comes off before routing.
 * PATH_PREFIX is that mount point ('' = root deployment, nothing stripped).
 */
export function stripPathPrefix(pathname: string, prefix: string): string {
  const mount = prefix.replace(/\/+$/, '');
  if (!mount) {
    return pathname;
  }
  if (pathname === mount) {
    return '/';
  }
  if (pathname.startsWith(`${mount}/`)) {
    return pathname.slice(mount.length);
  }
  return pathname;
}

/** The PATH_PREFIX value, normalized ('' = root deployment). */
export function pathPrefixFromEnv(raw: string | undefined): string {
  return (raw ?? '').trim().replace(/\/+$/, '');
}

export function corsHeaders(request: Request): Record<string, string> {
  // OFF BY DEFAULT. An unset ALLOWED_ORIGINS reflects NOTHING: the API's
  // deployments are same-origin (the Netlify /api proxy, the box host), so
  // there is no legitimate cross-origin reader to serve, and a reflect-
  // anything default once answered every origin — including the `null`
  // origin sandboxed iframes and data: URLs carry — on every endpoint.
  // The auth model is bearer tokens in the Authorization header (a browser
  // never attaches those cross-origin by itself), so the old default was
  // not directly an account-takeover primitive, but it invited any site
  // to script against the public endpoints and would graduate into a
  // real leak the day a cookie ever rides these responses. Deployments
  // that genuinely need cross-origin access list their origins
  // explicitly: ALLOWED_ORIGINS='https://app.example.com' (comma
  // separated), or an explicit '*' when the operator has considered what
  // that reflects. The allowlist decides; silence never does.
  const allowList = (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);
  const origin = request.headers.get('origin');
  const headers: Record<string, string> = {
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-max-age': '86400',
    vary: 'origin'
  };
  if (origin && (allowList.includes('*') || allowList.includes(origin))) {
    headers['access-control-allow-origin'] = origin;
  }
  return headers;
}

export function json(
  request: Request,
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // API bodies are JSON, never markup: never let a proxy or browser
      // sniff them into something executable, never let a cache serve a
      // stale answer to a signed-in reader.
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'cache-control': 'no-store',
      ...corsHeaders(request),
      ...extraHeaders
    }
  });
}

const utf8 = new TextEncoder();

export async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (contentLength > MAX_BODY_BYTES) {
    return null;
  }
  try {
    const text = await request.text();
    // The ceiling is BYTES: content-length already gates the sized path,
    // but a chunked body carries no header — and text.length counts
    // UTF-16 code units, so a multibyte-heavy JSON could carry ~3x the
    // cap past a character-counted check on the headerless path.
    if (utf8.encode(text).length > MAX_BODY_BYTES) {
      return null;
    }
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
