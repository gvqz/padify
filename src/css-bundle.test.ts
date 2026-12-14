// @vitest-environment node
// The production CSS bundle is a build artifact, but its ordering and
// rewrite rules are load-bearing: one wrong order flips the cascade, one
// missed link leaves a render-blocking request. These tests drive the
// generator against a fixture dist/ exactly the way the build does.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appStylesheetLinks, bundleStyles } from '../scripts/build-css.mjs';

let distDir: string;

beforeEach(() => {
  distDir = mkdtempSync(join(tmpdir(), 'padify-css-'));
});

afterEach(() => {
  rmSync(distDir, { recursive: true, force: true });
});

function write(rel: string, content: string): void {
  const target = join(distDir, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function link(href: string): string {
  return `<link rel="stylesheet" href="${href}" />`;
}

function page(...hrefs: string[]): string {
  return `<html><head>${hrefs.map(link).join('')}</head><body>padify</body></html>`;
}

describe('appStylesheetLinks', () => {
  it('finds the vercel sheets in document order and ignores other links', () => {
    const html = page('/css/vercel/02-b.css', '/css/vercel/01-a.css');
    expect(appStylesheetLinks(html).map((entry) => entry.href)).toEqual([
      '/css/vercel/02-b.css',
      '/css/vercel/01-a.css',
    ]);
    expect(appStylesheetLinks('<link rel="icon" href="/favicon.ico" />')).toEqual([]);
  });
});

describe('bundleStyles', () => {
  it('writes one minified bundle in document order and rewrites the entry page', async () => {
    write('index.html', page('/css/vercel/02-b.css', '/css/vercel/01-a.css'));
    write('css/vercel/01-a.css', '.a { color: red; }');
    write('css/vercel/02-b.css', '.b { color: blue; }');

    const result = await bundleStyles(distDir);

    expect(result.skipped).toBe(false);
    expect(result.links).toBe(2);
    const html = readFileSync(join(distDir, 'index.html'), 'utf8');
    expect(html.match(/\/css\/app-/g)).toHaveLength(1);
    expect(html).not.toContain('/css/vercel/');
    const bundles = readdirSync(join(distDir, 'css')).filter((file) =>
      /^app-[a-f0-9]+\.css$/.test(file),
    );
    expect(bundles).toHaveLength(1);
    const css = readFileSync(join(distDir, 'css', bundles[0]!), 'utf8');
    expect(css.indexOf('.b{')).toBeLessThan(css.indexOf('.a{'));
    expect(css).toContain('color:red');
    expect(css).toContain('#00f');
    expect(existsSync(join(distDir, 'css/vercel/01-a.css'))).toBe(false);
    expect(existsSync(join(distDir, 'css/vercel'))).toBe(false);
  });

  it('preserves a VITE_BASE_PATH prefix on the new link', async () => {
    write('index.html', page('/padify/css/vercel/01-a.css'));
    write('css/vercel/01-a.css', '.a { color: red; }');

    const result = await bundleStyles(distDir);

    expect(result.href).toMatch(/^\/padify\/css\/app-[a-f0-9]+\.css$/);
    expect(readFileSync(join(distDir, 'index.html'), 'utf8')).toContain(result.href!);
  });

  it('is idempotent: a second pass finds no source links', async () => {
    write('index.html', page('/css/vercel/01-a.css'));
    write('css/vercel/01-a.css', '.a { color: red; }');

    expect((await bundleStyles(distDir)).skipped).toBe(false);
    expect((await bundleStyles(distDir)).skipped).toBe(true);
  });

  it('fails loudly when a linked stylesheet is missing from dist', async () => {
    write('index.html', page('/css/vercel/missing.css'));
    await expect(bundleStyles(distDir)).rejects.toThrow(/missing from dist/);
  });
});
