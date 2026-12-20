import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initLocalUsageCard,
  refreshLocalUsage,
  registerLocalUsageSource,
  resetLocalUsageForTests,
} from './local-usage';

/**
 * The device-local storage card, pinned against the real preferences
 * markup (the same partial the lazy mount injects — reading it from
 * disk keeps the fixture honest): the origin bar speaks the estimate,
 * a source that holds nothing stays hidden, the two-step clear commits
 * on the second tap, and a cleared source's row disappears.
 */

function mountPreferences(): void {
  const partial = readFileSync(
    resolve(process.cwd(), 'src/ui/modals/preferences-modal.html'),
    'utf-8',
  );
  document.body.insertAdjacentHTML('beforeend', partial);
}

function stubEstimate(usage: number, quota: number): void {
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { estimate: vi.fn(async () => ({ usage, quota })) },
  });
}

beforeEach(() => {
  document.body.innerHTML = '';
  mountPreferences();
  resetLocalUsageForTests();
  stubEstimate(25 * 1024 * 1024, 200 * 1024 * 1024);
});

describe('the origin bar', () => {
  it('speaks the estimate and fills one segment against the grant', async () => {
    initLocalUsageCard();
    await refreshLocalUsage();
    const usage = document.getElementById('localOriginUsage')!;
    expect(usage.textContent).toContain('25 MB');
    expect(usage.textContent).toContain('200 MB');
    const segment = document.querySelector<HTMLSpanElement>('#localOriginBar .storage-seg')!;
    expect(segment.style.width).toBe('12.5%');
  });

  it('a browser that keeps its usage private reads honestly', async () => {
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { estimate: vi.fn(async () => ({ usage: 0, quota: 0 })) },
    });
    await refreshLocalUsage();
    expect(document.getElementById('localOriginUsage')!.textContent).toContain('private');
    expect(document.querySelector('#localOriginBar .storage-seg')).toBeNull();
  });
});

describe('the source rows', () => {
  it('a source that holds bytes renders; one that holds nothing stays hidden', async () => {
    registerLocalUsageSource({
      id: 'test-music',
      label: 'Offline music',
      describe: async () => '42 MB · 9 songs',
      clear: async () => undefined,
    });
    registerLocalUsageSource({
      id: 'test-empty',
      label: 'Nothing held',
      describe: async () => null,
      clear: async () => undefined,
    });
    await refreshLocalUsage();

    const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-local-source]'));
    expect(rows.map((row) => row.dataset.localSource)).toEqual(['test-music']);
    const usage = rows[0]!.querySelector('.storage-group-usage')!;
    expect(usage.textContent).toBe('42 MB · 9 songs');
  });

  it('a flaky describe reads as not held, not as an error', async () => {
    registerLocalUsageSource({
      id: 'test-flaky',
      label: 'Flaky',
      describe: async () => {
        throw new Error('locked');
      },
      clear: async () => undefined,
    });
    await refreshLocalUsage();
    expect(document.querySelector('[data-local-source="test-flaky"]')).toBeNull();
  });
});

describe('the two-step clear', () => {
  it('the first tap arms, the second commits and the row re-reads', async () => {
    let held = '84 MB · 2 songs';
    const clear = vi.fn(async () => {
      held = '';
    });
    registerLocalUsageSource({
      id: 'test-music',
      label: 'Offline music',
      describe: async () => (held ? held : null),
      clear,
    });
    initLocalUsageCard();
    await refreshLocalUsage();

    const button = document.querySelector<HTMLButtonElement>('[data-local-clear="test-music"]')!;
    button.click(); // arms
    expect(clear).not.toHaveBeenCalled();
    expect(button.classList.contains('is-armed')).toBe(true);
    expect(button.textContent).toBe('Clear?');

    button.click(); // commits
    await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(1));
    await refreshLocalUsage();
    expect(document.querySelector('[data-local-source="test-music"]')).toBeNull();
  });

  it('a tap elsewhere disarms without clearing', async () => {
    const clear = vi.fn(async () => undefined);
    registerLocalUsageSource({
      id: 'test-music',
      label: 'Offline music',
      describe: async () => '1 song',
      clear,
    });
    initLocalUsageCard();
    await refreshLocalUsage();

    const button = document.querySelector<HTMLButtonElement>('[data-local-clear="test-music"]')!;
    button.click(); // arms
    document.body.click(); // elsewhere disarms (sheet-kit's document walk)
    button.click(); // a fresh first tap — arms again, no clear
    expect(clear).not.toHaveBeenCalled();
  });
});
