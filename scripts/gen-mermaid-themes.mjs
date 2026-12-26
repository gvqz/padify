/**
 * Generates src/editor/markdown/mermaid-themes.generated.ts — mermaid's
 * named-theme palettes (default / forest / dark / neutral) under the
 * themeVariables names the diagram engine's series reader consumes
 * (pie1..pie8, git0..git7, cScale0..cScale8).
 *
 * SOURCE OF TRUTH: mermaid's own theme code — packages/mermaid/src/themes/
 * theme-*.js at a PINNED commit of mermaid's develop branch (the branch the
 * npm releases build from). The themes compute their colors at runtime
 * (khroma adjust/darken/lighten), so the script RUNS each theme's exported
 * getThemeVariables({}) and reads the values verbatim — nothing hand-copied,
 * nothing rounded.
 *
 * The pin (S5): a moving branch is a silent-reproducibility hazard — a
 * regeneration months later could pick up an upstream refactor, an
 * upstream-derived khroma spec, or a moved file, and the diff would look
 * like padify's own change. The commit SHA freezes the snapshot; bumping
 * it is a deliberate act — find the desired commit, replace the SHA, run,
 * review the generated diff like any dependency bump.
 *
 * The generated file is checked in — CI never touches the network. Re-run
 * this script only when mermaid's themes themselves change:
 *
 *   node scripts/gen-mermaid-themes.mjs
 */
import { execSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format, resolveConfig } from 'prettier';

const THEME_DIR = 'packages/mermaid/src/themes';
const THEMES = ['default', 'forest', 'dark', 'neutral'];
// The series names the engine reads (pele's per-type prefix table: pie
// first:1, gitGraph first:0, cScale first:0 — and mindmap reads cScale1..8,
// so cScale goes to 8). Extra mermaid keys (pie9..12, cScale9..11) are
// never read and are left out.
const KEYS = [
  ...Array.from({ length: 8 }, (_, i) => `pie${i + 1}`),
  ...Array.from({ length: 8 }, (_, i) => `git${i}`),
  ...Array.from({ length: 9 }, (_, i) => `cScale${i}`),
];
// PINNED (S5): was the moving `develop` ref. fa796a94 is the last develop
// commit carrying the v12 theme sources this script reads — v13's
// restructuring (0157ef73, 2026-11-02) removed them, so a later pin needs
// the script re-pointed at v13's new layout first. Bump deliberately:
// find the commit, replace the SHA, run, review the generated diff.
const MERMAID_COMMIT = 'fa796a94360a9dea863fd49e4c64e155d4aa99f5';
const BASE = `https://raw.githubusercontent.com/mermaid-js/mermaid/${MERMAID_COMMIT}/`;
const OUT = new URL('../src/editor/markdown/mermaid-themes.generated.ts', import.meta.url);

const fetchText = (path) => {
  // One retry — a bare 404 from a moved file must fail the run, a flaky
  // connection must not.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = fetchSync(path);
    if (res !== null) {
      return res;
    }
  }
  throw new Error(`fetch failed twice: ${path}`);
};

function fetchSync(path) {
  try {
    const res = execSync(`curl -sSL --max-time 30 "${BASE}${path}"`, {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.startsWith('404: Not Found')) {
      return null;
    }
    return res;
  } catch (err) {
    void err;
    return null;
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'mermaid-themes-'));
// khroma installs FIRST: npm prunes everything it does not own from the
// node_modules it writes, so the theme sources must land after it.
const pkg = JSON.parse(fetchText('packages/mermaid/package.json'));
const khromaSpec = pkg.dependencies.khroma ?? '^2.0.0';
execSync(`npm i khroma@${khromaSpec} --prefix ${scratch} --no-audit --no-fund --loglevel=error`, {
  stdio: 'ignore',
});

// The theme sources sit under the scratch node_modules so both relative
// imports and the bare 'khroma' specifier resolve from where they run.
const srcDir = join(scratch, 'node_modules', 'mermaid-theme-src');
mkdirSync(srcDir, { recursive: true });
// A bare-specifier import needs a package boundary: without this the
// resolver walks past the directory.
writeFileSync(
  join(srcDir, 'package.json'),
  JSON.stringify({ name: 'mermaid-theme-src', type: 'module' }),
);

const files = [
  'theme-helpers.js',
  'erDiagram-oldHardcodedValues.ts',
  ...THEMES.map((name) => `theme-${name}.js`),
];
for (const file of files) {
  const body = fetchText(`${THEME_DIR}/${file}`);
  if (body === null) {
    throw new Error(`theme source missing on develop: ${THEME_DIR}/${file}`);
  }
  // The er-values file is plain JavaScript carrying a .ts extension
  // upstream — the rename keeps it importable.
  writeFileSync(join(srcDir, file.replace(/\.ts$/, '.js')), body);
}

const runner = `
import { getThemeVariables as d } from 'mermaid-theme-src/theme-default.js';
import { getThemeVariables as f } from 'mermaid-theme-src/theme-forest.js';
import { getThemeVariables as k } from 'mermaid-theme-src/theme-dark.js';
import { getThemeVariables as n } from 'mermaid-theme-src/theme-neutral.js';
const get = { default: d, forest: f, dark: k, neutral: n };
const out = {};
for (const [name, fn] of Object.entries(get)) {
  const vars = fn({});
  const picked = {};
  for (const key of ${JSON.stringify(KEYS)}) {
    if (typeof vars[key] !== 'string') throw new Error(name + ': missing ' + key);
    picked[key] = vars[key];
  }
  out[name] = picked;
}
console.log(JSON.stringify(out));
`;
writeFileSync(join(scratch, 'run.mjs'), runner);
const palettes = JSON.parse(execSync(`node ${join(scratch, 'run.mjs')}`, { encoding: 'utf8' }));
rmSync(scratch, { recursive: true, force: true });

const themeEntry = (name) => {
  const vars = palettes[name];
  const lines = KEYS.map((key) => `    '${key}': '${vars[key]}',`);
  return [`  '${name}': Object.freeze({`, ...lines, '  }),'].join('\n');
};

const header = `/**
 * Mermaid's named-theme palettes — the exact series colors mermaid's own
 * themes compute (theme-default/forest/dark/neutral.js, run through their
 * getThemeVariables on ${new Date().toISOString().slice(0, 10)}). GENERATED
 * by scripts/gen-mermaid-themes.mjs from mermaid's theme sources. DO NOT
 * EDIT.
 *
 * The diagram engine's series reader consumes these names: pie1..pie8 (pie
 * charts), git0..git7 (git graphs), cScale0..cScale8 (timeline, radar,
 * treemap, mindmap). A definition's \`%%{init: {"theme": "forest"}}%%\`
 * maps to the named palette injected ahead of the definition's own
 * directives (mermaid.ts) — the definition's own themeVariables keys still
 * win, mermaid's theme-then-override precedence. Mermaid's background and
 * text colors are not part of this table: the engine draws text with its
 * own palette on the preview's white card (the figure-plate presentation),
 * and only the series colors are reachable.
 */
export const MERMAID_THEME_VARIABLES: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = Object.freeze({
${THEMES.map(themeEntry).join('\n')}
});
`;

// Emitted through the repo's own prettier config (v3's format() does not
// read .prettierrc on its own — resolve it explicitly): the checked-in file
// is the formatted form, so re-running the generator is byte-stable.
const prettierOptions = {
  ...(await resolveConfig(OUT.pathname)),
  filepath: OUT.pathname,
};
writeFileSync(OUT, await format(header, prettierOptions));
console.log(`wrote ${OUT.pathname} (${THEMES.length} themes, ${KEYS.length} keys each)`);
