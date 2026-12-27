/**
 * Mermaid diagrams for markdown notes — the preview hydration pass.
 *
 * Storage/render model: the renderer (render.ts, collectFence) emits a
 * ```mermaid fence as the EXACT code block the fence would have produced —
 * `<div class="md-mermaid"><pre><code class="language-mermaid">…</code></pre>
 * </div>` — and this pass swaps the code for the rendered diagram. The
 * fallback is permanent where this pass never runs: the share viewer
 * (whose generated bundles carry no diagram engine) and the no-JS reading
 * both show the source code, GitHub's own pre-enrichment output.
 *
 * The engines ride dynamic imports — @excalidraw/mermaid-to-excalidraw
 * parses the diagram into an Excalidraw scene, the vendored excalidraw's
 * exportCanvas builds the SVG — so a note without diagrams never loads
 * either (the same lazy-chunk treatment the drawing notes give the
 * vendor). Mermaid's own SVG surface (htmlLabels, click callbacks) is
 * never mounted: the conversion pipeline exposes only excalidraw-shaped
 * elements, and the SVG is built by excalidraw's exporter from those.
 *
 * Caching: diagrams cache by SOURCE TEXT, so the preview's 250ms re-render
 * cadence re-uses the built SVG for unchanged blocks and rebuilds only
 * what the typing changed. A diagram that fails to parse caches its
 * failure and leaves the code fallback standing — the reader sees exactly
 * what they wrote, and a hostile diagram can never wedge the preview.
 *
 * Hydration state lives in a WeakSet keyed on the container NODE, not on
 * a DOM attribute: the invariant walk allows only class/id on divs, and
 * the container carries nothing the walk would have to be told about.
 */

import type { MermaidConfig } from '@excalidraw/mermaid-to-excalidraw';
import { MERMAID_THEME_VARIABLES } from './mermaid-themes.generated';

const MERMAID_CLASS = 'md-mermaid';

/** The containers this session already hydrated (per-node, walk-clean). */
const hydrated = new WeakSet<HTMLElement>();

/** Built diagram SVGs by source text — null caches a failed parse. */
const diagramCache = new Map<string, Promise<string | null>>();

/* ---- The definition's own configuration (`%%{init}%%` directives) ----

   Mermaid definitions carry configuration inline — the GiellaLT reference
   charts are the canonical case:

   %%{init: {"pie": {"textPosition": 0.5}, 'theme':'forest',
             "themeVariables": {"pieOuterStrokeWidth": "5px"}} }%%

   The engine honors the pie section and the series colors under
   themeVariables (probe-verified), but mermaid's NAMED themes are not in
   its vocabulary: `theme: 'forest'` is silently dropped and the chart
   renders in the engine's default palette instead of mermaid's greens —
   the reader loses exactly what the author asked the theme for.

   The fix rides the one channel the engine DOES read — the definition's
   own directives, which deep-merge into the render config (later
   directive wins per key, verified against pele 1.13). The named theme is
   translated to its palette (mermaid-themes.generated.ts) and prepended
   as an `%%{init}%%` directive BEFORE the definition's own — so the
   definition's own themeVariables keys still win, mermaid's
   theme-then-override precedence, byte for byte. The palette only carries
   series colors: background and text colors are not reachable (the engine
   draws text with its own palette on the white figure-plate card).

   The front matter form (`---\nconfig: {theme: forest}\n---`) is left to
   the engine as-is: prepending anything ahead of `---` would break its
   detection, and inserting after it would make the palette directive win
   over the front matter's own themeVariables keys — mermaid's precedence
   is the other way round. A front-matter theme therefore stays unthemed
   (exactly what it was before this pass); its own themeVariables still
   reach the render untouched. */

/** One directive's body: `%%{init: {…}}%%` / `%%{initialize: {…}}%%`. */
const INIT_DIRECTIVE = /%%\{[\s\S]*?\}%%/g;

/**
 * Deep-merges `patch` into `target` and returns target — plain objects
 * merge key-by-key, everything else replaces (the engine's own merge
 * semantics: a section key in a directive replaces the caller's whole
 * section).
 */
function mergeInto(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  for (const [key, value] of Object.entries(patch)) {
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      target[key] !== null &&
      typeof target[key] === 'object' &&
      !Array.isArray(target[key])
    ) {
      mergeInto(target[key] as Record<string, unknown>, value as Record<string, unknown>);
    } else {
      target[key] = value;
    }
  }
  return target;
}

