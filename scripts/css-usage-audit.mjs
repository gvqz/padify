#!/usr/bin/env node
/**
 * css-usage-audit.mjs — which stylesheet files have selectors the app never uses.
 *
 * Sibling of the retired dead-css-audit (override analysis): a legacy
 * sheet can be fully "alive" by override rules yet dead by USAGE if the
 * markup only ever matched its vercel twin's class names. This script
 * answers the usage question: for every class selector in every sheet
 * loaded by index.html, does that class string appear anywhere the app
 * could emit it?
 *
 * Corpus: index.html, every .ts/.tsx/.html under src AND vendor (the
 * vendored Excalidraw tree emits classes the app then styles in
 * 16-editor-shell.css), and the share island's sources (public/share) —
 * every place a class name can be written (static markup, TS template
 * strings, classList.add/toggle arguments, mounted modal HTML, vendor
 * TSX className props).
 *
 * Selectors are extracted with a depth-aware scanner, so classes inside
 * @media blocks count (the first version's chunk splitter silently missed
 * them — .statistics-grid was reported "used" only because it was never
 * reported at all).
 *
 * Known limitations (why this is an audit, not a pruner):
 *
 * - Dynamically built names ('seg-' + type, 'padify-fmt-' + id,
 *   'tk-c-' + color) can't be resolved to their value sets. A class whose
 *   name starts with a template-literal prefix the corpus actually
 *   contains (`seg-${`…) is reported as `name*` in a separate
 *   "dynamic-built" list — a lead, never a confident dead verdict; the
 *   value set must be enumerated by hand before deleting.
 * - Runtime-only vocabularies the corpus cannot contain (KaTeX emits
 *   `katex-*` classes from its own package code) are listed in
 *   RUNTIME_EMITTERS and count as used.
 * - Every dead verdict is a lead to verify by grep, not a deletion order.
 *   Exit code is always 0.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'node_modules' || name === 'dist' || name === '.git') continue;
      walk(full, out);
    } else if (/\.(tsx|ts|html|js)$/.test(name) && !/\.test\./.test(name)) {
      out.push(full);
    }
  }
  return out;
}

// The corpus: everything that can emit markup — app sources, the share
// island, and the vendored Excalidraw tree (its TSX className props are
// the emitters of every layer-ui__/ExcTextField-class rule the app's
// editor shell styles).
const corpusFiles = [
  join(repo, 'index.html'),
  ...walk(join(repo, 'src')),
  ...walk(join(repo, 'public', 'share')),
  ...walk(join(repo, 'vendor')),
];
const corpus = corpusFiles.map((f) => readFileSync(f, 'utf-8')).join('\n');

// Class vocabularies emitted at runtime by packages the corpus can never
// contain. KaTeX renders its own `katex-*` DOM; the app styles a few of
// those classes in 18-markdown.css, so they must read as used.
const RUNTIME_EMITTERS = [/^katex-/];

// Every template-literal class prefix the corpus actually builds names
// with (`seg-${type}` → 'seg-', `padify-fmt-${def.id}` → 'padify-fmt-').
// A selector starting with one of these can be alive with any suffix the
// value set produces, so it is reported as a lead, not dead.
const dynamicPrefixes = new Set();
for (const m of corpus.matchAll(/([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*-)\$\{/g)) {
  dynamicPrefixes.add(m[1]);
}

/** A selector name the corpus builds at runtime with a template literal. */
function isDynamicallyBuilt(name) {
  for (const prefix of dynamicPrefixes) {
    if (name.startsWith(prefix)) return true;
  }
  return false;
}

// The sheets index.html loads.
const indexHtml = readFileSync(join(repo, 'index.html'), 'utf-8');
const links = [...indexHtml.matchAll(/href="(\/css\/[^"]+\.css)"/g)].map((m) => m[1]);

/** Class tokens from every selector position, @media nesting included. */
function sheetClasses(css) {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const classes = new Set();
  let selectorStart = 0;
  let depth = 0;
  for (let i = 0; i <= noComments.length; i++) {
    const ch = noComments[i];
    if (ch === '{' || ch === '}' || i === noComments.length) {
      if (ch === '{') {
        // The text before this brace is a selector — unless it is an
        // at-rule prelude (@media, @keyframes, @supports...).
        const selector = noComments.slice(selectorStart, i).trim();
        if (selector && !selector.startsWith('@')) {
          for (const m of selector.matchAll(/\.(-?[A-Za-z_][\w-]*)/g)) {
            classes.add(m[1]);
          }
        }
        depth++;
      } else if (ch === '}') {
        depth = Math.max(0, depth - 1);
      }
      // After a closing brace (or a rule body), the next selector starts.
      if (ch === '}' || depth === 0) {
        selectorStart = i + 1;
      }
    }
  }
  return [...classes].sort();
}

const report = [];
for (const link of links) {
  const path = join(repo, 'public', link.replace('/css/', 'css/'));
  const css = readFileSync(path, 'utf-8');
  const classes = sheetClasses(css);
  const notEmitted = classes.filter(
    (name) => !corpus.includes(name) && !RUNTIME_EMITTERS.some((re) => re.test(name)),
  );
  // Split the leads: a name the corpus builds with a template literal
  // could be alive with any value the code produces — it is a lead with a
  // hand-verification step, never a confident dead verdict.
  const dynamic = notEmitted.filter((name) => isDynamicallyBuilt(name));
  const unused = notEmitted.filter((name) => !isDynamicallyBuilt(name));
  report.push({ link, total: classes.length, unused, dynamic });
}

report.sort(
  (a, b) => a.unused.length / Math.max(1, a.total) - b.unused.length / Math.max(1, b.total),
);
for (const r of report) {
  const pct = r.total ? Math.round((100 * r.unused.length) / r.total) : 0;
  const flag =
    r.unused.length === 0 && r.dynamic.length === 0
      ? 'ALL USED'
      : r.unused.length === 0 && r.dynamic.length > 0
        ? 'dynamic?'
        : pct >= 90
          ? 'DEAD-ish'
          : pct >= 60
            ? 'mostly??'
            : '';
  console.log(
    `${flag.padEnd(9)} ${String(pct).padStart(3)}% unused  ${r.unused.length}/${r.total}  ${r.link}`,
  );
  if (r.unused.length > 0) {
    console.log(`          unused: ${r.unused.join(' ')}`);
  }
  if (r.dynamic.length > 0) {
    console.log(
      `          dynamic-built (verify the value set by hand): ${r.dynamic.map((n) => `${n}*`).join(' ')}`,
    );
  }
}
