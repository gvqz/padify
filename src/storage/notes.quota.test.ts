import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The notes save path's quota-relief retry, pinned: under quota pressure
 * the write runs the relief valve (downloads yield to notes) and gets
 * ONE immediate retry — a relieved write that lands never surfaces as a
 * failure. writeAll is the seam under test, mocked here; everything
 * else (the write index, the health signal, the relief registry, the
 * storage boot) is the real module over the real (fake) IndexedDB.
 */

const { writeAllMock } = vi.hoisted(() => ({
  writeAllMock: vi.fn<(store: string, puts: unknown[], deletes: string[]) => Promise<void>>(),
}));

vi.mock('./idb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./idb')>();
  return {
    ...actual,
    writeAll: (store: string, puts: unknown[], deletes: string[]) =>
      writeAllMock(store, puts, deletes),
  };
});

import { saveNotes } from './notes';
import {
  registerQuotaRelief,
  resetPersistenceForTests,
  resetQuotaReliefForTests,
  storageSaveHealth,
} from './persistence';
import { resetStorageForTests, storageReady, whenNotesIdle } from './index';

function quotaError(): Error {
  const error = new Error('The quota has been exceeded');
  error.name = 'QuotaExceededError';
  return error;
}

beforeEach(async () => {
  writeAllMock.mockReset();
  resetStorageForTests();
  resetPersistenceForTests();
  resetQuotaReliefForTests();
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
  localStorage.clear();
  await storageReady();
});

describe('the quota-relief retry', () => {
  it('runs the relief valve and retries the failed write once', async () => {
    writeAllMock
      .mockRejectedValueOnce(quotaError()) // the write hits the ceiling
      .mockResolvedValueOnce(undefined); // the relieved retry lands
    const relief = vi.fn(async () => undefined);
    registerQuotaRelief(relief);

    saveNotes(
      { tabs: [{ id: 'a', name: null, content: 'x', createdAt: 0, updatedAt: 1 }], trashed: [] },
      'a',
    );
    await whenNotesIdle();

    expect(writeAllMock).toHaveBeenCalledTimes(2); // failed once, retried once
    expect(relief).toHaveBeenCalledTimes(1);
    // The relieved write landed — no failure ever surfaced.
    expect(storageSaveHealth()).toEqual({ state: 'healthy' });
  });

  it('a non-quota failure never runs the relief valve', async () => {
    writeAllMock.mockRejectedValue(new Error('corrupt record'));
    const relief = vi.fn(async () => undefined);
    registerQuotaRelief(relief);

    saveNotes(
      { tabs: [{ id: 'a', name: null, content: 'x', createdAt: 0, updatedAt: 1 }], trashed: [] },
      'a',
    );
    await whenNotesIdle();

    expect(writeAllMock).toHaveBeenCalledTimes(1);
    expect(relief).not.toHaveBeenCalled();
    expect(storageSaveHealth()).toMatchObject({ state: 'failing', cause: 'other' });
  });

  it('a relieved write that still fails surfaces the honest failure', async () => {
    writeAllMock.mockRejectedValue(quotaError()); // both attempts bounce
    const relief = vi.fn(async () => undefined);
    registerQuotaRelief(relief);

    saveNotes(
      { tabs: [{ id: 'a', name: null, content: 'x', createdAt: 0, updatedAt: 1 }], trashed: [] },
      'a',
    );
    await whenNotesIdle();

    expect(writeAllMock).toHaveBeenCalledTimes(2); // the retry happened
    expect(relief).toHaveBeenCalledTimes(1);
    expect(storageSaveHealth()).toMatchObject({ state: 'failing', cause: 'quota' });
  });
});
