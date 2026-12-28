/**
 * Post-build step: generates dist/sw.js with a precache manifest derived
 * from the actual build output, so hashed Vite assets are always cached.
 *
 * The generated service worker serves same-origin GET requests cache-first
 * (stale-while-revalidate): precached content paints instantly and keeps
 * working offline, while a background network pass freshens the cache for
 * the next load. Range requests (audio seeking), cross-origin traffic and
 * — above all — API calls bypass the worker entirely: /api responses are
 * live data (note lists, share links that can be revoked), never cache
 * fodder.
 *
 * What gets precached is a three-way classification:
 *
 *   1. The APP SHELL — every asset the entry page references (the main
 *      bundle, the stylesheets, the icons, the manifest) — is precached
 *      regardless of size. The shell is what "offline-capable" promises;
 *      runtime-caching it instead meant offline only worked from the
 *      SECOND controlled visit, because the first visit's requests never
 *      went through the worker.
 *   2. Other public/ files (fonts, small sounds, images) up to
 *      MAX_PRECACHE_BYTES — same as before.
 *   3. Everything else — lazy feature chunks (exports, the unicode table,
 *      the music engines) and oversized files — is runtime-cached on
 *      first use: never downloaded until the feature asks for it, offline
 *      from then on.
 */
import { createHash } from 'node:crypto';
import { readdirSync, statSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Public assets over this size are runtime-cached on first use, never
 * precached. Does NOT apply to the app shell — see shellAssetPaths. */
export const MAX_PRECACHE_BYTES = 512 * 1024;

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      out.push(...walk(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

/**
 * Dotfiles are server/OS directives, never site assets. The production
 * fire this guards against: build-headers.mjs writes dist/.htaccess (the
 * Apache twin of Netlify's _headers) BEFORE this script runs, and Apache
 * answers .htaccess with 403 by default (<Files ".ht*"> Require all
 * denied). One 403 inside cache.addAll() rejects the entire install —
 * no worker ever activates, so offline, installability and the update
 * flow all silently die on that host while the same build stays healthy
 * on hosts that 404 or serve the file. Dotfiles must not exist as far
 * as the worker is concerned. (Files INSIDE dot-directories, like
 * .well-known/assetlinks.json, keep their normal classification — only
 * the file's own basename is inspected.)
 */
const isDotfile = (rel) => (rel.split('/').pop() ?? '').startsWith('.');

/**
 * Assets the entry page references directly (script src / link href /
 * img src): the app shell. Same-origin, base-relative URLs only —
 * cross-origin references are none of the precache's
 * business. With a subpath build (VITE_BASE_PATH=/padify/) Vite emits
 * /padify/assets/…, so refs are only recognized under the configured base.
 *
 * One deliberate exclusion: `<link … data-padify-lazy-preload>` — the
 * drawing chunk's modulepreload hint (vite.config.ts's
 * preloadDrawingChunk). A preload hint is NOT a shell dependency: the
 * chunk stays runtime-cached on first use (offline from the first
 * drawing), and users who never draw never precache 1+ MB they will not
 * open.
 *
 * @returns {Set<string>} dist-relative paths
 */
export function shellAssetPaths(distDir, basePath = '') {
  const html = readFileSync(join(distDir, 'index.html'), 'utf-8')
    // Strip the marked preload hint BEFORE scanning — one regex, one
    // attribute, scoped to the links the drawing build injects.
    .replace(/<link[^>]*data-padify-lazy-preload[^>]*>/g, '');
  const paths = new Set();
  const prefix = `${basePath}/`;
  for (const m of html.matchAll(/(?:src|href)=["']([^"']+)["']/g)) {
    const url = m[1];
    // Root-relative (starts with a single /), not protocol-relative or
    // absolute, not an in-page anchor.
    if (!url.startsWith('/') || url.startsWith('//') || url.startsWith('/#')) continue;
    if (!url.startsWith(prefix)) continue;
    paths.add(url.slice(prefix.length));
  }
  return paths;
}

/**
 * Normalizes VITE_BASE_PATH to '' (site root) or '/segment/…' without a
 * trailing slash, failing loudly on anything else — the worker's URLs are
 * derived from it, so a wrong base quietly caches nothing and breaks
 * offline instead of failing the build.
 */
export function normalizeBasePath(raw) {
  const trimmed = String(raw ?? '').trim();
  if (trimmed === '') {
    return '';
  }
  // Accept both spellings ('/padify' and '/padify/') before validating —
  // the trailing-slash form is what Vite's own base expects.
  const value = trimmed.replace(/\/+$/, '');
  if (value === '') {
    return ''; // '/' (or '///') — the site root
  }
  if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@-]*$/.test(value)) {
    throw new Error(
      `[build-sw] VITE_BASE_PATH must be '/' or an absolute path like '/padify/' (got "${value}")`,
    );
  }
  return value;
}

/**
 * The pathname prefixes the fetch handler must never touch with a cache:
 * the API's mount points. '/api/' is the root default; a path-bearing
 * VITE_API_BASE (https://host/padifyapi) adds its path because those
 * requests are same-origin and would otherwise fall through to the
 * cache-first strategy.
 */
export function apiBypassPrefixes(apiBase = '') {
  const prefixes = ['/api/'];
  if (apiBase) {
    try {
      const { pathname } = new URL(apiBase);
      if (pathname && pathname !== '/') {
        prefixes.push(pathname.endsWith('/') ? pathname : `${pathname}/`);
      }
    } catch {
      // build-headers validates VITE_API_BASE first; unreachable here.
    }
  }
  return prefixes;
}

/**
 * Builds the service worker source for a build output directory.
 * Exported so tests can exercise the generator against a fixture tree;
 * the CLI wrapper at the bottom runs it against ../dist after `vite build`.
 *
 * @param {string} distDir
 * @param {{ basePath?: string, apiBase?: string }} [options] — basePath is
 *   the normalized VITE_BASE_PATH ('' = site root); apiBase is the raw
 *   VITE_API_BASE ('' = same-origin /api).
 * @returns {{ source: string, cacheVersion: string, precacheUrls: string[], runtimeCachedFiles: string[] }}
 */
export function generateServiceWorker(distDir, options = {}) {
  if (!existsSync(distDir)) {
    throw new Error(`[build-sw] ${distDir} not found. Run \`vite build\` first.`);
  }
  const basePath = 'basePath' in options ? normalizeBasePath(options.basePath) : '';
  const apiBase = String(options.apiBase ?? '')
    .trim()
    .replace(/\/+$/, '');

  const entries = walk(distDir)
    .map((full) => ({
      rel: relative(distDir, full).split('\\').join('/'),
      size: statSync(full).size,
    }))
    .filter((entry) => entry.rel !== 'sw.js')
    // build-headers.mjs runs before this script and drops Netlify's own
    // config files (_headers, _redirects) into dist/. They are deploy
    // directives for the CDN, not site assets — the worker must not
    // precache or runtime-cache them.
    .filter((entry) => entry.rel !== '_headers' && entry.rel !== '_redirects')
    // Same class of directive for Apache hosts (.htaccess) and OS/editor
    // droppings (.DS_Store) — see isDotfile. One 403 answering a precache
    // fetch is a failed install, which is a dead PWA on that host.
    .filter((entry) => !isDotfile(entry.rel))
    .sort((a, b) => a.rel.localeCompare(b.rel));

  const shell = shellAssetPaths(distDir, basePath);
  const isShell = (rel) => shell.has(rel);
  // The canvas fonts (dist/vendor/excalidraw/, copied by vite.config.ts's
  // copyExcalidrawFonts) belong with the lazy drawing chunk: they only
  // matter once a drawing note opens, and precaching 14 MB of woff2 into
  // every install (each Xiaolai subset sits under the 512 KB cap) would
  // tax users who never draw. Same class as the lazy chunks — runtime-
  // cached on first font use.
  //
  // The ORT runtime (dist/vendor/ort/, copied by copyOrtRuntime) is the
  // transcription worker's wasm: ~21 MB that only a user who clicks
  // "Transcribe" ever fetches. Same class again — runtime-cached on
  // first use, never precached.
  // The sound library is the same class: ambience and tape sounds are
  // runtime-cached on first play, never install bandwidth for a feature
  // the visitor may never open.
  const isLazyChunk = (rel) =>
    rel.startsWith('sounds/') ||
    (rel.startsWith('assets/') && !shell.has(rel)) ||
    rel.startsWith('vendor/excalidraw/') ||
    rel.startsWith('vendor/ort/');

  // The keyboard-shortcuts ROWS are lazy at boot (see app-shortcuts.ts), but
  // the sheet is a static reference, not a feature the visitor opts into:
  // install it so the first offline open is not an empty dialog. It is one
  // ~64 KB chunk, far less than the boot DOM it replaced.
  const isReferenceChunk = (rel) =>
    /^assets\/(keyboard-shortcuts-sections|preferences-modal)-[^/]+\.js$/.test(rel);

  // Precache: the shell (any size) + other public files up to the cap.
  // Runtime: lazy chunks + oversized files — cached by the fetch handler
  // the first time the feature actually asks for them.
  const precached = entries.filter(
    (entry) =>
      isReferenceChunk(entry.rel) ||
      (!isLazyChunk(entry.rel) && (entry.size <= MAX_PRECACHE_BYTES || isShell(entry.rel))),
  );
  const precachedSet = new Set(precached);
  const runtimeCached = entries.filter(
    (entry) =>
      !precachedSet.has(entry) &&
      (isLazyChunk(entry.rel) || (entry.size > MAX_PRECACHE_BYTES && !isShell(entry.rel))),
  );

  // Cache URLs are base-relative. Directories are served with a trailing
  // slash by static hosts, so precache both spellings for the entry page.
  const entryUrl = basePath ? `${basePath}/` : '/';
  const precacheUrls = [entryUrl, ...precached.map((entry) => `${basePath}/${entry.rel}`)];

  // Hash the CONTENT of the precached files (not just URLs) so that edits
  // to public/ assets (css, images) bump the cache version even when their
  // URLs stay stable. Runtime-cached files (lazy chunks, oversized) are
  // deliberately excluded: they are refreshed by the fetch handler's
  // background revalidation instead.
  const hash = createHash('sha256').update(precacheUrls.join('|'));
  for (const entry of precached) {
    hash.update(readFileSync(join(distDir, entry.rel)));
  }
  const cacheVersion = `app-v${hash.digest('hex').slice(0, 10)}`;

  const source = `/* Generated by scripts/build-sw.mjs — do not edit by hand. */
const CACHE_VERSION = '${cacheVersion}';
const CACHE_FILES = ${JSON.stringify(precacheUrls, null, 4)};
const API_BYPASS_PREFIXES = ${JSON.stringify(apiBypassPrefixes(apiBase))};
const INDEX_FALLBACK = '${basePath}/index.html';
// The share island's own document (COR-9): an offline navigation to a
// share link must answer the READ-ONLY island, not the signed-in
// editor's shell. The island's index IS precached (a small html file);
// the navigation URL itself never precache-matches (its query string
// makes every /share/?t=… unique), so the fetch handler needs this
// explicit fallback answer.
const SHARE_FALLBACK = '${basePath}/share/index.html';
const SHARE_PATH_PREFIX = '${basePath}/share/';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => cache.addAll(CACHE_FILES))
  );
  // No skipWaiting() here. Taking over mid-session swaps the running
  // page's worker and (on activate) deletes the previous build's caches —
  // deferred chunks of the RUNNING version would then 404 against the
  // NEW precache. Activation waits for the page's consent: it sends
  // { type: 'SKIP_WAITING' } only after the user accepted the update
  // prompt, and the controllerchange handler reloads into the new build.
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  // REFRESH_SHELL — the stale-shell escape hatch (issue #172's open
  // glitch). A deploy swaps every hashed asset while a long-running tab
  // still resolves the OLD lazy-chunk names: its next dynamic import
  // 404s and no in-tab retry can help, because the names it holds no
  // longer exist on the server. The page asks THIS handler to re-fetch
  // the whole precache network-first (cache:'reload' bypasses the HTTP
  // cache too), so the reload it performs afterwards boots the NEW build
  // from the freshened cache — the deterministic version of the hard
  // refresh. Only 200/basic answers land in the cache (same rule as the
  // fetch handler below); anything else keeps its previous copy, and the
  // ack reports what happened either way.
  if (event.data && event.data.type === 'REFRESH_SHELL') {
    const reply = (message) => {
      if (event.source) event.source.postMessage(message);
    };
    event.waitUntil(
      (async () => {
        const cache = await caches.open(CACHE_VERSION);
        let refreshed = 0;
        for (const url of CACHE_FILES) {
          try {
            const response = await fetch(url, { cache: 'reload' });
            if (response && response.status === 200 && response.type === 'basic') {
              await cache.put(url, response);
              refreshed += 1;
            }
          } catch (error) {
            // Offline or a failed asset: keep the cached copy. The reload
            // below still runs — the freshened subset is the best shot.
          }
        }
        reply({ type: 'SHELL_REFRESHED', refreshed, total: CACHE_FILES.length });
      })()
    );
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      // Only this worker's own generations go. The old "every key that is
      // not the current one" swept every other Cache Storage name on the
      // origin — including the transcription model cache
      // (src/editor/transcribe-model-cache.ts, tens of MB) — so every
      // accepted update forced a full model re-download.
      Promise.all(
        keys
          .filter((key) => key !== CACHE_VERSION && /^app-v/.test(key))
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;

  // Plain same-origin GETs only. Range requests (audio seeking) go
  // straight to the network so media playback stays byte-accurate, and
  // cross-origin traffic is none of this worker's business.
  if (request.method !== 'GET' || request.headers.has('range')) {
    return;
  }
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  // The API is never the worker's business either. A cached /api/notes
  // would hand back a stale note list — and a cached /api/share/:token
  // keeps a REVOKED share readable long after its owner cancelled it.
  // API calls go straight to the network; offline means offline, which
  // the sync layer already surfaces as its own retry state. Deployments
  // that mount the API under a subpath (VITE_API_BASE=https://host/api)
  // carry that path in API_BYPASS_PREFIXES for the same reason.
  if (API_BYPASS_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
    return;
  }

  // Navigations (documents) and assets (scripts, styles, fonts, images,
  // the transcription worker's .wasm) answer differently below: the app
  // shell serves an offline navigation, but an ASSET that cannot be
  // fetched must fail — an index.html body handed to a non-document
  // request is how a wasm compile dies on the SPA fallback's bytes
  // ("expected magic word ... found 3c 21 44 6f").
  const isNavigation = request.mode === 'navigate';
  // Share island ASSETS (its scripts and styles) are network-first: the
  // sanitizer that protects strangers rides in share/sanitize-note.js, and
  // the cache-first answer below kept serving the previous build's copy to
  // every returning visitor until the waiting worker was activated — a
  // sanitizer fix reached them one page load late. The share page needs
  // the network for its note anyway; the cache answers only offline.
  const shareAsset = !isNavigation && url.pathname.startsWith(SHARE_PATH_PREFIX);

  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            // A 200 that is actually the SPA fallback (or an error page)
            // masquerading as an asset: serving it hands the consumer
            // HTML where bytes were promised, and caching it would pin
            // that lie over the URL for the whole cache version's life.
            // Navigations ARE documents — HTML is their honest body.
            const contentType = response.headers.get('content-type') ?? '';
            if (contentType.includes('text/html') && !isNavigation) {
              return Response.error();
            }
            const copy = response.clone();
            return caches
              .open(CACHE_VERSION)
              .then((cache) => cache.put(request, copy))
              .then(() => response);
          }
          return response;
        })
        .catch(() => null);

      if (cached) {
        if (!shareAsset) {
          // Cache-first with background revalidation: the cached copy is
          // served instantly, and the network pass (when it succeeds)
          // freshens the cache for the next load.
          event.waitUntil(network);
          return cached;
        }
      }

      // A share asset: the network's copy when there is one, the cached
      // one only when the network failed. No cache at all: the network's
      // answer, else the offline answer below.
      return network
        .then((response) => response || cached || null)
        .then((response) => {
        if (response) return response;
        // No cache, no network. A document gets its own offline answer —
        // a share navigation gets the share island (COR-9: the old
        // always-INDEX_FALLBACK answer half-booted the signed-in user's
        // editor, no note, at the one surface that serves strangers);
        // anything else gets the app shell. An asset gets an honest
        // network error — never shell HTML, which only compiles, parses
        // or renders as garbage.
        if (isNavigation) {
          if (url.pathname === SHARE_PATH_PREFIX.slice(0, -1) || url.pathname.startsWith(SHARE_PATH_PREFIX)) {
            return caches.match(SHARE_FALLBACK);
          }
          return caches.match(INDEX_FALLBACK);
        }
        return Response.error();
      });
    })
  );
});
`;

  return {
    source,
    cacheVersion,
    precacheUrls,
    runtimeCachedFiles: runtimeCached.map((entry) => entry.rel),
  };
}

// CLI entry point — skip when the module is imported (e.g. by vitest).
if (process.argv[1] && process.argv[1].endsWith('build-sw.mjs')) {
  const distDir = fileURLToPath(new URL('../dist', import.meta.url));
  try {
    const basePath = normalizeBasePath(process.env.VITE_BASE_PATH || '/');
    const apiBase = String(process.env.VITE_API_BASE ?? '').trim();
    const { source, cacheVersion, precacheUrls, runtimeCachedFiles } = generateServiceWorker(
      distDir,
      { basePath, apiBase },
    );
    writeFileSync(join(distDir, 'sw.js'), source);

    console.log(`[build-sw] wrote dist/sw.js`);
    console.log(`[build-sw] cache version: ${cacheVersion}`);
    console.log(`[build-sw] base path: ${basePath === '' ? '/ (site root)' : basePath}`);
    console.log(
      `[build-sw] precached ${precacheUrls.length} entries (app shell + small public assets)`,
    );
    if (runtimeCachedFiles.length > 0) {
      console.log(
        `[build-sw] ${runtimeCachedFiles.length} lazy/oversized files runtime-cached on first use:`,
      );
      for (const file of runtimeCachedFiles) {
        console.log(`[build-sw]   ${file}`);
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