export interface MermaidInit {
  /** The definition's named theme, when it set one (`theme: forest`). */
  theme?: string;
  /** The definition's `themeVariables.fontSize` — the engine reads the
   * caller's config only, so the value is lifted there (render.ts passes
   * it down; the directive copy the engine itself drops). */
  fontSize?: string;
  /** The definition's own themeVariables keys — the injected palette
   * yields to all of them. */
  themeVariableKeys: string[];
}

/**
 * Reads the definition's own `%%{init: …}%%` / `%%{initialize: …}%%`
 * directives — the theme name and the two pieces of config the engine
 * needs carried elsewhere. Malformed bodies are skipped (the engine's own
 * reading: a bad JSON.parse never fails the diagram), single quotes are
 * normalized the way the engine's directive reader does (`'theme':'x'`),
 * and later directives win per key (verified against the engine). Front
 * matter (`---\nconfig: …\n---`) is NOT read here — see the block above.
 */
export function readMermaidInit(source: string): MermaidInit {
  const merged: Record<string, unknown> = {};
  for (const directive of source.match(INIT_DIRECTIVE) ?? []) {
    const body = /^%%\{\s*(?:init|initialize)\s*:\s*([\s\S]*)\s*\}%%$/.exec(directive)?.[1];
    if (body === undefined) {
      continue; // a `%%{wrap}%%` or unknown directive — not config
    }
    try {
      // The engine normalizes single quotes to double quotes before its
      // JSON.parse (mermaid's directive grammar is lenient JSON, not JSON).
      const parsed = JSON.parse(body.replace(/'/g, '"'));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        mergeInto(merged, parsed as Record<string, unknown>);
      }
    } catch {
      // Malformed config rides along as nothing — the diagram still renders.
    }
  }
  const themeVariables =
    merged.themeVariables !== null && typeof merged.themeVariables === 'object'
      ? (merged.themeVariables as Record<string, unknown>)
      : undefined;
  return {
    theme: typeof merged.theme === 'string' ? merged.theme : undefined,
    fontSize: typeof themeVariables?.fontSize === 'string' ? themeVariables.fontSize : undefined,
    themeVariableKeys: themeVariables ? Object.keys(themeVariables) : [],
  };
}

/**
 * The parse input and caller config for one definition: when it names a
 * theme this table carries, its palette rides in as a prepended directive
 * (after any front-matter block — see the block comment above for why not
 * before), yielding to the definition's own themeVariables keys; the
 * definition's fontSize lifts into the caller config, the one channel the
 * engine reads it from. A definition without a named theme passes through
 * byte-identical.
 */
export function mermaidParsePlan(source: string): {
  input: string;
  config?: MermaidConfig;
} {
  const init = readMermaidInit(source);
  const palette = init.theme !== undefined ? MERMAID_THEME_VARIABLES[init.theme] : undefined;
  if (palette === undefined && init.fontSize === undefined) {
    return { input: source };
  }
  let injected = '';
  if (palette !== undefined) {
    const theirs = new Set(init.themeVariableKeys);
    const overrides = Object.fromEntries(
      Object.entries(palette).filter(([key]) => !theirs.has(key)),
    );
    // JSON.stringify — the engine's directive reader parses strict JSON
    // after its quote normalization, and our palette is pure ASCII hex/hsl.
    injected = `%%{init: ${JSON.stringify({ themeVariables: overrides })}}%%\n`;
  }
  // The front-matter block must stay the file's opening bytes (its
  // detection anchors there) — the palette directive slots in after it.
  const frontMatter = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  const at = frontMatter !== null ? frontMatter[0].length : 0;
  const input = `${source.slice(0, at)}${injected}${source.slice(at)}`;
  const config: MermaidConfig | undefined =
    init.fontSize !== undefined ? { themeVariables: { fontSize: init.fontSize } } : undefined;
  return { input, config };
}

/**
 * Builds one diagram's SVG markup. The engines load once per session
 * (the dynamic import's module promise is shared); each parse runs fresh.
 */
function loadDiagramSvg(source: string): Promise<string | null> {
  let cached = diagramCache.get(source);
  if (cached === undefined) {
    cached = buildDiagramSvg(source).catch((err: unknown) => {
      // The failure is real information — a console line keeps it (the
      // author debugging their diagram syntax) without touching the DOM:
      // the code fallback stands, which is the reader-facing answer.
      console.error('[mermaid] diagram build failed; showing the code fallback', err);
      return null;
    });
    diagramCache.set(source, cached);
    capDiagramCache();
  } else {
    // LRU touch: the hit re-seats the entry at the end, so the diagrams
    // actually on screen survive a churn of one-off edits elsewhere.
    diagramCache.delete(source);
    diagramCache.set(source, cached);
  }
  return cached;
}

/**
 * Every other session cache in the app (voice peaks, paused positions,
 * blob URLs) is a bounded LRU; the diagram cache was the one unbounded
 * holdout — a session of editing distinct diagrams leaked their full SVG
 * strings by construction. The cap rides insert-order eviction, and a
 * touched entry moves to the young end before the cap runs.
 */
const DIAGRAM_CACHE_CAP = 24;

function capDiagramCache(): void {
  while (diagramCache.size > DIAGRAM_CACHE_CAP) {
    const oldest = diagramCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    diagramCache.delete(oldest);
  }
}

/** The cap's own test hook — size + whether a given source is still held. */
export function diagramCacheStateForTests(source: string): {
  size: number;
  holds: boolean;
} {
  return { size: diagramCache.size, holds: diagramCache.has(source) };
}

async function buildDiagramSvg(source: string): Promise<string> {
  const [mermaidLib, excalidraw] = await Promise.all([
    import('@excalidraw/mermaid-to-excalidraw'),
    import('@excalidraw/excalidraw'),
  ]);
  // The definition's own config: a named theme becomes a palette directive
  // prepended ahead of the definition's own (theirs still wins), and its
  // fontSize lifts into the caller config (see mermaidParsePlan).
  const { input, config } = mermaidParsePlan(source);
  const { elements, files = {} } = await mermaidLib.parseMermaidToExcalidraw(input, config);
  // `as never` — the vendored entry's own convention (drawing/canvas.ts):
  // the vendor types its params wider than the mermaid lib's skeletons.
  const converted = excalidraw.convertToExcalidrawElements(elements as never, {
    regenerateIds: true,
  }) as never;
  // exportScene is the raw SVG builder — exportCanvas('svg') would be
  // wrong here (it is the SAVE flow: it opens the file picker). The
  // export reads a handful of appState fields directly (the restore pass
  // runs later — export.ts's config builder touches frameRendering/
  // exportScale before it), so the partial carries them all explicitly.
  // No background wash: the white card is the container's own (see
  // 18-markdown.css), and the diagram reads on light and dark previews
  // alike.
  const svg = await excalidraw.exportScene({
    type: 'svg',
    data: {
      elements: converted,
      appState: {
        exportBackground: false,
        viewBackgroundColor: '#ffffff',
        exportEmbedScene: false,
        exportWithDarkMode: false,
        exportScale: 1,
        frameRendering: { enabled: false, outline: false, name: false, clip: false },
      } as never,
      files: files as never,
    },
    config: { embedScene: false },
  });
  if (!svg || svg.nodeName.toLowerCase() !== 'svg') {
    throw new Error('mermaid export was not an SVG document');
  }
  return svg.outerHTML;
}

/**
 * Hydrates every mermaid container inside root that isn't hydrated yet.
 * Cheap on notes without diagrams (one querySelectorAll) and idempotent
 * everywhere else. Resolves when every newly-started hydration settled —
 * a failure leaves that block's code fallback standing, never throws.
 */
export async function renderMermaidIn(root: HTMLElement): Promise<void> {
  const blocks = root.querySelectorAll<HTMLElement>(`.${MERMAID_CLASS}`);
  if (blocks.length === 0) {
    return;
  }
  const jobs: Array<Promise<void>> = [];
  for (const block of blocks) {
    if (hydrated.has(block)) {
      continue;
    }
    hydrated.add(block);
    const source = block.querySelector('code')?.textContent ?? '';
    if (source.trim() === '') {
      continue;
    }
    jobs.push(
      loadDiagramSvg(source)
        .then((svg) => {
          // A re-render replaced the preview's innerHTML while the build
          // ran — the block is detached, its diagram belongs to no one.
          if (!block.isConnected) {
            return;
          }
          if (svg !== null) {
            block.innerHTML = svg;
            return;
          }
          // The cache answers null for a parse that failed (its own catch
          // turned the rejection into a null): the code fallback stays
          // legible, and the block SAYS so — a test asserting a failed
          // parse needs an observable, not a fixed sleep ("hydration's
          // full window" was 3000ms of every run's time and still raced
          // the slowest runner).
          block.dataset.mermaidFailed = '1';
        }),
    );
  }
  await Promise.all(jobs);
}
