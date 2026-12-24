import { createGlintRunner, type GlintRunner } from './glint-runner';

/**
 * Topbar music icon controller — replaces the static green dot with an organic
 * glint + unhurried monochrome whispering micro-notes while audio plays.
 *
 * Passive to music playback internals (keeps ui/ decoupled from features/): a
 * MutationObserver watches `.ambient-noise-icon`'s `.is-playing` class toggled
 * by the player's syncNavbarIcon().
 */

const MICRO_DOUBLE = `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 16V3a1 1 0 0 0-1.28-.96l-10 2.917a1 1 0 0 0-.72.96V19"/><circle cx="18" cy="16" r="3"/><circle cx="6" cy="19" r="3"/></svg>`;
const MICRO_SINGLE = `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 18V4l6 2.5"/><circle cx="9" cy="18" r="3"/></svg>`;

const rand = (min: number, max: number): number => min + Math.random() * (max - min);

export interface MicroNoteGeometry {
  size: number;
  startX: number;
  startY: number;
  rise: number;
  sway: number;
  rotEnd: number;
  duration: number;
  peakOpacity: number;
}

/**
 * Computes geometry for a rising whisper note inside the 50px fixed navbar.
 * Keeps upward travel within the ~16px headroom above the 18px SVG (starting
 * near y=30% of the icon box) so notes stay cleanly visible without clipping
 * at the top edge of the browser viewport.
 */
export function computeMicroNoteGeometry(
  hostWidth: number,
  hostHeight: number,
  side: 1 | -1,
  r1 = Math.random(),
  r2 = Math.random(),
  r3 = Math.random(),
): MicroNoteGeometry {
  const w = hostWidth > 0 ? hostWidth : 18;
  const h = hostHeight > 0 ? hostHeight : 18;
  const between = (min: number, max: number, r: number): number => min + r * (max - min);

  return {
    size: between(8, 10.5, r1),
    startX: (side > 0 ? 0.72 : 0.34) * w + between(-0.08, 0.08, r2) * w,
    startY: 0.28 * h,
    rise: 16 * between(0.85, 1.15, r3),
    sway: side * 6 * between(0.75, 1.25, r1),
    rotEnd: side * between(5, 15, r2),
    duration: 2100 * between(0.85, 1.25, r3),
    peakOpacity: between(0.46, 0.6, r2),
  };
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false;
}

function spawnMicroNote(host: HTMLElement, side: 1 | -1): void {
  const el = document.createElement('span');
  el.className = 'whisper-note';
  el.setAttribute('aria-hidden', 'true');

  const isSingle = Math.random() < 0.45;
  const geom = computeMicroNoteGeometry(host.offsetWidth, host.offsetHeight, side);

  el.style.width = `${geom.size.toFixed(1)}px`;
  el.style.height = `${geom.size.toFixed(1)}px`;
  el.style.left = `${geom.startX.toFixed(1)}px`;
  el.style.top = `${geom.startY.toFixed(1)}px`;
  el.innerHTML = isSingle ? MICRO_SINGLE : MICRO_DOUBLE;
  host.appendChild(el);

  if (typeof el.animate !== 'function') {
    window.setTimeout(() => el.remove(), geom.duration);
    return;
  }

  const anim = el.animate(
    [
      { transform: 'translate(-50%, -15%) scale(0.55) rotate(0deg)', opacity: 0 },
      {
        transform: `translate(calc(-50% + ${(geom.sway * 0.65).toFixed(1)}px), ${(-geom.rise * 0.3).toFixed(1)}px) scale(1) rotate(${(geom.rotEnd * 0.35).toFixed(1)}deg)`,
        opacity: geom.peakOpacity,
        offset: 0.25,
      },
      {
        transform: `translate(calc(-50% - ${(geom.sway * 0.35).toFixed(1)}px), ${(-geom.rise * 0.68).toFixed(1)}px) scale(0.95) rotate(${(-geom.rotEnd * 0.25).toFixed(1)}deg)`,
        opacity: 0.32,
        offset: 0.66,
      },
      {
        transform: `translate(calc(-50% + ${(geom.sway * 0.2).toFixed(1)}px), ${(-geom.rise).toFixed(1)}px) scale(0.76) rotate(${(geom.rotEnd * 0.6).toFixed(1)}deg)`,
        opacity: 0,
      },
    ],
    {
      duration: geom.duration,
      easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)',
      fill: 'forwards',
    },
  );
  anim.onfinish = () => el.remove();
  anim.oncancel = () => el.remove();
}

export interface MusicIconHandle {
  runner: GlintRunner | null;
  disconnect: () => void;
}

export function initMusicIcon(root: Document | Element = document): MusicIconHandle {
  const host = root.querySelector<HTMLElement>('.ambient-noise-icon');
  if (!host) return { runner: null, disconnect: () => undefined };

  const anchor = host.closest<HTMLElement>('.nav-icon-btn');
  const monoGrad = host.querySelector<SVGLinearGradientElement>('#musicGlintMono');
  const rainbowGrad = host.querySelector<SVGLinearGradientElement>('#musicGlintRainbow');
  const layerEl = host.querySelector<SVGElement>('#musicGlintLayer');

  const runner: GlintRunner | null =
    monoGrad && layerEl
      ? createGlintRunner({
          monoGrad,
          rainbowGrad,
          layerEl,
          monoId: 'musicGlintMono',
          rainbowId: 'musicGlintRainbow',
        })
      : null;

  let noteTimer: ReturnType<typeof setTimeout> | null = null;
  let noteSide: 1 | -1 = 1;
  let wasPlaying = false;

  const stopNoteLoop = (): void => {
    if (noteTimer !== null) {
      clearTimeout(noteTimer);
      noteTimer = null;
    }
  };

  const startNoteLoop = (): void => {
    stopNoteLoop();
    const tick = (): void => {
      if (!host.classList.contains('is-playing') || prefersReducedMotion()) {
        noteTimer = null;
        return;
      }
      noteSide = noteSide === 1 ? -1 : 1;
      spawnMicroNote(host, noteSide);
      noteTimer = setTimeout(tick, rand(950, 2600));
    };
    noteTimer = setTimeout(tick, 220);
  };

  const sync = (): void => {
    const playing = host.classList.contains('is-playing');
    anchor?.classList.toggle('is-music-playing', playing);

    if (playing === wasPlaying) return;
    wasPlaying = playing;

    if (prefersReducedMotion()) {
      stopNoteLoop();
      runner?.stop();
      return;
    }

    if (playing) {
      runner?.startOrganicLoop(true);
      startNoteLoop();
    } else {
      stopNoteLoop();
      runner?.runOnce({ rainbow: false, duration: 1550 });
    }
  };

  const observer = new MutationObserver(() => sync());
  observer.observe(host, { attributes: true, attributeFilter: ['class'] });

  // Sync once in case playback state was applied before observer attached.
  sync();

  return {
    runner,
    disconnect: () => {
      observer.disconnect();
      stopNoteLoop();
      runner?.stop();
    },
  };
}
