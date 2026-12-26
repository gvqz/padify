/**
 * Math equations for rich text notes — the katex-free half of the KaTeX
 * integration, plus the lazy seam that hands callers the renderer.
 *
 * Storage model: a note stores an EMPTY shell —
 *   `<span class="padify-math" data-latex="…"></span>`
 * — and the rendered KaTeX markup lives only in the editing DOM:
 *   - `renderMathIn` fills every shell that has no rendered content yet;
 *   - `getHtml` empties the shells again before sanitize/storage, so notes
 *     stay small and the sanitizer never sees KaTeX's hundreds of spans.
 *
 * The shell is `contenteditable="false"` — Chrome's undo stack skips DOM
 * mutations inside non-editable children (probed live: one Ctrl+Z removes
 * the whole equation, exactly like Docs), which is what makes the
 * insert-then-render sequence behave as a single undoable step.
 *
 * THE CHUNK SPLIT: KaTeX (and its stylesheet) ride math-render.ts, a
 * lazy chunk reached only through ensureMathRenderer() below. This
 * module keeps the pure shell contract (ids, patterns, the class name)
 * and the SYNC facades every existing caller keeps speaking:
 *
 *   - renderMathIn / renderMathPreview: when the renderer is loaded they
 *     delegate; when it is not (the first seconds of a cold boot, before
 *     the idle warm lands) they DEGRADE exactly the way invalid LaTeX
 *     always has — the source text shows — and the root/preview is
 *     queued; the moment the chunk arrives every queued root upgrades.
 *     Notes without math pay one querySelectorAll and never load the
 *     chunk at all.
 *
 * THE DISCIPLINE: no module may import math-render.ts statically. One
 * static import puts KaTeX back on the boot path for everyone.
 */

import { escapeHtmlAttr } from '../lib/escape';
import { MATH_CLASS } from './math-shell';

// Re-exported for its existing importer (math.test.ts); the implementation
// lives beside escapeHtml in lib/escape.ts.
export { escapeHtmlAttr };

// The shell contract lives in math-shell.ts (pure strings, no katex —
// the share viewer's generated renderer needs it without the engine).
export { MATH_CLASS, buildMathShell } from './math-shell';

/**
 * Session-stable handle for a rendered equation shell — the id the
 * EditorPort's math API speaks (queryMathAtCaret / updateMath / the
 * padify:math-click event). Deliberately NOT part of the stored format:
 * getHtml strips it with the rendered markup, so ids are per-render
 * handles, exactly like the KaTeX output itself. Engines that keep a
 * document model answer with their own node ids — the contract is “a
 * string that updateMath understands”, never a DOM element.
 */
export const MATH_ID_ATTR = 'data-math-id';

let mathIdCounter = 0;

/** The shell's handle — assigned on first ask, stable for this render. */
export function ensureMathId(shell: HTMLElement): string {
  const existing = shell.getAttribute(MATH_ID_ATTR);
  if (existing) {
    return existing;
  }
  const id = `m${(mathIdCounter += 1)}`;
  shell.setAttribute(MATH_ID_ATTR, id);
  return id;
}

/** Stored LaTeX is capped — an editor needs ~10, a crafted payload less. */
export const MATH_LATEX_PATTERN = /^[\s\S]{1,2000}$/;

// ---------------------------------------------------------------------------
// The lazy renderer seam
// ---------------------------------------------------------------------------

/** The katex-bound module (math-render.ts) — never imported statically. */
export type MathRenderModule = typeof import('./math-render');

let renderer: MathRenderModule | null = null;
let rendererLoad: Promise<MathRenderModule> | null = null;

/**
 * Loads the KaTeX renderer exactly once; every facade below and the idle
 * warm share this promise. Concurrent callers await the same load.
 */
export function ensureMathRenderer(): Promise<MathRenderModule> {
  rendererLoad ??= import('./math-render').then((module) => {
    renderer = module;
    return module;
  });
  return rendererLoad;
}

/**
 * The renderer when it is already in memory (for a sync call site that
 * has its own honest degrade), null while the chunk is still loading.
 */
export function mathRendererIfLoaded(): MathRenderModule | null {
  return renderer;
}

/**
 * Warms the KaTeX chunk on idle — the same contract as the drawing
 * island's warm (editor/drawing/surface.ts): the predicate decides
 * whether THIS device should load it at all, the load never blocks,
 * and a chunk that fails to load leaves the degraded paths standing.
 */
export function warmMathRenderer(shouldWarm: () => boolean = () => true): void {
  const warm = (): void => {
    if (!shouldWarm()) {
      return;
    }
    void ensureMathRenderer().catch(() => {
      /* offline or a corrupted chunk — the degrade paths own the honesty */
    });
  };
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(() => warm(), { timeout: 4_000 });
  } else {
    window.setTimeout(warm, 2_500);
  }
}

/** Roots that painted degraded shells and are waiting for the chunk. */
const pendingRoots = new Set<HTMLElement>();
let upgradeScheduled = false;

/**
 * Renders every math shell inside root — the sync facade over the lazy
 * chunk. Loaded: the real pass. Not yet: the shells degrade to their
 * LaTeX source (the honest fallback invalid LaTeX has always shown) and
 * the root joins the pending set; when the chunk lands, every pending
 * root upgrades through the real renderer in one pass.
 */
export function renderMathIn(root: HTMLElement): void {
  if (renderer) {
    renderer.renderMathIn(root);
    return;
  }
  const shells = root.querySelectorAll<HTMLElement>(`.${MATH_CLASS}:not([data-rendered])`);
  if (shells.length === 0) {
    return; // the overwhelmingly common case: no math, no chunk, no cost
  }
  for (const span of shells) {
    span.setAttribute('contenteditable', 'false');
    span.textContent = span.getAttribute('data-latex') ?? '';
  }
  pendingRoots.add(root);
  if (!upgradeScheduled) {
    upgradeScheduled = true;
    void ensureMathRenderer()
      .then((module) => {
        upgradeScheduled = false;
        const roots = [...pendingRoots];
        pendingRoots.clear();
        for (const pending of roots) {
          module.renderMathIn(pending);
        }
      })
      .catch(() => {
        // The lazy chunk failed (first visit offline — the degrade
        // contract's exact moment): the text-form fallback above already
        // painted, the next paint re-arms the upgrade. Without this
        // catch the failure is an unhandled-rejection storm.
        upgradeScheduled = false;
      });
  }
}

/**
 * Live-renders LaTeX into a preview element (throws never) — the sync
 * facade over the lazy chunk. Degraded, the input's own text shows (the
 * same thing invalid LaTeX reads as); the freshness check on upgrade
 * keeps a late chunk from painting a preview the user has typed past.
 */
export function renderMathPreview(target: HTMLElement, latex: string): void {
  if (renderer) {
    renderer.renderMathPreview(target, latex);
    return;
  }
  target.textContent = latex;
  void ensureMathRenderer()
    .then((module) => {
      if (target.textContent === latex) {
        module.renderMathPreview(target, latex);
      }
    })
    .catch(() => {
      /* degraded: the LaTeX source stays as the text it already is */
    });
}
