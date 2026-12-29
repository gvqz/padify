/**
 * Post-build step: generates the deploy-time files in dist/ that depend on
 * the build's configuration — one variable, VITE_API_BASE, feeds all of
 * them so the parts can never disagree about where the API lives:
 *
 *  • dist/_headers (Netlify header rules) with a content security policy
 *    whose script-src pins every inline script the build actually contains
 *    and whose connect-src admits the API origin when one is configured.
 *    The transcription worker chunk (found by content — its marker
 *    string) gets its OWN path-scoped policy admitting 'wasm-unsafe-eval':
 *    a worker's CSP rides its own response, so the page's policy never
 *    loosens (see editor/padify-transcribe-worker.ts).
 *  • dist/.htaccess — the same rules in Apache dialect, because the
 *    alwaysdata box serves the static site straight from Apache and
 *    silently IGNORES Netlify's _headers file. Before this file existed
 *    the production site shipped with no CSP, no HSTS and no
 *    X-Frame-Options at all. CSP also rides inside the documents via
 *    <meta http-equiv> (see below) so the policy holds even where
 *    .htaccess cannot reach (mirrors, archive copies).
 *  • dist/index.html + dist/share/index.html get a <meta
 *    http-equiv="Content-Security-Policy"> carrying the same policy the
 *    headers set — defense in depth that survives header-stripping hosts.
 *    frame-ancestors stays out of the meta form: the CSP spec ignores it
 *    there, and X-Frame-Options covers clickjacking on header-honoring
 *    hosts.
 *  • dist/share/config.js — the share viewer (public/share/) is static and
 *    cannot read src/cloud/config.ts; the build writes its API origin
 *    instead of leaving a hand-edited file to drift (the public/ copy is a
 *    dev-only template, same-origin default).
 *  • dist/_redirects (Netlify) — a forced /api/* proxy to the API origin,
 *    generated only when VITE_API_BASE is set, replacing the placeholder
 *    host that used to sit in netlify.toml and 502 in production.
 *
 * A malformed VITE_API_BASE fails the build loudly rather than shipping a
 * site whose client, share page and CSP each guess differently.
 *
 * The entry page keeps exactly one inline script by design (the pre-paint
 * theme block in index.html — it must run before first paint, so it cannot
 * wait for the bundle). Instead of opening script-src to 'unsafe-inline',
 * the generator hashes each inline block at build time and pins the hashes:
 * the CSP stays strict, and editing the inline script simply produces a new
 * hash on the next build — nothing to update by hand.
 *
 * Every directive below is derived from what the app actually does, not
 * from a template:
 *  • script-src 'self' — the Vite bundle.
 *  • style-src 'unsafe-inline' — features style the DOM through inline
 *    style attributes (color pickers, typing effects, art positioning);
 *    CSS cannot execute script, so this stays open.
 *  • img-src / media-src 'https:' — album art and resolved stream URLs are
 *    CDN hosts chosen at runtime, not at build time.
 *  • connect-src — the client fetches its own API (same-origin /api by
 *    default, or the VITE_API_BASE origin, see src/cloud/config.ts).
 *
 * Self-hosted deployments behind a reverse proxy should mirror these
 * headers from dist/_headers; scripts/ and dist/ carry the source of truth.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * VITE_API_BASE must be '' (same-origin /api) or an absolute URL —
 * scheme://host[:port], optionally followed by path segments
 * (https://host/padifyapi) for deployments where the API lives under a
 * subpath of a shared domain. Queries, fragments and relative values stay
 * malformed: they would silently produce a redirect target and a fetch
 * base that disagree about the API's shape.
 *
 * The character classes are tight ON PURPOSE (SEC-10): the value is
 * interpolated into a single-quoted JS string in the generated
 * share/config.js (`apiBase: '…'` on the ANONYMOUS page), so a quote, a
 * backslash or any other string-context breaker must fail the build,
 * not ship. The old broad classes admitted all three.
 */
const API_BASE_PATTERN = /^https:\/\/[A-Za-z0-9._\-\[\]:]+(?:\/[A-Za-z0-9._\-]+)*\/?$/;
const API_BASE_ERROR =
  "[build-headers] VITE_API_BASE must be '' (same-origin /api) or an absolute URL like " +
  'https://api.example.com or https://host/padifyapi — no query, no fragment, no quotes ' +
  'or backslashes (got "{}"). ' +
  'It feeds the client bundle, dist/share/config.js, the CSP connect-src and the Netlify /api ' +
  'proxy redirect, so a malformed value must fail the build instead of shipping a site whose ' +
  'parts disagree.';

