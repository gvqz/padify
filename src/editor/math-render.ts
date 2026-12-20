/**
 * The KaTeX-bound half of the math integration — renderMathIn,
 * renderMathPreview and the raw glyph renderer, split from math.ts so
 * KaTeX rides its OWN lazy chunk instead of the boot bundle.
 *
 * The contract with math.ts (the eager, katex-free half): every caller
 * speaks to math.ts's facades; this module is reached only through
 * ensureMathRenderer()/mathRendererIfLoaded() and dynamic import(). No
 * module in the eager graph may import this file — one static import
 * anywhere puts KaTeX back on the boot path.
 *
 * What lives here is exactly what lived in math.ts at the split, byte
 * for byte in behavior: the forbidden-macro gate, the shell rendering,
 * the live preview, and the glyph renderer the palette uses.
 */
import katex from 'katex';
import 'katex/dist/katex.min.css';

import { MATH_CLASS } from './math-shell';

/**
 * KaTeX macros that can produce clickable links, embed external resources, or
 * smuggle HTML. `\href{url}{text}` renders as `<a href="url">text</a>` — a
 * `javascript:` URL there is a self-XSS in the math preview element (which
 * lives outside the editor's link-click interceptor in the engine port).
 * `\url{}` is the same surface. `\includegraphics`, `\htmlData`, `\htmlClass`,
 * `\htmlStyle`, and `\mathchoice` round out the dangerous set. We refuse to
 * render LaTeX containing these macros and fall back to showing the source —
 * the math popover is a learning tool where users experiment with \href
 * legitimately, but the editor surface itself is the only place those should
 * ever execute.
 */
const MATH_FORBIDDEN_MACROS =
  /\\(href|url|htmlData|htmlStyle|htmlClass|includegraphics|mathchoice)\b/;

/**
 * Renders every math shell inside root that isn't rendered yet. Cheap on
 * notes without math (one querySelectorAll) and idempotent everywhere else
 * — already-rendered spans carry data-rendered and are skipped.
 *
 * Renders through renderToString + innerHTML, NOT katex.render:
 * renderToString never touches the document, so it works in any rendering
 * mode (the app's index.html lived without a doctype for years, where
 * katex.render's quirks-mode check refused to run) and in every context
 * the shell could land in. The doctype has since been added, but
 * renderToString stays — same output, fewer moving parts.
 */
export function renderMathIn(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>(`.${MATH_CLASS}:not([data-rendered])`).forEach((span) => {
    span.setAttribute('contenteditable', 'false');
    span.innerHTML = '';
    const latex = span.getAttribute('data-latex') ?? '';
    if (MATH_FORBIDDEN_MACROS.test(latex)) {
      // Refuse to render LaTeX containing dangerous macros. Falls back to
      // the source text so the user still sees what they typed — and so a
      // malicious note can't smuggle a `javascript:` link through \href.
      span.textContent = latex;
      span.setAttribute('data-rendered', '1');
      return;
    }
    try {
      span.innerHTML = katex.renderToString(latex, { throwOnError: false });
    } catch {
      // katex with throwOnError:false shouldn't throw, but never let a
      // rendering quirk take the editor down: show the source instead.
      span.textContent = latex;
    }
    span.setAttribute('data-rendered', '1');
  });
}

/** Live-renders LaTeX into a preview element (throws never). */
export function renderMathPreview(target: HTMLElement, latex: string): void {
  target.innerHTML = '';
  if (MATH_FORBIDDEN_MACROS.test(latex)) {
    target.textContent = latex;
    return;
  }
  try {
    target.innerHTML = katex.renderToString(latex, { throwOnError: false });
  } catch {
    target.textContent = latex;
  }
}

/**
 * The palette's glyph renderer — raw KaTeX HTML for a symbol's display
 * form. Throws never: the display string falls back on any rendering
 * quirk (same string the palette's own catch path shows).
 */
export function renderMathToString(latex: string): string {
  try {
    return katex.renderToString(latex, { throwOnError: false });
  } catch {
    return latex;
  }
}
