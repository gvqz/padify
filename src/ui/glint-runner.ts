/**
 * Shared SVG diagonal glint runner — drives smooth cosine-eased linearGradient
 * sweeps across stroke-based SVG icon layers, plus optional organic spectrum
 * playback cycling. Pure frame-geometry helpers live here so unit tests can
 * verify them without a browser loop.
 */

export interface GlintPointFrame {
  x1: string;
  y1: string;
  x2: string;
  y2: string;
  opacity: string;
}

export interface GlintRunOptions {
  rainbow?: boolean;
  duration?: number;
  onStart?: () => void;
  onDone?: () => void;
}

export interface GlintRunner {
  stop: () => void;
  runOnce: (opts?: GlintRunOptions) => void;
  startOrganicLoop: (immediateSpectrum?: boolean) => void;
  isRunning: () => boolean;
}

const rand = (min: number, max: number): number => min + Math.random() * (max - min);

/**
 * Computes the linearGradient vector and opacity envelope at normalized
 * progress `raw` (0..1) for a 24x24 viewBox icon. Cosine ease-in-out moves the
 * diagonal sweep from bottom-left (-14, 36) to top-right (38, -16).
 */
export function computeGlintFrame(rawInput: number, rainbow: boolean): GlintPointFrame {
  const raw = Math.max(0, Math.min(1, rawInput));
  const t = -(Math.cos(Math.PI * raw) - 1) / 2;
  const band = rainbow ? 20 : 18;
  const cx = -14 + t * 52;
  const cy = 36 - t * 52;

  let op = 1;
  if (raw < 0.14) op = raw / 0.14;
  else if (raw > 0.82) op = (1 - raw) / 0.18;

  return {
    x1: (cx - band).toFixed(2),
    y1: (cy + band).toFixed(2),
    x2: (cx + band).toFixed(2),
    y2: (cy - band).toFixed(2),
    opacity: (rainbow ? op * 0.95 : op).toFixed(3),
  };
}

/**
 * Picks whether a sweep in the organic playing cadence wears the iridescent
 * spectrum gradient or stays monochrome. The first sweep always opens with the
 * spectrum sheen; subsequent sweeps use it every 3rd beat or ~28% at random.
 */
export function shouldUseSpectrumSweep(
  sweepCount: number,
  immediateSpectrum: boolean,
  randomValue: number = Math.random(),
): boolean {
  if (immediateSpectrum && sweepCount === 1) return true;
  if (sweepCount > 1 && (sweepCount % 3 === 0 || randomValue < 0.28)) return true;
  return false;
}

export function createGlintRunner(config: {
  monoGrad: SVGLinearGradientElement;
  layerEl: SVGElement;
  monoId: string;
  rainbowGrad?: SVGLinearGradientElement | null;
  rainbowId?: string;
}): GlintRunner {
  const { monoGrad, layerEl, monoId, rainbowGrad, rainbowId } = config;
  let rafId: number | null = null;
  let loopTimer: ReturnType<typeof setTimeout> | null = null;
  let sweepCount = 0;

  function cancelPending(): void {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (loopTimer !== null) {
      clearTimeout(loopTimer);
      loopTimer = null;
    }
  }

  function stop(): void {
    cancelPending();
    layerEl.setAttribute('opacity', '0');
  }

  function runOnce(opts: GlintRunOptions = {}): void {
    const rainbow = Boolean(opts.rainbow && rainbowGrad && rainbowId);
    const duration = opts.duration ?? 950;
    const onStart = opts.onStart;
    const onDone = opts.onDone;

    cancelPending();

    const gradEl = rainbow && rainbowGrad ? rainbowGrad : monoGrad;
    const gradId = rainbow && rainbowId ? rainbowId : monoId;
    layerEl.setAttribute('stroke', `url(#${gradId})`);
    const start = performance.now();
    layerEl.setAttribute('opacity', '0');
    onStart?.();

    const frame = (now: number): void => {
      const raw = Math.min(1, Math.max(0, (now - start) / duration));
      const f = computeGlintFrame(raw, rainbow);
      gradEl.setAttribute('x1', f.x1);
      gradEl.setAttribute('y1', f.y1);
      gradEl.setAttribute('x2', f.x2);
      gradEl.setAttribute('y2', f.y2);
      layerEl.setAttribute('opacity', f.opacity);

      if (raw < 1) {
        rafId = requestAnimationFrame(frame);
      } else {
        rafId = null;
        layerEl.setAttribute('opacity', '0');
        onDone?.();
      }
    };

    rafId = requestAnimationFrame(frame);
  }

  function startOrganicLoop(immediateSpectrum = true): void {
    stop();
    sweepCount = 0;
    const cycle = (): void => {
      sweepCount += 1;
      const useRainbow = shouldUseSpectrumSweep(sweepCount, immediateSpectrum);
      const duration = useRainbow ? rand(2700, 3200) : rand(2200, 2650);
      runOnce({
        rainbow: useRainbow,
        duration,
        onDone: () => {
          const pauseMs = rand(2000, 4600);
          loopTimer = setTimeout(cycle, pauseMs);
        },
      });
    };
    cycle();
  }

  return {
    stop,
    runOnce,
    startOrganicLoop,
    isRunning: () => rafId !== null || loopTimer !== null,
  };
}