/** Normalizes and validates the API origin. '' = same-origin. */
export function normalizeApiBase(raw) {
  const value = String(raw ?? '').trim();
  if (value === '') return '';
  if (!API_BASE_PATTERN.test(value)) {
    throw new Error(API_BASE_ERROR.replace('{}', value));
  }
  return value.replace(/\/+$/, '');
}

/** The connect-src entry list: the app itself, the configured API URL
 * (if any) — the music player talks only to the Padify API (the catalog
 * and charts are fetched server-side) — and the libraries catalog host,
 * whose public JSON the NATIVE libraries browser reads directly (the
 * catalog, the stats and the .excalidrawlib pack files; see
 * src/editor/drawing/library-browser.ts). A path-bearing base is
 * emitted with a trailing slash so CSP path matching treats it as a
 * directory and admits every endpoint under it. */
const LIBRARIES_CSP_HOST = 'https://libraries.excalidraw.com';

function connectSrcFor(apiBase) {
  let cspEntry = apiBase;
  if (apiBase) {
    try {
      const { pathname } = new URL(apiBase);
      if (pathname && pathname !== '/') {
        cspEntry = `${apiBase}/`;
      }
    } catch {
      // normalizeApiBase already validated the value; unreachable.
    }
  }
  return ["'self'", ...(cspEntry ? [cspEntry] : []), LIBRARIES_CSP_HOST].join(' ');
}

const INLINE_SCRIPT_PATTERN = /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi;

/**
 * Builds the _headers, share config and _redirects content for a build
 * output directory. Exported so tests can exercise the generator against
 * a fixture tree; the CLI wrapper at the bottom runs it against ../dist
 * after `vite build`.
 *
 * @param {string} distDir
 * @param {{ apiBase?: string }} [options] — apiBase is the raw VITE_API_BASE
 *   ('' = same-origin); validated here so both the CLI and tests share the
 *   invariant.
 * @returns {{ csp: string, metaCsp: string, shareCsp: string,
 *             scriptHashes: string[], headersFile: string,
 *             htaccessFile: string, apiBase: string,
 *             shareConfigFile: string, redirectsFile: string | null }}
 */
