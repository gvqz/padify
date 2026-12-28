import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  generateServiceWorker,
  MAX_PRECACHE_BYTES,
  normalizeBasePath,
} from '../scripts/build-sw.mjs';

// The SW generator is build infrastructure that has to keep working across
// the upcoming rewrites — these tests pin its structural contracts: the
// precache manifest (what gets cached at install), the three-way
// classification (shell / small public assets / runtime-cached long tail)
// and the fetch strategy (cache-first with background revalidation).

let fixtureDir: string;

beforeEach(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'padify-sw-'));
});

afterEach(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function write(rel: string, content: string): void {
  const target = join(fixtureDir, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/** A realistic entry page: shell assets referenced the way Vite emits
 * them (script src / link href), so the fixture exercises the real
 * classification path instead of an empty page with orphaned files. */
const shellHtml = (extraHead = ''): string =>
  `<html><head><script type="module" src="/assets/main.js"></script>` +
  `<link rel="stylesheet" href="/css/style.css" />${extraHead}</head>` +
  `<body>padify</body></html>`;

describe('precache manifest', () => {
  it('precaches both entry spellings plus the referenced shell', () => {
    write('index.html', shellHtml());
    write('assets/main.js', 'console.log("padify main");');
    write('css/style.css', 'body { margin: 0 }');

    const build = generateServiceWorker(fixtureDir);

    expect(build.precacheUrls).toEqual(
      expect.arrayContaining(['/', '/index.html', '/assets/main.js', '/css/style.css']),
    );
    expect(build.runtimeCachedFiles).toEqual([]);
  });

  it('precaches the app shell regardless of size — offline works from the first install', () => {
    // The regression this pins: the main bundle is bigger than the size
    // cap, and it used to be the ONE asset the worker refused to precache
    // — so "offline-capable" was untrue until the second controlled visit.
    write('index.html', shellHtml());
    write('assets/main.js', 'x'.repeat(MAX_PRECACHE_BYTES + 1));

    const build = generateServiceWorker(fixtureDir);

    expect(build.precacheUrls).toContain('/assets/main.js');
    expect(build.runtimeCachedFiles).toEqual([]);
  });

  it('runtime-caches lazy chunks on first use, even small ones', () => {
    // Lazy feature chunks (exports, unicode table, the music engines) are
    // NOT referenced by the entry page — under the cap or not, they wait
    // for the feature to ask for them.
    write('index.html', shellHtml());
    write('assets/main.js', 'console.log("padify main");');
    write('assets/index-lazy.js', 'console.log("lazy feature");');

    const build = generateServiceWorker(fixtureDir);

    expect(build.precacheUrls).not.toContain('/assets/index-lazy.js');
    expect(build.runtimeCachedFiles).toEqual(['assets/index-lazy.js']);
  });

  it('precaches the shortcuts reference chunk — the offline first open is not empty', () => {
    // The rows are lazy at boot, but the sheet is a static reference: one
    // ~64 KB chunk at install beats an empty dialog on a plane.
    write('index.html', shellHtml());
    write('assets/main.js', 'console.log("padify main");');
    write('assets/keyboard-shortcuts-sections-abc123.js', 'export default "<section></section>";');
    write('assets/preferences-modal-def456.js', 'export default "<div></div>";');

    const build = generateServiceWorker(fixtureDir);

    expect(build.precacheUrls).toContain('/assets/keyboard-shortcuts-sections-abc123.js');
    expect(build.precacheUrls).toContain('/assets/preferences-modal-def456.js');
    expect(build.runtimeCachedFiles).toEqual([]);
  });
  it('runtime-caches the ORT runtime — transcription wasm waits for its user', () => {
    // dist/vendor/ort/ (vite.config.ts's copyOrtRuntime): ~21 MB the
    // majority of users never fetch. Precaching it into every install
    // would be the fonts mistake again.
    write('index.html', shellHtml());
    write('assets/main.js', 'console.log("padify main");');
    write('vendor/ort/ort-wasm-simd-threaded.jsep.wasm', 'wasm-bytes');
    write('vendor/ort/ort-wasm-simd-threaded.jsep.mjs', 'export {}');

    const build = generateServiceWorker(fixtureDir);

    expect(build.precacheUrls).not.toContain('/vendor/ort/ort-wasm-simd-threaded.jsep.wasm');
    expect(build.runtimeCachedFiles).toEqual([
      'vendor/ort/ort-wasm-simd-threaded.jsep.mjs',
      'vendor/ort/ort-wasm-simd-threaded.jsep.wasm',
    ]);
  });

  it('runtime-caches the sound library, even below the size cap', () => {
    write('index.html', shellHtml());
    write('sounds/rain.mp3', 'x'.repeat(MAX_PRECACHE_BYTES + 1));
    write('sounds/chime.mp3', 'x'.repeat(2048));

    const build = generateServiceWorker(fixtureDir);

    expect(build.precacheUrls).not.toContain('/sounds/chime.mp3');
    expect(build.precacheUrls).not.toContain('/sounds/rain.mp3');
    expect(build.runtimeCachedFiles).toEqual(['sounds/chime.mp3', 'sounds/rain.mp3']);
  });

  it('never precaches a stale sw.js left by a previous build', () => {
    write('index.html', shellHtml());
    write('sw.js', '/* previous build output */');

    const build = generateServiceWorker(fixtureDir);

    expect(build.precacheUrls).not.toContain('/sw.js');
    expect(build.runtimeCachedFiles).not.toContain('sw.js');
  });

  it('never caches Netlify deploy config files dropped by build-headers', () => {
    // build-headers.mjs now runs BEFORE this script and writes _headers
    // (and _redirects when VITE_API_BASE is set) into dist/. They are CDN
    // directives, not site assets — the worker must ignore them entirely.
    write('index.html', shellHtml());
    write('assets/main.js', 'console.log("padify main");');
    write('_headers', '/*\n  X-Content-Type-Options: nosniff\n');
    write('_redirects', '/api/*  https://api.example.com/:splat  200!\n');

    const build = generateServiceWorker(fixtureDir);

    expect(build.precacheUrls).not.toContain('/_headers');
    expect(build.precacheUrls).not.toContain('/_redirects');
    expect(build.runtimeCachedFiles).not.toContain('_headers');
    expect(build.runtimeCachedFiles).not.toContain('_redirects');
  });

  it('never caches dotfiles — one 403 on .htaccess is a dead install on Apache hosts', () => {
    // The production fire this pins: the deployed AlwaysData worker listed
    // "/padify/.htaccess" in CACHE_FILES, and Apache answers .htaccess with
    // 403 — cache.addAll() treats that single rejection as a failed install,
    // so the worker never activated and offline/updates were dead on that
    // host (verified live: sw.js served 200 with .htaccess in the manifest,
    // .htaccess itself 403). Dotfiles are deploy directives and droppings,
    // not assets: the worker must not know they exist, in EITHER list —
    // a runtime-cached dotfile would 403/404 on first use just the same.
    write('index.html', shellHtml());
    write('assets/main.js', 'console.log("padify main");');
    write('.htaccess', 'Require all denied\n');
    write('sounds/.DS_Store', 'finder droppings');

    const build = generateServiceWorker(fixtureDir);

    expect(build.precacheUrls).not.toContain('/.htaccess');
    expect(build.precacheUrls).not.toContain('/sounds/.DS_Store');
    expect(build.runtimeCachedFiles).not.toContain('.htaccess');
    expect(build.runtimeCachedFiles).not.toContain('sounds/.DS_Store');
  });

  it('still classifies files that merely live inside a dot-directory', () => {
    // Only the file's OWN basename makes it a dotfile: .well-known/
    // contents (apple-app-site-links, assetlinks.json) are real, servable
    // public assets and keep their normal small-file precache treatment.
    write('index.html', shellHtml());
    write('assets/main.js', 'console.log("padify main");');
    write('.well-known/assetlinks.json', '{}');

    const build = generateServiceWorker(fixtureDir);

    expect(build.precacheUrls).toContain('/.well-known/assetlinks.json');
  });
});

describe('cache version', () => {
  it('changes when precached content changes', () => {
    write('index.html', shellHtml());
    write('assets/main.js', 'v1');
    const before = generateServiceWorker(fixtureDir).cacheVersion;

    write('assets/main.js', 'v2');
    const after = generateServiceWorker(fixtureDir).cacheVersion;

    expect(after).not.toEqual(before);
  });

  it('stays stable when only a runtime-cached file changes', () => {
    write('index.html', shellHtml());
    write('assets/main.js', 'console.log("padify main");');
    write('sounds/rain.mp3', 'x'.repeat(MAX_PRECACHE_BYTES + 1));
    write('assets/index-lazy.js', 'console.log("lazy v1");');
    const before = generateServiceWorker(fixtureDir).cacheVersion;

    // Runtime-cached assets (lazy chunks, oversized) live in the runtime
    // cache and are refreshed by the fetch handler's background
    // revalidation — a version bump here would needlessly drop every
    // runtime-cached sound and every lazy chunk the user already fetched.
    write('sounds/rain.mp3', 'y'.repeat(MAX_PRECACHE_BYTES + 1));
    write('assets/index-lazy.js', 'console.log("lazy v2");');
    const after = generateServiceWorker(fixtureDir).cacheVersion;

    expect(after).toEqual(before);
  });
});

describe('fetch strategy', () => {
  const fetchHandler = (source: string): string =>
    source.slice(source.indexOf("self.addEventListener('fetch'"));

  it('serves cache-first with background revalidation', () => {
    write('index.html', shellHtml());
    const handler = fetchHandler(generateServiceWorker(fixtureDir).source);

    // The cache lookup must precede the network call — this is the guard
    // against regressing to the old network-first handler.
    const cachePosition = handler.indexOf('caches.match(request)');
    const networkPosition = handler.indexOf('fetch(request)');
    expect(cachePosition).toBeGreaterThan(-1);
    expect(networkPosition).toBeGreaterThan(cachePosition);
    expect(handler).toContain('if (cached)');
  });

  it('share island ASSETS are network-first — a sanitizer fix reaches returning visitors on the first load', async () => {
    // The sanitizer that protects strangers rides in share/sanitize-note.js.
    // Cache-first kept serving the previous build's copy to every returning
    // visitor until the waiting worker was activated. The share page needs
    // the network for its note anyway; the cache answers only offline.
    write('index.html', shellHtml());
    const handler = fetchHandler(generateServiceWorker(fixtureDir).source);
    const origin = 'https://app.test';
    const cachedCopy = { tag: 'old-cached' };
    const freshCopy = {
      tag: 'fresh-network',
      status: 200,
      type: 'basic',
      headers: { get: () => 'application/javascript' },
      clone: () => freshCopy,
    };
    const put: string[] = [];
    type FakeRequest = { method: string; headers: { has(): boolean }; mode: string; url: string };
    type FakeEvent = {
      request: FakeRequest;
      respondWith(work: Promise<unknown>): void;
      waitUntil(): void;
    };
    let registered: ((event: FakeEvent) => void) | null = null;
    let responded: Promise<unknown> | null = null;
    runInNewContext(handler, {
      self: {
        addEventListener: (_type: string, onFetch: (event: FakeEvent) => void) => {
          registered = onFetch;
        },
        location: { origin },
      },
      caches: {
        // Everything is cached — the previous build's copies.
        match: async () => cachedCopy,
        open: async () => ({
          put: async (request: { url: string }) => {
            put.push(new URL(request.url).pathname);
          },
        }),
      },
      fetch: async () => freshCopy,
      URL,
      Response: { error: () => 'network-error' },
      API_BYPASS_PREFIXES: ['/api/'],
      SHARE_PATH_PREFIX: '/share/',
      INDEX_FALLBACK: '/index.html',
      SHARE_FALLBACK: '/share/index.html',
      CACHE_VERSION: 'app-v1',
    });
    const answerFor = (path: string): Promise<unknown> => {
      registered!({
        request: {
          method: 'GET',
          headers: { has: () => false },
          mode: 'asset',
          url: `${origin}${path}`,
        },
        respondWith: (work) => {
          responded = work;
        },
        waitUntil: () => undefined,
      });
      return responded!;
    };

    // A share asset answers with the NETWORK's copy; an app asset still
    // answers from the cache. The fresh share copy freshens the cache.
    expect(await answerFor('/share/sanitize-note.js')).toBe(freshCopy);
    expect(await answerFor('/assets/main.js')).toBe(cachedCopy);
    expect(put).toContain('/share/sanitize-note.js');
  });

  it('lets range requests and cross-origin traffic bypass the worker', () => {
    write('index.html', shellHtml());
    const handler = fetchHandler(generateServiceWorker(fixtureDir).source);

    expect(handler).toContain("request.headers.has('range')");
    expect(handler).toContain('origin !== self.location.origin');
  });

  it('never answers /api from a cache — live data bypasses the worker', () => {
    write('index.html', shellHtml());
    const { source } = generateServiceWorker(fixtureDir);
    const handler = fetchHandler(source);

    // The /api escape must fire BEFORE any respondWith — a cached note
    // list or a revoked share served from the cache is the regression
    // this pins out.
    const apiPosition = handler.indexOf('API_BYPASS_PREFIXES.some');
    const respondPosition = handler.indexOf('event.respondWith');
    expect(apiPosition).toBeGreaterThan(-1);
    expect(respondPosition).toBeGreaterThan(apiPosition);
    // …and the root deployment's bypass list is exactly the API mount.
    expect(source).toContain('const API_BYPASS_PREFIXES = ["/api/"]');
  });

  it('the offline index.html fallback is for navigations only — assets fail honestly', () => {
    // The transcription wasm fire this pins: a fetch for the ORT runtime
    // that the network could not answer used to fall through to the
    // cached index.html, whose bytes then reached WebAssembly.instantiate
    // and died on the magic word ("found 3c 21 44 6f" — the SPA shell's
    // "<!Do"). Assets must fail as assets; only documents get the shell.
    write('index.html', shellHtml());
    const handler = fetchHandler(generateServiceWorker(fixtureDir).source);

    expect(handler).toContain("const isNavigation = request.mode === 'navigate'");
    const fallbackPosition = handler.indexOf('caches.match(INDEX_FALLBACK)');
    const navigationGuardPosition = handler.indexOf('if (isNavigation)');
    expect(navigationGuardPosition).toBeGreaterThan(-1);
    expect(fallbackPosition).toBeGreaterThan(navigationGuardPosition);
    expect(handler).toContain('return Response.error()');
  });

  it('an HTML body answering an asset request is a failure, never a cached payload', () => {
    // The poisoning twin: a host whose SPA fallback answers a missing
    // asset with 200 text/html used to have that body CACHED under the
    // asset URL (status 200 + basic passed the guard), pinning the lie
    // for the whole cache version's life. HTML for a non-document
    // request is now refused outright — not served, not cached.
    write('index.html', shellHtml());
    const handler = fetchHandler(generateServiceWorker(fixtureDir).source);

    expect(handler).toContain("contentType.includes('text/html')");
    const htmlGuardPosition = handler.indexOf("contentType.includes('text/html')");
    const cachePutPosition = handler.indexOf('cache.put(request, copy)');
    expect(cachePutPosition).toBeGreaterThan(-1);
    // The guard must fire before the response is cached.
    expect(htmlGuardPosition).toBeLessThan(cachePutPosition);
  });
});

describe('the update contract — activation waits for the page', () => {
  it('install does NOT skipWaiting: a running page must consent first', () => {
    write('index.html', shellHtml());
    const source = generateServiceWorker(fixtureDir).source;
    const installHandler = source.slice(
      source.indexOf("self.addEventListener('install'"),
      source.indexOf("self.addEventListener('message'"),
    );

    expect(installHandler).not.toContain('self.skipWaiting()');
    // The takeover happens on the page's message, never on install —
    // and the whole worker owns exactly one skipWaiting call site.
    expect(source.match(/self\.skipWaiting\(\)/g)?.length).toBe(1);
  });

  it('the worker answers { type: "SKIP_WAITING" } with self.skipWaiting()', () => {
    write('index.html', shellHtml());
    const source = generateServiceWorker(fixtureDir).source;

    const messageHandler = source.slice(
      source.indexOf("self.addEventListener('message'"),
      source.indexOf("self.addEventListener('activate'"),
    );
    expect(messageHandler).toContain("event.data.type === 'SKIP_WAITING'");
    expect(messageHandler).toContain('self.skipWaiting()');
  });

  it('activate retires only the worker’s own generations — the model cache survives an update', async () => {
    // Cache Storage is per origin, and the app shares it: this worker's
    // app-v* generations beside the transcription model cache
    // (src/editor/transcribe-model-cache.ts, tens of MB). The old activate
    // deleted every key that was not the current one, so every accepted
    // update wiped the model and forced a full re-download.
    write('index.html', shellHtml());
    const source = generateServiceWorker(fixtureDir).source;
    const activateHandler = source.slice(
      source.indexOf("self.addEventListener('activate'"),
      source.indexOf("self.addEventListener('fetch'"),
    );
    const deleted: string[] = [];
    type ActivateEvent = { waitUntil(work: Promise<unknown>): void };
    let registered: ((event: ActivateEvent) => void) | null = null;
    let settled: Promise<unknown> | null = null;
    const self = {
      addEventListener: (_type: string, handler: (event: ActivateEvent) => void) => {
        registered = handler;
      },
      clients: { claim: () => undefined },
    };
    const caches = {
      keys: async () => ['app-vCURRENT', 'app-vSTALE', 'transformers-cache'],
      delete: async (key: string) => {
        deleted.push(key);
        return true;
      },
    };
    runInNewContext(activateHandler, { self, caches, CACHE_VERSION: 'app-vCURRENT' });
    expect(registered).not.toBeNull();
    registered!({ waitUntil: (work) => void (settled = work) });
    await settled;

    expect(deleted).toEqual(['app-vSTALE']);
  });
});

describe('subpath deployments (VITE_BASE_PATH)', () => {
  const shellHtmlUnder = (base: string): string =>
    `<html><head><script type="module" src="${base}/assets/main.js"></script>` +
    `<link rel="stylesheet" href="${base}/css/style.css" /></head><body>padify</body></html>`;

  it('normalizes both spellings and rejects anything that is not a path', () => {
    expect(normalizeBasePath('/padify/')).toBe('/padify');
    expect(normalizeBasePath('/padify')).toBe('/padify');
    expect(normalizeBasePath('/')).toBe('');
    expect(normalizeBasePath('')).toBe('');
    expect(() => normalizeBasePath('padify')).toThrow(/VITE_BASE_PATH/);
    expect(() => normalizeBasePath('https://x.example.com/')).toThrow(/VITE_BASE_PATH/);
    expect(() => normalizeBasePath('/a b')).toThrow(/VITE_BASE_PATH/);
  });

  it('prefixes every precache URL with the base and still finds the shell under it', () => {
    write('index.html', shellHtmlUnder('/padify'));
    write('assets/main.js', 'console.log("padify main");');
    write('css/style.css', 'body { margin: 0 }');

    const build = generateServiceWorker(fixtureDir, { basePath: '/padify' });

    expect(build.precacheUrls).toEqual(
      expect.arrayContaining([
        '/padify/',
        '/padify/index.html',
        '/padify/assets/main.js',
        '/padify/css/style.css',
      ]),
    );
    expect(build.runtimeCachedFiles).toEqual([]);
  });

  it('ignores shell references outside the base', () => {
    write(
      'index.html',
      `<html><head><script type="module" src="https://cdn.example.com/x.js"></script>` +
        `<link rel="stylesheet" href="/elsewhere/style.css" /></head><body>padify</body></html>`,
    );

    const build = generateServiceWorker(fixtureDir, { basePath: '/padify' });

    expect(build.precacheUrls).not.toContain('/elsewhere/style.css');
    expect(build.precacheUrls).not.toContain('/padify/elsewhere/style.css');
  });

  it('falls back to the base-prefixed index.html, never the domain root', () => {
    write('index.html', shellHtmlUnder('/padify'));

    const { source } = generateServiceWorker(fixtureDir, { basePath: '/padify/' });

    expect(source).toContain("const INDEX_FALLBACK = '/padify/index.html'");
  });

  it('adds a path-bearing API base to the bypass list so live data skips the cache', () => {
    write('index.html', shellHtmlUnder('/padify'));

    const { source } = generateServiceWorker(fixtureDir, {
      basePath: '/padify',
      apiBase: 'https://functionhost.example.com/padifyapi',
    });

    // Same-origin /padifyapi requests must not fall through to the
    // cache-first strategy — a stale note list or a revoked share served
    // from the cache is exactly what the /api escape exists to prevent.
    expect(source).toContain('const API_BYPASS_PREFIXES = ["/api/","/padifyapi/"]');
  });

  it('keeps the bypass list at the plain /api mount for an origin-only base', () => {
    write('index.html', shellHtmlUnder('/padify'));

    const { source } = generateServiceWorker(fixtureDir, {
      basePath: '/padify',
      apiBase: 'https://api.example.com',
    });

    expect(source).toContain('const API_BYPASS_PREFIXES = ["/api/"]');
  });
});

describe('the drawing chunk preload hint (R3)', () => {
  it('never precaches the modulepreload-marked drawing chunk', () => {
    // vite.config.ts's preloadDrawingChunk injects the canvas chunk's
    // modulepreload link with data-padify-lazy-preload. A preload hint is
    // not a shell dependency: the chunk keeps its runtime-cached
    // classification, so users who never draw never precache it.
    write(
      'index.html',
      shellHtml() +
        '<link rel="modulepreload" crossorigin href="/assets/canvas-abc123.js" data-padify-lazy-preload>',
    );
    write('assets/main.js', 'console.log("padify main");');
    write('assets/canvas-abc123.js', 'console.log("canvas");');

    const build = generateServiceWorker(fixtureDir);

    expect(build.precacheUrls).toContain('/assets/main.js');
    expect(build.precacheUrls).not.toContain('/assets/canvas-abc123.js');
    expect(build.runtimeCachedFiles).toContain('assets/canvas-abc123.js');
  });

  it('the generated worker answers REFRESH_SHELL by refetching the manifest', () => {
    // The stale-shell escape hatch (issue #172's open glitch): a deploy
    // renames every hashed asset while a running tab still resolves the
    // old names. The page asks the worker to re-fetch the precache
    // network-first before its reload boots the new build.
    write('index.html', shellHtml());
    const { source } = generateServiceWorker(fixtureDir);

    const messageHandler = source.slice(
      source.indexOf("self.addEventListener('message'"),
      source.indexOf("self.addEventListener('activate'"),
    );
    expect(messageHandler).toContain("event.data.type === 'REFRESH_SHELL'");
    expect(messageHandler).toContain("fetch(url, { cache: 'reload' })");
    // The same 200/basic guard the fetch handler enforces — a 404 (the
    // old chunk gone) never lands in the cache.
    expect(messageHandler).toContain("response.status === 200 && response.type === 'basic'");
    expect(messageHandler).toContain("type: 'SHELL_REFRESHED'");
  });
});

describe('the share island offline fallback (COR-9)', () => {
  // The old always-INDEX_FALLBACK answer served an anonymous visitor the
  // signed-in editor's shell — no note, half-booted — when they reopened
  // a share link offline. The share island's own document is precached;
  // the fallback must route share navigations there.
  it('the generated worker carries the share fallback and routes /share/ navigations to it', () => {
    write('index.html', shellHtml());
    write('assets/main.js', 'console.log("padify main");');
    const { source } = generateServiceWorker(fixtureDir);
    expect(source).toContain("const SHARE_FALLBACK = '/share/index.html';");
    expect(source).toContain("const SHARE_PATH_PREFIX = '/share/';");
    // The share branch precedes the app-shell fallback inside the
    // navigation arm of the fetch handler.
    const navBranch = source.slice(source.indexOf('if (isNavigation) {'));
    expect(navBranch.indexOf('SHARE_PATH_PREFIX')).toBeGreaterThan(-1);
    expect(navBranch.indexOf('SHARE_PATH_PREFIX')).toBeLessThan(
      navBranch.indexOf('INDEX_FALLBACK'),
    );
  });

  it('the share island document is precached, so the fallback answer exists offline', () => {
    write('index.html', shellHtml());
    write('assets/main.js', 'console.log("padify main");');
    write('share/index.html', '<html><body>shared note</body></html>');
    const { precacheUrls } = generateServiceWorker(fixtureDir);
    expect(precacheUrls).toContain('/share/index.html');
  });
});
