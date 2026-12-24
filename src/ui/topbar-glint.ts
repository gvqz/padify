import { createGlintRunner, type GlintRunner } from './glint-runner';
import type { MusicIconHandle } from './music-icon';

/**
 * Topbar icon glint — extends the prototype's understated monochrome sheen to
 * EVERY topbar icon button on pointerenter (while keeping the Padify wordmark's
 * own hover deck and the History trash-flash receipt untouched).
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const SHAPE_TAGS = new Set(['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse']);
const HOVER_GLINT_DURATION_MS = 1850;

let gradSeq = 0;

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false;
}

/** True when the pointer that arrived can actually hover (mouse/pen — a
 *  finger TAP emulates pointerenter and would glint on every touch, so
 *  touch never sweeps; a plain Event (tests, synthetic) counts as hover). */
function isHoverCapablePointer(event: Event): boolean {
  const type = (event as PointerEvent).pointerType;
  return type !== 'touch';
}

function createMonoGradient(id: string): SVGLinearGradientElement {
  const grad = document.createElementNS(SVG_NS, 'linearGradient');
  grad.setAttribute('id', id);
  grad.setAttribute('gradientUnits', 'userSpaceOnUse');
  grad.setAttribute('x1', '-24');
  grad.setAttribute('y1', '36');
  grad.setAttribute('x2', '0');
  grad.setAttribute('y2', '12');

  const stops: Array<[string, string]> = [
    ['0%', '0'],
    ['28%', '0.35'],
    ['50%', '1'],
    ['72%', '0.35'],
    ['100%', '0'],
  ];
  for (const [offset, opacity] of stops) {
    const stop = document.createElementNS(SVG_NS, 'stop');
    stop.setAttribute('offset', offset);
    // INLINE STYLE — the portable spelling. var() inside a presentation
    // ATTRIBUTE is a late WebKit addition (older Safari builds silently
    // dropped it to black); inline style resolves the custom property
    // on every engine we can reach (engine probe v7 verified current
    // WebKit accepts both — this keeps the door open for the ones it
    // can't). The theme still owns the color through the CSS variable.
    stop.style.setProperty('stop-color', 'var(--glint-peak)');
    stop.setAttribute('stop-opacity', opacity);
    grad.appendChild(stop);
  }
  return grad;
}

function isSvgVisible(svg: SVGSVGElement): boolean {
  return svg.style.display !== 'none';
}

export interface EnhancedSvgGlint {
  svg: SVGSVGElement;
  runner: GlintRunner;
}

/**
 * Instruments a single 24x24 stroked SVG with a base group + monochrome glint
 * overlay group, cloning its geometric shapes so no duplicate IDs are emitted.
 */
export function enhanceSvgWithGlint(svg: SVGSVGElement): EnhancedSvgGlint | null {
  if (svg.dataset.tbGlint === '1') return null;

  const shapes = Array.from(svg.children).filter((el) =>
    SHAPE_TAGS.has(el.tagName.toLowerCase()),
  ) as SVGElement[];
  if (shapes.length === 0) return null;

  gradSeq += 1;
  const gradId = `tbGlintMono-${gradSeq}`;

  const defs = document.createElementNS(SVG_NS, 'defs');
  const monoGrad = createMonoGradient(gradId);
  defs.appendChild(monoGrad);

  const baseGroup = document.createElementNS(SVG_NS, 'g');
  baseGroup.setAttribute('class', 'tb-glint-base');

  const glintLayer = document.createElementNS(SVG_NS, 'g');
  glintLayer.setAttribute('class', 'tb-glint-layer');
  glintLayer.setAttribute('stroke', `url(#${gradId})`);
  glintLayer.setAttribute('stroke-width', '2.15');
  glintLayer.setAttribute('opacity', '0');
  glintLayer.setAttribute('pointer-events', 'none');

  for (const shape of shapes) {
    const clone = shape.cloneNode(true) as SVGElement;
    clone.removeAttribute('id');
    glintLayer.appendChild(clone);
    baseGroup.appendChild(shape);
  }

  svg.classList.add('tb-glint-svg');
  svg.dataset.tbGlint = '1';
  svg.insertBefore(defs, svg.firstChild);
  svg.appendChild(baseGroup);
  svg.appendChild(glintLayer);

  const runner = createGlintRunner({
    monoGrad,
    layerEl: glintLayer,
    monoId: gradId,
  });

  return { svg, runner };
}

export interface TopbarGlintsHandle {
  count: number;
  disconnect: () => void;
}

export function initTopbarGlints(
  options: { root?: Document | Element; musicIcon?: MusicIconHandle } = {},
): TopbarGlintsHandle {
  const root = options.root ?? document;
  const buttons = Array.from(
    root.querySelectorAll<HTMLElement>(
      'nav.navbar .icon-container .nav-icon-btn, #topbarRailCalendar',
    ),
  );

  const cleanups: Array<() => void> = [];
  let enhancedCount = 0;

  for (const btn of buttons) {
    const musicHost = btn.querySelector<HTMLElement>('.ambient-noise-icon');
    if (musicHost) {
      btn.classList.add('tb-has-glint');
      const runner = options.musicIcon?.runner ?? null;
      if (runner) {
        enhancedCount += 1;
        const onEnter = (event: Event): void => {
          if (!isHoverCapablePointer(event)) return;
          if (prefersReducedMotion()) return;
          if (musicHost.classList.contains('is-playing')) return;
          runner.runOnce({
            rainbow: false,
            duration: HOVER_GLINT_DURATION_MS,
            onStart: () => btn.classList.add('is-glinting'),
            onDone: () => btn.classList.remove('is-glinting'),
          });
        };
        btn.addEventListener('pointerenter', onEnter);
        cleanups.push(() => {
          btn.removeEventListener('pointerenter', onEnter);
          btn.classList.remove('is-glinting');
        });
      }
      continue;
    }

    const svgs = Array.from(btn.querySelectorAll<SVGSVGElement>('svg')).filter(
      (svg) => !svg.classList.contains('snapshots-icon-trash') && !svg.closest('.whisper-note'),
    );
    const runners: EnhancedSvgGlint[] = [];
    for (const svg of svgs) {
      const enhanced = enhanceSvgWithGlint(svg);
      if (enhanced) runners.push(enhanced);
    }
    if (runners.length === 0) continue;

    btn.classList.add('tb-has-glint');
    enhancedCount += 1;

    const onEnter = (event: Event): void => {
      if (!isHoverCapablePointer(event)) return;
      if (prefersReducedMotion()) return;
      // Leave the trash receipt flash uninterrupted while History wears the trash can.
      if (btn.id === 'snapshotsButton' && btn.classList.contains('is-trashed')) return;

      const visible = runners.filter((entry) => isSvgVisible(entry.svg));
      const targets = visible.length > 0 ? visible : runners.slice(0, 1);
      for (const entry of targets) {
        entry.runner.runOnce({
          rainbow: false,
          duration: HOVER_GLINT_DURATION_MS,
          onStart: () => btn.classList.add('is-glinting'),
          onDone: () => btn.classList.remove('is-glinting'),
        });
      }
    };

    btn.addEventListener('pointerenter', onEnter);
    cleanups.push(() => {
      btn.removeEventListener('pointerenter', onEnter);
      btn.classList.remove('is-glinting');
      for (const entry of runners) entry.runner.stop();
    });
  }

  return {
    count: enhancedCount,
    disconnect: () => {
      for (const fn of cleanups) fn();
    },
  };
}
