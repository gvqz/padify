// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initTrashFlash } from './trash-flash';
import type { TabManager } from './tabs';

describe('initTrashFlash', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '<a id="snapshotsButton">History</a>';
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('adds is-trashed on delete and clears it cleanly when the 1.32s flash finishes', () => {
    let triggerTrash: (() => void) | undefined;
    const mockTabManager = {
      addTrashListener(cb: () => void) {
        triggerTrash = cb;
      },
    } as unknown as TabManager;

    initTrashFlash(mockTabManager);
    const btn = document.getElementById('snapshotsButton')!;
    expect(btn.classList.contains('is-trashed')).toBe(false);

    triggerTrash?.();
    expect(btn.classList.contains('is-trashed')).toBe(true);

    vi.advanceTimersByTime(1319);
    expect(btn.classList.contains('is-trashed')).toBe(true);

    vi.advanceTimersByTime(1);
    expect(btn.classList.contains('is-trashed')).toBe(false);
  });

  it('restarts the flash window cleanly on back-to-back tab closes', () => {
    let triggerTrash: (() => void) | undefined;
    const mockTabManager = {
      addTrashListener(cb: () => void) {
        triggerTrash = cb;
      },
    } as unknown as TabManager;

    initTrashFlash(mockTabManager);
    const btn = document.getElementById('snapshotsButton')!;

    triggerTrash?.();
    vi.advanceTimersByTime(800);
    expect(btn.classList.contains('is-trashed')).toBe(true);

    // Second close resets the 1320ms timer so the receipt plays a full cycle again.
    triggerTrash?.();
    vi.advanceTimersByTime(1319);
    expect(btn.classList.contains('is-trashed')).toBe(true);

    vi.advanceTimersByTime(1);
    expect(btn.classList.contains('is-trashed')).toBe(false);
  });
});
