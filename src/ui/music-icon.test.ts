// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { computeGlintFrame, shouldUseSpectrumSweep } from './glint-runner';
import { computeMicroNoteGeometry, initMusicIcon } from './music-icon';

const TOPBAR_HTML = readFileSync(resolve(process.cwd(), 'src/ui/topbar.html'), 'utf-8');

describe('music icon animation math', () => {
  it('sweeps diagonal glint diagonally bottom-left to top-right with smooth fade envelope', () => {
    const start = computeGlintFrame(0, false);
    const mid = computeGlintFrame(0.5, false);
    const end = computeGlintFrame(1, false);

    expect(start.opacity).toBe('0.000');
    expect(Number(mid.opacity)).toBe(1);
    expect(end.opacity).toBe('0.000');

    expect(Number(start.x1)).toBeLessThan(Number(mid.x1));
    expect(Number(mid.x1)).toBeLessThan(Number(end.x1));
    expect(Number(start.y1)).toBeGreaterThan(Number(mid.y1));
    expect(Number(mid.y1)).toBeGreaterThan(Number(end.y1));
  });

  it('caps spectrum glint peak opacity slightly below monochrome peak', () => {
    const monoMid = computeGlintFrame(0.5, false);
    const rainbowMid = computeGlintFrame(0.5, true);
    expect(Number(monoMid.opacity)).toBe(1);
    expect(Number(rainbowMid.opacity)).toBe(0.95);
  });

  it('opens playing state with a spectrum sweep and cycles organically afterward', () => {
    expect(shouldUseSpectrumSweep(1, true, 0.99)).toBe(true);
    expect(shouldUseSpectrumSweep(2, true, 0.9)).toBe(false);
    expect(shouldUseSpectrumSweep(3, true, 0.9)).toBe(true);
    expect(shouldUseSpectrumSweep(4, true, 0.1)).toBe(true);
    expect(shouldUseSpectrumSweep(4, true, 0.5)).toBe(false);
  });

  it('keeps micro-note spawn and rise within navbar headroom', () => {
    const rightGeom = computeMicroNoteGeometry(18, 18, 1, 0.5, 0.5, 0.5);
    const leftGeom = computeMicroNoteGeometry(18, 18, -1, 0.5, 0.5, 0.5);

    expect(rightGeom.startX).toBeGreaterThan(leftGeom.startX);
    expect(rightGeom.sway).toBeGreaterThan(0);
    expect(leftGeom.sway).toBeLessThan(0);
    // 16px headroom in 50px navbar + ~5px inside icon = ~21px budget: rise stays inside viewport
    expect(rightGeom.rise).toBeLessThan(20);
    expect(rightGeom.startY).toBeGreaterThan(4);
  });
});

describe('initMusicIcon DOM integration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = TOPBAR_HTML;
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockReturnValue({ matches: false }),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('removes the legacy green status dot from the music icon markup', () => {
    expect(document.querySelector('.ambient-noise-status-dot')).toBeNull();
    expect(document.querySelector('#musicGlintMono')).not.toBeNull();
    expect(document.querySelector('#musicGlintRainbow')).not.toBeNull();
    expect(document.querySelector('#musicGlintLayer')).not.toBeNull();
  });

  it('starts glint + whisper notes when .is-playing is added and stops cleanly when removed', async () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation(() => 1 as unknown as number);
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const handle = initMusicIcon(document);
    const host = document.querySelector<HTMLElement>('.ambient-noise-icon')!;
    const anchor = host.closest<HTMLElement>('.nav-icon-btn')!;

    expect(anchor.classList.contains('is-music-playing')).toBe(false);
    expect(handle.runner?.isRunning()).toBe(false);

    host.classList.add('is-playing');
    await Promise.resolve();

    expect(anchor.classList.contains('is-music-playing')).toBe(true);
    expect(rafSpy).toHaveBeenCalled();

    // Advance past the initial 220ms tick — a whisper micro-note spawns.
    vi.advanceTimersByTime(300);
    expect(host.querySelectorAll('.whisper-note').length).toBe(1);

    // Stop playback: removes anchor playing class and triggers monochrome fade-out sheen.
    host.classList.remove('is-playing');
    await Promise.resolve();
    expect(anchor.classList.contains('is-music-playing')).toBe(false);

    handle.disconnect();
    expect(cancelSpy).toHaveBeenCalled();
  });

  it('skips sweeping animations and micro-notes under prefers-reduced-motion', async () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockReturnValue({ matches: true }),
    });
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');

    const handle = initMusicIcon(document);
    const host = document.querySelector<HTMLElement>('.ambient-noise-icon')!;
    host.classList.add('is-playing');
    await Promise.resolve();

    vi.advanceTimersByTime(1000);
    expect(rafSpy).not.toHaveBeenCalled();
    expect(host.querySelectorAll('.whisper-note').length).toBe(0);
    handle.disconnect();
  });
});
