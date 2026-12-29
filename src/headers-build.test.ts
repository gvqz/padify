import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateHeadersFile, injectCspMeta, normalizeApiBase } from '../scripts/build-headers.mjs';

// The header generator is build infrastructure that has to keep working
// across the upcoming rewrites — these tests pin its security contracts:
// every inline script is hash-pinned (so script-src never needs
// 'unsafe-inline') and the _headers file carries the baseline rules.

let fixtureDir: string;

beforeEach(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'padify-headers-'));
});

afterEach(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function writeEntry(html: string): void {
  writeFileSync(join(fixtureDir, 'index.html'), html);
}

describe('inline script pinning', () => {
  it('hashes every inline script and pins it in script-src', () => {
    const first = "document.body.classList.add('dark');";
    const second = 'window.__boot = 1;';
    writeEntry(
      `<html><body><script>${first}</script>` +
        `<script type="module" src="/assets/main.js"></script>` +
        `<script>${second}</script></body></html>`,
    );

    const build = generateHeadersFile(fixtureDir);

    const expectedFirst = `'sha256-${createHash('sha256').update(first, 'utf8').digest('base64')}'`;
    const expectedSecond = `'sha256-${createHash('sha256').update(second, 'utf8').digest('base64')}'`;
    expect(build.scriptHashes).toEqual([expectedFirst, expectedSecond]);
    expect(build.csp).toContain(`script-src 'self' ${expectedFirst} ${expectedSecond}`);
  });

  it('normalizes CRLF before hashing — the browser normalizes line endings', () => {
    // The Windows checkout made build-headers pin a CRLF hash while the
    // browser hashed the LF-normalized script, so the strict CSP blocked
    // the app's own pre-paint theme script.
    const script = 'var stored = 1;\nvar dark = true;';
    writeEntry(`<html><body><script>${script.replace(/\n/g, '\r\n')}</script></body></html>`);

    const build = generateHeadersFile(fixtureDir);

    const expected = `'sha256-${createHash('sha256').update(script, 'utf8').digest('base64')}'`;
    expect(build.scriptHashes).toEqual([expected]);
  });
  it('never falls back to unsafe-inline, with or without inline scripts', () => {
    writeEntry('<html><body><script type="module" src="/assets/main.js"></script></body></html>');

    const build = generateHeadersFile(fixtureDir);

    expect(build.scriptHashes).toEqual([]);
    expect(build.csp).toContain("script-src 'self'");
    // script-src must stay free of inline execution — that is the point.
    const scriptSrc = build.csp.match(/script-src [^;]*/)![0];
    expect(scriptSrc).not.toContain('unsafe-inline');
    // …while inline styles stay allowed (features style the DOM directly).
    expect(build.csp).toContain("style-src 'self' 'unsafe-inline'");
  });

  it('pins the transcription worker with its own wasm-admitting policy', () => {
    writeEntry('<html><body><script type="module" src="/assets/main.js"></script></body></html>');
    // The worker chunk is found by CONTENT — the marker it ships.
    mkdirSync(join(fixtureDir, 'assets'), { recursive: true });
    writeFileSync(
      join(fixtureDir, 'assets', 'padify-transcribe-worker-DQnxw4.js'),
      'const marker="padify-transcribe-worker:v1";console.log(marker);',
    );

    const build = generateHeadersFile(fixtureDir);

    expect(build.workerFile).toBe('assets/padify-transcribe-worker-DQnxw4.js');
    expect(build.workerCsp).toContain("'wasm-unsafe-eval'");
    expect(build.workerCsp).toContain("connect-src 'self'");
    // The model host rides the worker's connect-src — named EXACTLY (the
    // 2026-12-03 tier upgrade replaced the blanket https: with the Hub and
    // its CDN subdomains; the worker cannot phone any other host).
    expect(build.workerCsp).toContain('https://huggingface.co');
    expect(build.workerCsp).toContain('https://*.huggingface.co');
    expect(build.workerCsp).toContain('https://*.hf.co');
    const workerConnect = build.workerCsp!.match(/connect-src [^;]*/)![0];
    expect(workerConnect).not.toMatch(/https:(\s|$)/); // no blanket https:
    // Both deploy dialects carry the rule, scoped to the one file.
    expect(build.headersFile).toContain('/assets/padify-transcribe-worker-DQnxw4.js');
    expect(build.headersFile).toContain('Content-Security-Policy: ' + build.workerCsp);
    expect(build.htaccessFile).toContain('padify-transcribe-worker-DQnxw4\\.js$');
    expect(build.htaccessFile).toContain('Content-Security-Policy "' + build.workerCsp + '"');
    // …and the page's own policy stays wasm-free: no unsafe-eval of any
    // kind leaks into the document or the share viewer's policy.
    expect(build.csp).not.toContain('wasm-unsafe-eval');
    expect(build.csp).not.toContain('unsafe-eval');
    expect(build.shareCsp).not.toContain('wasm-unsafe-eval');
  });

  it('emits no worker rule when the transcription chunk is absent', () => {
    writeEntry('<html><body><script type="module" src="/assets/main.js"></script></body></html>');

    const build = generateHeadersFile(fixtureDir);

    expect(build.workerFile).toBeNull();
    expect(build.workerCsp).toBeNull();
    expect(build.headersFile).not.toContain('wasm-unsafe-eval');
    expect(build.htaccessFile).not.toContain('wasm-unsafe-eval');
  });

  it('refuses to run against a missing build', () => {
    expect(() => generateHeadersFile(fixtureDir)).toThrow(/vite build/i);
  });
});

describe('the headers file', () => {
  it('carries the baseline rules for every path and the sw.js exception', () => {
    writeEntry('<html><body><script>0;</script></body></html>');

    const { headersFile, htaccessFile } = generateHeadersFile(fixtureDir);

    expect(headersFile).toContain('/*\n  X-Content-Type-Options: nosniff');
    expect(headersFile).toContain('Referrer-Policy: strict-origin-when-cross-origin');
    expect(headersFile).toContain('Strict-Transport-Security: max-age=63072000; includeSubDomains');
    expect(headersFile).toContain('Cross-Origin-Opener-Policy: same-origin');
    expect(headersFile).toContain(
      'Permissions-Policy: geolocation=(), payment=(), usb=(), microphone=(self), camera=(), display-capture=()',
    );
    expect(headersFile).toContain('X-Frame-Options: DENY');
    expect(headersFile).toContain('Content-Security-Policy: ');
    expect(headersFile).toContain('/sw.js\n  Cache-Control: public, max-age=0, must-revalidate');
    // The entry documents revalidate too: a heuristically cached index.html
    // pointed at asset names the next deploy had just pruned.
    for (const path of ['/', '/index.html', '/share/index.html']) {
      expect(headersFile).toContain(`${path}\n  Cache-Control: public, max-age=0, must-revalidate`);
    }
    expect(htaccessFile).toContain('<FilesMatch "index\\.html$">');
  });

  it('serves the content-hashed trees immutable — and only those', () => {
    writeEntry('<html><body><script>0;</script></body></html>');

    const { headersFile, immutableHtaccess } = generateHeadersFile(fixtureDir);

    // Vite fingerprints assets/* and build-css.mjs content-hashes the
    // bundle — a year of immutable cache can never serve a stale byte.
    expect(headersFile).toContain(
      '/assets/*\n  Cache-Control: public, max-age=31536000, immutable',
    );
    expect(headersFile).toContain(
      '/css/app-*.css\n  Cache-Control: public, max-age=31536000, immutable',
    );
    // The sw.js exception stays revalidated, and nothing else got
    // immutable (the vendor trees are NOT content-hashed — their day
    // comes with the cache-busting audit).
    expect(headersFile.match(/immutable/g)?.length).toBe(2);
    // The one fixed-name file in the hashed tree — the font-subset worker,
    // found by sibling-name math so it cannot carry a hash — revalidates
    // (Netlify applies the most specific matching path; the Apache twin
    // runs the inner set after the outer one).
    expect(headersFile).toContain(
      '/assets/padify-subset-worker.js\n  Cache-Control: public, max-age=0, must-revalidate',
    );
    // The Apache twin: per-directory .htaccess files for the hashed trees.
    expect(immutableHtaccess).toContain(
      'Header always set Cache-Control "public, max-age=31536000, immutable"',
    );
    expect(immutableHtaccess).toContain(
      '<FilesMatch "padify-subset-worker\\.js$">\n    Header always set Cache-Control "public, max-age=0, must-revalidate"',
    );
  });
});

describe('API origin (VITE_API_BASE)', () => {
  it('defaults to same-origin: no proxy redirect, empty share apiBase, no extra connect-src origin', () => {
    writeEntry('<html><body><script>0;</script></body></html>');

    const build = generateHeadersFile(fixtureDir);

    expect(build.apiBase).toBe('');
    // No _redirects file without an API origin to proxy to.
    expect(build.redirectsFile).toBeNull();
    // The share viewer template stays at the same-origin default.
    expect(build.shareConfigFile).toContain("apiBase: ''");
    expect(build.shareConfigFile).toContain('GENERATED by scripts/build-headers.mjs');
    // connect-src admits only self.
    expect(build.csp).toContain("connect-src 'self'");
  });

  it('bakes ONE origin into the CSP, the share config and the proxy redirect', () => {
    writeEntry('<html><body><script>0;</script></body></html>');

    const build = generateHeadersFile(fixtureDir, { apiBase: 'https://api.example.com' });

    expect(build.apiBase).toBe('https://api.example.com');
    expect(build.csp).toContain("connect-src 'self' https://api.example.com");
    expect(build.shareConfigFile).toContain("apiBase: 'https://api.example.com'");
    expect(build.redirectsFile).toContain('/api/*  https://api.example.com/api/:splat  200!');
  });

  it('normalizes a trailing slash away so fetch base and redirect target agree', () => {
    writeEntry('<html><body><script>0;</script></body></html>');

    const build = generateHeadersFile(fixtureDir, { apiBase: 'https://api.example.com/' });

    expect(build.apiBase).toBe('https://api.example.com');
    expect(build.redirectsFile).toContain('/api/*  https://api.example.com/api/:splat  200!');
  });

  it('bakes a path-bearing base into the share config, the proxy redirect and a CSP directory entry', () => {
    // Shared-domain hosts (alwaysdata & co.) can only hand out subpaths:
    // the API lives at https://host/padifyapi while the front proxy maps it
    // onto the domain. The CSP entry gains a trailing slash so path matching
    // admits every endpoint under the mount point, never just the prefix
    // string itself.
    writeEntry('<html><body><script>0;</script></body></html>');

    const build = generateHeadersFile(fixtureDir, {
      apiBase: 'https://functionhost.example.com/padifyapi/',
    });

    expect(build.apiBase).toBe('https://functionhost.example.com/padifyapi');
    expect(build.csp).toContain("connect-src 'self' https://functionhost.example.com/padifyapi/");
    expect(build.shareConfigFile).toContain(
      "apiBase: 'https://functionhost.example.com/padifyapi'",
    );
    expect(build.redirectsFile).toContain(
      '/api/*  https://functionhost.example.com/padifyapi/api/:splat  200!',
    );
  });

  it('fails the build on a malformed value instead of shipping parts that disagree', () => {
    writeEntry('<html><body><script>0;</script></body></html>');

    const malformed = [
      'api.example.com', // relative
      'https://api.example.com/v1?x=1', // query
      'https://api.example.com/#frag', // fragment
      'ftp://api.example.com', // not http(s)
      'https://', // no host
      'https://api.example.com//v1', // empty path segment
    ];
    for (const value of malformed) {
      expect(() => generateHeadersFile(fixtureDir, { apiBase: value })).toThrow(/VITE_API_BASE/);
    }
  });
});

describe('the Apache .htaccess twin', () => {
  it('carries the same baseline rules and the pinned CSP in Apache dialect', () => {
    const script = "document.body.classList.add('dark');";
    writeEntry(
      `<html><head><meta charset="utf-8"></head><body><script>${script}</script></body></html>`,
    );

    const { htaccessFile, csp } = generateHeadersFile(fixtureDir);

    expect(htaccessFile).toContain('Header always set X-Content-Type-Options "nosniff"');
    expect(htaccessFile).toContain(
      'Header always set Referrer-Policy "strict-origin-when-cross-origin"',
    );
    expect(htaccessFile).toContain(
      'Header always set Strict-Transport-Security "max-age=63072000; includeSubDomains"',
    );
    expect(htaccessFile).toContain('Header always set X-Frame-Options "DENY"');
    expect(htaccessFile).toContain('Header always set Cross-Origin-Opener-Policy "same-origin"');
    expect(htaccessFile).toContain(
      'Header always set Permissions-Policy "geolocation=(), payment=(), usb=(), microphone=(self), camera=(), display-capture=()"',
    );
    expect(htaccessFile).toContain(`Header always set Content-Security-Policy "${csp}"`);
    // IfModule guards: a host without mod_headers must degrade to
    // header-less, never 500 the whole tree.
    expect(htaccessFile).toContain('<IfModule mod_headers.c>');
    expect(htaccessFile).toContain('</IfModule>');
    // sw.js revalidation survives the translation too.
    expect(htaccessFile).toContain('<FilesMatch "sw\\.js$">');
  });
});

describe('the CSP meta injection', () => {
  it('injects the meta right after charset, before any script or link', () => {
    writeEntry(
      '<html><head><meta charset="utf-8"><script>theme();</script></head><body></body></html>',
    );

    const { metaCsp } = generateHeadersFile(fixtureDir);
    const stamped = injectCspMeta(readFileSync(join(fixtureDir, 'index.html'), 'utf8'), metaCsp);

    const metaEnd = stamped.indexOf('http-equiv="Content-Security-Policy"');
    const scriptPos = stamped.indexOf('<script>theme();</script>');
    expect(metaEnd).toBeGreaterThan(-1);
    expect(scriptPos).toBeGreaterThan(metaEnd);
    expect(stamped).toContain(`content="${metaCsp}"`);
  });

  it('keeps frame-ancestors out of the meta policy (spec ignores it there)', () => {
    writeEntry('<html><head><meta charset="utf-8"></head><body></body></html>');

    const { csp, metaCsp } = generateHeadersFile(fixtureDir);

    expect(csp).toContain("frame-ancestors 'none'");
    expect(metaCsp).not.toContain('frame-ancestors');
    // …and stays otherwise identical so header and meta intersect to one policy.
    expect(metaCsp).toBe(csp.replace(/; frame-ancestors 'none'/, ''));
  });

  it('is idempotent: re-stamping replaces the tag instead of stacking duplicates', () => {
    writeEntry('<html><head><meta charset="utf-8"></head><body></body></html>');

    const { metaCsp } = generateHeadersFile(fixtureDir);
    const html = readFileSync(join(fixtureDir, 'index.html'), 'utf8');
    const once = injectCspMeta(html, metaCsp);
    const twice = injectCspMeta(once, metaCsp);

    expect(twice).toBe(once);
    expect((once.match(/Content-Security-Policy/g) ?? []).length).toBe(1);
  });
});

describe('normalizeApiBase — the string-context charset (SEC-10)', () => {
  // The generated dist/share/config.js interpolates the value into a
  // single-quoted JS string on the ANONYMOUS page, so a quote or
  // backslash in the env var must fail the build, not break out.
  it('admits the documented shapes', () => {
    expect(normalizeApiBase('')).toBe('');
    expect(normalizeApiBase('https://api.example.com')).toBe('https://api.example.com');
    expect(normalizeApiBase('https://api.example.com/')).toBe('https://api.example.com');
    expect(normalizeApiBase('https://api.example.com/padifyapi')).toBe(
      'https://api.example.com/padifyapi',
    );
    expect(normalizeApiBase('https://192.168.1.4:8080/api')).toBe('https://192.168.1.4:8080/api');
    expect(normalizeApiBase('https://[::1]:8443')).toBe('https://[::1]:8443');
  });

  it('refuses the string-context breakers and the junk the broad classes admitted', () => {
    for (const hostile of [
      "https://api.example.com'",
      'https://api.example.com"',
      'https://api.example.com\\',
      'https://api.example.com` + alert(1) + `',
      'https://api.example.com/na me',
      'https://api.example.com?a=1',
      'https://api.example.com#f',
      'http://api.example.com',
      'ftp://x',
      'api.example.com',
    ]) {
      expect(() => normalizeApiBase(hostile), hostile).toThrow();
    }
  });
});
