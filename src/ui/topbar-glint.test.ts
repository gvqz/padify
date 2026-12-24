// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { initMusicIcon } from './music-icon';
import { initTopbarGlints } from './topbar-glint';

const TOPBAR_HTML = readFileSync(resolve(process.cwd(), 'src/ui/topbar.html'), 'utf-8');

describe('initTopbarGlints', () => {
  beforeEach(() => {
    document.body.innerHTML = TOPBAR_HTML;
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockReturnValue({ matches: false }),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('enhances every topbar icon button without duplicating ids or touching the trash svg', () => {
    const musicIcon = initMusicIcon(document);
    const handle = initTopbarGlints({ root: document, musicIcon });

    const expectedButtons = [
      '#topbarRailCalendar',
      '#tabRailToggle',
      '#downloadNotes',
      '#copyToClipboard',
      '#voiceTypeButton',
      '#preferences',
      'a[data-target="#musicPlayerModal"]',
      'a[data-target="#timerModal"]',
      '#cloudNavButton',
      '#shareNotes',
      '#pip',
      '#snapshotsButton',
      '#unicodePickerTrigger',
      '#fullScreenButton',
    ];

    expect(handle.count).toBe(expectedButtons.length);
    for (const selector of expectedButtons) {
      const btn = document.querySelector<HTMLElement>(selector);
      expect(btn, selector).not.toBeNull();
      expect(btn!.classList.contains('tb-has-glint'), selector).toBe(true);
    }

    // Both fullscreen directions are ready for hover glint.
    expect(document.querySelector('#arrowPointsOut .tb-glint-layer')).not.toBeNull();
    expect(document.querySelector('#arrowPointsIn .tb-glint-layer')).not.toBeNull();

    // The History clock wears glint; the delete-receipt trash SVG stays untouched.
    expect(document.querySelector('.snapshots-icon-clock .tb-glint-layer')).not.toBeNull();
    expect(document.querySelector('.snapshots-icon-trash .tb-glint-layer')).toBeNull();

    // No duplicate DOM ids introduced by cloning shape elements.
    const ids = Array.from(document.querySelectorAll('[id]')).map((el) => el.id);
    expect(new Set(ids).size).toBe(ids.length);

    handle.disconnect();
    musicIcon.disconnect();
  });

  it('triggers a monochrome glint on pointerenter and respects is-playing / is-trashed / reduced-motion', () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation(() => 1 as unknown as number);

    const musicIcon = initMusicIcon(document);
    const handle = initTopbarGlints({ root: document, musicIcon });

    const exportBtn = document.querySelector<HTMLElement>('#downloadNotes')!;
    exportBtn.dispatchEvent(new Event('pointerenter'));
    expect(exportBtn.classList.contains('is-glinting')).toBe(true);
    expect(rafSpy).toHaveBeenCalledTimes(1);

    // Music button glints monotonically on hover while idle...
    const musicBtn = document.querySelector<HTMLElement>('a[data-target="#musicPlayerModal"]')!;
    musicBtn.dispatchEvent(new Event('pointerenter'));
    expect(musicBtn.classList.contains('is-glinting')).toBe(true);
    expect(rafSpy).toHaveBeenCalledTimes(2);

    // ...and stays out of the way while music is actively playing.
    musicBtn.classList.remove('is-glinting');
    document.querySelector('.ambient-noise-icon')!.classList.add('is-playing');
    musicBtn.dispatchEvent(new Event('pointerenter'));
    expect(musicBtn.classList.contains('is-glinting')).toBe(false);

    // History skips hover glint during the 2.4s trash-flash animation.
    const snapshotsBtn = document.querySelector<HTMLElement>('#snapshotsButton')!;
    snapshotsBtn.classList.add('is-trashed');
    snapshotsBtn.dispatchEvent(new Event('pointerenter'));
    expect(snapshotsBtn.classList.contains('is-glinting')).toBe(false);

    // Reduced motion disables hover sweeps on every button.
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockReturnValue({ matches: true }),
    });
    const copyBtn = document.querySelector<HTMLElement>('#copyToClipboard')!;
    copyBtn.dispatchEvent(new Event('pointerenter'));
    expect(copyBtn.classList.contains('is-glinting')).toBe(false);

    handle.disconnect();
    musicIcon.disconnect();
  });
});