export function generateHeadersFile(distDir, options = {}) {
  const apiBase = normalizeApiBase(options.apiBase ?? '');
  const entryPath = join(distDir, 'index.html');
  if (!existsSync(entryPath)) {
    throw new Error(`[build-headers] ${entryPath} not found. Run \`vite build\` first.`);
  }

  const html = readFileSync(entryPath, 'utf8');
  const scriptHashes = [];
  let match;
  while ((match = INLINE_SCRIPT_PATTERN.exec(html)) !== null) {
    // The HTML parser normalizes CRLF/CR to LF before the script reaches
    // the CSP matcher. Hash the normalized text or a Windows checkout
    // (git's autocrlf, or a CRLF build host) pins a hash the browser can
    // never reproduce — a strict CSP that blocks its own theme script.
    const scriptText = match[1].replace(/\r\n?/g, '\n');
    scriptHashes.push(
      `'sha256-${createHash('sha256').update(scriptText, 'utf8').digest('base64')}'`,
    );
  }

  const scriptSrc = ["'self'", ...scriptHashes].join(' ');
  const csp = [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: https:",
    "font-src 'self' data:",
    `connect-src ${connectSrcFor(apiBase)}`,
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');

  // The meta-tag flavor of the policy: frame-ancestors is meaningless in a
  // <meta> (the spec ignores it there) and keeping it would only produce a
  // console warning on every load. Everything else is identical to the
  // header form, so header-CSP and meta-CSP intersect to the same policy.
  const metaCsp = csp.replace(/; frame-ancestors 'none'/, '');

  // The share viewer renders untrusted note content (sanitized markdown →
  // DOM) with external scripts only. Its own policy: no hashes needed, no
  // worker-src, images may arrive as data:/blob:/https: per the sanitizer.
  const shareCsp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: https:",
    "font-src 'self' data:",
    `connect-src ${connectSrcFor(apiBase)}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');

  // The transcription worker's own policy. The whisper engine (a Web
  // Worker, editor/padify-transcribe-worker.ts) is the ONE shipped file
  // that compiles WebAssembly — the app's document policy never admits
  // it, and it never has to: a worker's CSP rides ITS OWN response, not
  // the page's. This rule pins exactly that file with a policy that
  // admits 'wasm-unsafe-eval' plus the ONE network destination the
  // worker has — the Hugging Face Hub, whose resolve endpoints redirect
  // each artifact through CDN subdomains chosen at request time (the
  // cdn-lfs*.huggingface.co family, and the Xet bridge under *.hf.co).
  // The wildcard pair admits every subdomain of both domains and nothing
  // beyond them — the worker cannot phone any other host. (It previously
  // admitted ALL of https:; the 2026-12-03 tier upgrade named the Hub
  // exactly.) The file is found by CONTENT (the marker string the worker
  // ships), the same way vite.config.ts's preloadDrawingChunk finds the
  // canvas chunk — names drift, content does not.
  const WORKER_MARKER = 'padify-transcribe-worker:v1';
  const workerCsp = [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    `connect-src ${connectSrcFor(apiBase)} https://huggingface.co https://*.huggingface.co https://*.hf.co`,
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
  ].join('; ');
  let workerFile = null;
  const walkForWorker = (dir) => {
    if (workerFile) return;
    let listing = [];
    try {
      listing = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of listing) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walkForWorker(full);
      } else if (entry.name.endsWith('.js')) {
        try {
          if (readFileSync(full, 'utf8').includes(WORKER_MARKER)) {
            workerFile = relative(distDir, full).split('\\').join('/');
          }
        } catch {
          // unreadable file — not the worker
        }
      }
      if (workerFile) return;
    }
  };
  walkForWorker(distDir);

  let workerHeadersRule = '';
  let workerHtaccessRule = '';
  if (workerFile) {
    workerHeadersRule = `
# The transcription worker: the one file whose own policy admits wasm
# (see editor/padify-transcribe-worker.ts — the page's policy above is
# untouched; a worker's CSP rides its own response).
/${workerFile}
  Content-Security-Policy: ${workerCsp}
`;
    workerHtaccessRule = `
<IfModule mod_headers.c>
  <FilesMatch "${workerFile.replace(/^assets\//, '').replace(/\./g, '\\.') + '$'}">
    Header always set Content-Security-Policy "${workerCsp}"
  </FilesMatch>
</IfModule>
`;
  } else {
    console.warn(
      '[build-headers] the transcription worker chunk was not found in dist — ' +
        'its wasm policy rule was not emitted (the Transcribe chip will fail with a CSP error).',
    );
  }

  // Apache dialect of the same rules — alwaysdata serves the static site
  // through Apache, which ignores Netlify's _headers convention entirely.
  // Wrapped in <IfModule> so a host without mod_headers degrades to today's
  // (header-less) behavior instead of 500-ing the whole site. CSP carries
  // the inline-script hashes so it stays exactly as strict as the
  // Netlify/meta forms; meta and header CSP intersect to themselves.
  const htaccessFile = `# Generated by scripts/build-headers.mjs — do not edit by hand.
# Apache flavor of dist/_headers: alwaysdata's static hosting reads this
# file and ignores _headers (a Netlify convention).
<IfModule mod_headers.c>
  Header always set X-Content-Type-Options "nosniff"
  Header always set Referrer-Policy "strict-origin-when-cross-origin"
  Header always set Strict-Transport-Security "max-age=63072000; includeSubDomains"
  Header always set X-Frame-Options "DENY"
  Header always set Permissions-Policy "geolocation=(), payment=(), usb=(), microphone=(self), camera=(), display-capture=()"
  Header always set Cross-Origin-Opener-Policy "same-origin"
  Header always set Content-Security-Policy "${csp}"
</IfModule>
${workerHtaccessRule}
<IfModule mod_headers.c>
  <FilesMatch "sw\\.js$">
    Header always set Cache-Control "public, max-age=0, must-revalidate"
  </FilesMatch>
  <FilesMatch "index\\.html$">
    Header always set Cache-Control "public, max-age=0, must-revalidate"
  </FilesMatch>
</IfModule>
`;

  // The IMMUTABLE trees — Apache cannot scope a FilesMatch to a directory
  // from the root .htaccess, so each hashed tree carries its own tiny
  // .htaccess (written by the CLI entry below). Vite fingerprints
  // everything under assets/ and build-css.mjs content-hashes the
  // bundle, so a year-long immutable cache can never serve a stale byte;
  // the entry HTML and sw.js stay must-revalidate and re-point the
  // references every deploy (the entry documents used to carry no rule at
  // all — a heuristic cache kept the previous build's HTML, pointing at
  // asset names a fresh deploy had just pruned, until the user reloaded). The vendor trees (fonts, ORT wasm, sounds)
  // are deliberately NOT here — their names are not content-hashed
  // (docs/SPEED.md easy win #8's cache-busting audit is still the gate).
  const immutableHtaccess = `# Generated by scripts/build-headers.mjs — do not edit by hand.
# Every file in this tree is content-hashed; a deploy's new names make
# the immutable cache self-invalidating. One exception: the font-subset
# worker, whose name is fixed (the vendor chunk finds it by sibling-name
# math) — the inner set runs after the outer one and replaces it, so an
# edit to the worker still reaches cached clients.
<IfModule mod_headers.c>
  Header always set Cache-Control "public, max-age=31536000, immutable"
  <FilesMatch "padify-subset-worker\\.js$">
    Header always set Cache-Control "public, max-age=0, must-revalidate"
  </FilesMatch>
</IfModule>
`;

  const headersFile = `# Generated by scripts/build-headers.mjs — do not edit by hand.
#
# The isolation trio, and the two members that are deliberately absent
# (S8):
#
#  • Cross-Origin-Opener-Policy: same-origin — ships. Every window.open in
#    the app already passes 'noopener', so no flow relies on the opener
#    relationship COOP severs; the header buys process isolation against
#    Spectre-class side channels from any site that might open this one.
#
#  • Cross-Origin-Embedder-Policy: require-corp — NOT shipped. The music
#    surfaces embed cross-origin artwork and stream URLs chosen at runtime
#    (img-src/media-src 'https:'), and those hosts do not send CORP and the
#    <img> tags carry no crossorigin attribute — require-corp would blank
#    every cover image. credentialless is Chromium/Firefox-only and would
#    blank them again for Safari. Revisit only if the artwork ever moves
#    same-origin or gains CORS-enabled hosts.
#
#  • Cross-Origin-Resource-Policy: same-origin rides the API's attachment
#    responses (server/attachments.ts) — the one resource class a stranger
#    gains anything from embedding cross-site.
#
# HSTS carries includeSubDomains but not preload: the deployment host is a
# subdomain of a zone this repo does not control (functionhost.alwaysdata.net),
# and preload-list submission requires the apex and every subdomain of the
# registrable domain to send the header — undeliverable here. Advertising
# preload would promise a submission that cannot happen.
/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Strict-Transport-Security: max-age=63072000; includeSubDomains
  X-Frame-Options: DENY
  Permissions-Policy: geolocation=(), payment=(), usb=(), microphone=(self), camera=(), display-capture=()
  Cross-Origin-Opener-Policy: same-origin
  Content-Security-Policy: ${csp}
${workerHeadersRule}
/sw.js
  Cache-Control: public, max-age=0, must-revalidate
/
  Cache-Control: public, max-age=0, must-revalidate
/index.html
  Cache-Control: public, max-age=0, must-revalidate
/share/index.html
  Cache-Control: public, max-age=0, must-revalidate
# The one FIXED-NAME file inside the hashed tree: the font-subset worker
# (vite.config.ts emits assets/padify-subset-worker.js verbatim — the
# vendor chunk finds it by sibling-name math, so it cannot carry a hash).
# Everything else in assets/ is content-hashed; this one file must
# revalidate or an edit to it never reaches a cached client.
/assets/padify-subset-worker.js
  Cache-Control: public, max-age=0, must-revalidate
/assets/*
  Cache-Control: public, max-age=31536000, immutable
/css/app-*.css
  Cache-Control: public, max-age=31536000, immutable
`;

  const shareConfigFile = `/**
 * Padify share viewer — configuration.
 *
 * GENERATED by scripts/build-headers.mjs from VITE_API_BASE — edits to this
 * copy are overwritten on the next build. The dev template lives in
 * public/share/config.js; see docs/CLOUD_SETUP.md §3.
 */
window.PADIFY_SHARE_CONFIG = {
  // Safe in a single-quoted JS string BY CONSTRUCTION (SEC-10): the
  // API_BASE_PATTERN admits an https URL over a restricted charset
  // (host letters/digits/dots/brackets/colons, path word characters
  // only) — no quote, backslash or other string-context breaker can
  // pass the build, so the interpolation below cannot break out.
  apiBase: '${apiBase}'
};
`;

  const redirectsFile = apiBase
    ? `# Generated by scripts/build-headers.mjs from VITE_API_BASE — do not edit by hand.
# Netlify picks this file up from the publish directory and routes the API
# under this site's origin (forced, so it wins over any static /api asset).
# Same-origin is a convenience here: the app itself and the share viewer
# call the origin directly (CORS), so this keeps /api/* reachable for other
# clients (curl, tests) on the same host. The API serves every route under
# /api/… (PATH_PREFIX already accounts for the mount point), so the splat
# is re-anchored: /api/health → ${apiBase}/api/health.
/api/*  ${apiBase}/api/:splat  200!
`
    : null;

  return {
    csp,
    metaCsp,
    shareCsp,
    workerCsp: workerFile ? workerCsp : null,
    workerFile,
    scriptHashes,
    headersFile,
    htaccessFile,
    immutableHtaccess,
    apiBase,
    shareConfigFile,
    redirectsFile,
  };
}

