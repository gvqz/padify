/**
 * Post-build CSS consolidation — one minified stylesheet for production.
 *
 * The app's 24 stylesheets are authored as separate, ordered files because
 * the cascade order is load-bearing and the dev server should keep each
 * section legible. Production does not need 24 render-blocking requests
 * for a 596 KB payload that is copied verbatim from public/ and never
 * minified.
 *
 * This step runs after `vite build`, in the exact order the entry page
 * links them, then replaces the link block with one hashed bundle. The
 * source files are untouched; only dist/ is rewritten. The shell precache
 * follows the new link automatically (scripts/build-sw.mjs reads the
 * built index.html).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const MARKER = '/css/vercel/';
const LINK_TAG = /<link\b[^>]*\bhref="([^"]+)"[^>]*>/g;

/** The app's ordered stylesheet links, in document order. */
export function appStylesheetLinks(html) {
  const links = [];
  for (const match of html.matchAll(LINK_TAG)) {
    const href = match[1];
    const clean = href.split('?')[0].split('#')[0];
    if (!clean.includes(MARKER) || !clean.endsWith('.css')) continue;
    links.push({ tag: match[0], href });
  }
  return links;
}

/**
 * Concatenates the linked stylesheets in document order, minifies them,
 * writes `dist/css/app-<hash>.css` and rewrites the entry page to use it.
 * Idempotent: a second run finds no source links and reports skipped.
 */
export async function bundleStyles(distDir) {
  const entry = join(distDir, 'index.html');
  if (!existsSync(entry)) {
    throw new Error('[build-css] dist/index.html not found. Run `vite build` first.');
  }
  const html = readFileSync(entry, 'utf8');
  const links = appStylesheetLinks(html);
  if (links.length === 0) {
    return { skipped: true, links: 0, sourceBytes: 0, bundleBytes: 0, href: null };
  }

  const sources = [];
  const files = [];
  for (const link of links) {
    const clean = link.href.split('?')[0].split('#')[0];
    const index = clean.indexOf(MARKER);
    if (index < 0) {
      throw new Error(`[build-css] unexpected stylesheet href: ${link.href}`);
    }
    const rel = clean.slice(index + 1);
    const file = join(distDir, ...rel.split('/'));
    if (!existsSync(file)) {
      throw new Error(`[build-css] ${rel} is linked from index.html but missing from dist.`);
    }
    // A marker per source keeps the minified bundle debuggable without
    // changing the cascade: comments carry no specificity.
    sources.push(`/* ${rel.slice(rel.lastIndexOf('/') + 1)} */\n${readFileSync(file, 'utf8')}`);
    files.push(file);
  }

  const joined = sources.join('\n');
  const { code } = await transform(joined, {
    loader: 'css',
    minify: true,
    legalComments: 'none',
    target: 'esnext',
  });
  const hash = createHash('sha256').update(code).digest('hex').slice(0, 10);
  const bundleName = `app-${hash}.css`;
  const bundlePath = join(distDir, 'css', bundleName);
  writeFileSync(bundlePath, code);

  const prefix = links[0].href.slice(0, links[0].href.indexOf(MARKER));
  const href = `${prefix}/css/${bundleName}`;
  const tag = `<link rel="stylesheet" href="${href}" />`;
  let next = html;
  let replaced = false;
  for (const link of links) {
    if (!replaced) {
      next = next.replace(link.tag, tag);
      replaced = true;
    } else {
      next = next.replace(link.tag, '');
    }
  }
  writeFileSync(entry, next);

  // The originals are not referenced anymore. Leaving them in dist would
  // put 596 KB of dead CSS into the service worker's precache walk.
  for (const file of files) {
    try {
      unlinkSync(file);
    } catch {
      // A missing file is already the desired end state.
    }
  }
  try {
    rmdirSync(join(distDir, 'css', 'vercel'));
  } catch {
    // Other assets may still live there; never delete a non-empty dir.
  }

  return {
    skipped: false,
    links: links.length,
    sourceBytes: Buffer.byteLength(joined),
    bundleBytes: Buffer.byteLength(code),
    href,
  };
}

// CLI entry point — skip when the module is imported (e.g. by vitest).
if (process.argv[1] && process.argv[1].endsWith('build-css.mjs')) {
  const distDir = fileURLToPath(new URL('../dist', import.meta.url));
  try {
    const result = await bundleStyles(distDir);
    if (result.skipped) {
      console.log('[build-css] no source stylesheet links found — already bundled.');
    } else {
      console.log(
        `[build-css] bundled ${result.links} stylesheets: ${result.sourceBytes} -> ${result.bundleBytes} bytes (${result.href})`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
