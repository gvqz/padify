/**
 * The lazy seam over the owned markdown renderer — render.ts and its
 * generated tables (entities, emoji — ~3k lines of vocabulary) ride
 * their OWN chunk instead of the boot bundle.
 *
 * WHY: the Markdown surface registers at import time (app.ts's
 * `import './editor/markdown/surface'`), and the surface's preview
 * pane, the word pill's visible-text projection, note conversion,
 * HTML export and the snapshot faces all need the RENDERER — a
 * static import from any of them puts the whole 3.7k-line engine on
 * the boot path for every visitor, including the ones whose notes
 * never contain markdown.
 *
 * THE CONTRACT: every caller that CAN degrade, degrades (the surface
 * shows the source, the pill counts it, a snapshot face reads as
 * text) and upgrades when the chunk lands; every caller that CANNOT
 * (conversion, export — their output is the product) awaits
 * ensureMarkdownRenderer() first. Notes without markdown never load
 * the chunk at all — the surface's display path is the warm trigger.
 *
 * THE DISCIPLINE: no module may import render.ts statically. One
 * static import puts the engine back on the boot path.
 */

/** The renderer module (markdown/render.ts) — never imported statically. */
export type MarkdownRenderModule = typeof import('./render');

let renderer: MarkdownRenderModule | null = null;
let rendererLoad: Promise<MarkdownRenderModule> | null = null;

/**
 * Loads the renderer exactly once; concurrent callers await the same
 * promise, and the idle warm below shares it.
 */
export function ensureMarkdownRenderer(): Promise<MarkdownRenderModule> {
  rendererLoad ??= import('./render').then((module) => {
    renderer = module;
    return module;
  });
  return rendererLoad;
}

/** The renderer when it is already in memory, null while it loads. */
export function markdownRendererIfLoaded(): MarkdownRenderModule | null {
  return renderer;
}

/**
 * renderMarkdownToHtml when the engine is loaded, null while it is
 * still loading — the degrade-capable call sites' one-liner. The opts
 * pass through untouched: `sourceLines` stamps top-level blocks with
 * data-sl (the split view's scroll anchors); every caller that does not
 * ask gets the byte-identical anchorless output.
 */
export function renderMarkdownToHtmlIfLoaded(
  source: string,
  opts?: { sourceLines?: boolean },
): string | null {
  return renderer ? renderer.renderMarkdownToHtml(source, opts) : null;
}

/**
 * Warms the renderer on idle — the drawing island's contract (the
 * predicate decides whether THIS device should load it; the load never
 * blocks; a failure leaves the degrade paths standing).
 */
export function warmMarkdownRenderer(shouldWarm: () => boolean = () => true): void {
  const warm = (): void => {
    if (!shouldWarm()) {
      return;
    }
    void ensureMarkdownRenderer().catch(() => {
      /* offline or a corrupted chunk — the degrade paths own the honesty */
    });
  };
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(() => warm(), { timeout: 4_000 });
  } else {
    window.setTimeout(warm, 2_500);
  }
}