const META_TAG_PATTERN = /<meta http-equiv="Content-Security-Policy"[\s\S]*?>/i;

/**
 * Inject (or replace) the CSP <meta> in a built document. Idempotent: a
 * second run over an already-stamped file replaces the tag instead of
 * stacking duplicates, so re-running the generator against dist/ is safe.
 * The tag sits right after <meta charset> — before every script, link and
 * the theme bootstrap — so the parser applies it before any resource and
 * the whole document is governed from the first byte.
 */
export function injectCspMeta(html, policy) {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
  if (META_TAG_PATTERN.test(html)) {
    return html.replace(META_TAG_PATTERN, meta);
  }
  if (/<meta[^>]+charset[^>]*>/i.test(html)) {
    return html.replace(/(<meta[^>]+charset[^>]*>)/i, `$1\n    ${meta}`);
  }
  return html.replace(/(<head[^>]*>)/i, `$1\n    ${meta}`);
}

// CLI entry point — skip when the module is imported (e.g. by vitest).
if (process.argv[1] && process.argv[1].endsWith('build-headers.mjs')) {
  const distDir = fileURLToPath(new URL('../dist', import.meta.url));
  try {
    const {
      csp,
      metaCsp,
      shareCsp,
      scriptHashes,
      headersFile,
      htaccessFile,
      immutableHtaccess,
      apiBase,
      shareConfigFile,
      redirectsFile,
    } = generateHeadersFile(distDir, { apiBase: process.env.VITE_API_BASE });
    writeFileSync(join(distDir, '_headers'), headersFile);
    writeFileSync(join(distDir, '.htaccess'), htaccessFile);
    // The immutable trees' own Apache rules (see generateHeadersFile's
    // comment for why they live in per-directory .htaccess files).
    mkdirSync(join(distDir, 'assets'), { recursive: true });
    writeFileSync(join(distDir, 'assets', '.htaccess'), immutableHtaccess);
    mkdirSync(join(distDir, 'css'), { recursive: true });
    writeFileSync(join(distDir, 'css', '.htaccess'), immutableHtaccess);
    // The share viewer cannot read the app's bundle config; write its own.
    mkdirSync(join(distDir, 'share'), { recursive: true });
    writeFileSync(join(distDir, 'share', 'config.js'), shareConfigFile);
    if (redirectsFile) {
      writeFileSync(join(distDir, '_redirects'), redirectsFile);
    }
    // Stamp the CSP into both HTML documents (idempotent — see
    // injectCspMeta). share/index.html may be absent in exotic builds.
    const entryPath = join(distDir, 'index.html');
    writeFileSync(entryPath, injectCspMeta(readFileSync(entryPath, 'utf8'), metaCsp));
    const sharePath = join(distDir, 'share', 'index.html');
    if (existsSync(sharePath)) {
      writeFileSync(sharePath, injectCspMeta(readFileSync(sharePath, 'utf8'), shareCsp));
    }

    console.log(`[build-headers] wrote dist/_headers`);
    console.log(`[build-headers] wrote dist/.htaccess (Apache)`);
    console.log(`[build-headers] pinned ${scriptHashes.length} inline script hash(es)`);
    console.log(`[build-headers] injected CSP meta into index.html + share/index.html`);
    console.log(`[build-headers] api origin: ${apiBase === '' ? 'same-origin (/api)' : apiBase}`);
    if (redirectsFile) {
      console.log(`[build-headers] wrote dist/_redirects (/api/* proxy)`);
    }
    console.log(`[build-headers] wrote dist/share/config.js`);
    console.log(`[build-headers] csp: ${csp}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
