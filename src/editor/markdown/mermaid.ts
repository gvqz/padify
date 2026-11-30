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

const MERMAID_CLASS = 'md-mermaid';

/** The containers this session already hydrated (per-node, walk-clean). */
const hydrated = new WeakSet<HTMLElement>();

/** Built diagram SVGs by source text — null caches a failed parse. */
const diagramCache = new Map<string, Promise<string | null>>();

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
  }
  return cached;
}

async function buildDiagramSvg(source: string): Promise<string> {
  const [mermaidLib, excalidraw] = await Promise.all([
    import('@excalidraw/mermaid-to-excalidraw'),
    import('@excalidraw/excalidraw'),
  ]);
  const { elements, files = {} } = await mermaidLib.parseMermaidToExcalidraw(source);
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
          if (svg !== null && block.isConnected) {
            block.innerHTML = svg;
          }
        })
        .catch(() => {
          // The code fallback stays (and stays legible) on any failure.
        }),
    );
  }
  await Promise.all(jobs);
}
