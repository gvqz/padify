import { expect, test } from '@playwright/test';
import {
  expectClean,
  twoPeople,
  waitForDrawingConvergence,
  waitForConvergence,
} from './two-people';

/**
 * Two people drawing ONE scene — the element-wise merge end to end
 * (docs/SYNC-RELIABILITY.md §3 S2/S3). Two devices, the same drawing note,
 * strokes from both: the canvases converge on the same elements and NO
 * conflict badge or toast ever appears — the merge is a union by id, so
 * there is nothing for a review to decide.
 */

const BUDGET = 180_000;

/** A drawing note both devices hold, titled so either can open it. */
async function sharedSketch(
  A: Awaited<ReturnType<typeof twoPeople>>['A'],
  B: Awaited<ReturnType<typeof twoPeople>>['B'],
): Promise<void> {
  await A.addNote('drawing');
  await A.renameActive('Sketch');
  await A.forceSync();
  await B.forceSync();
  await B.waitForTitle('Sketch');
  await B.openNote('Sketch');
  await expect(B.drawingCanvas()).toBeVisible({ timeout: 20_000 });
}

test.describe('two people — drawing', () => {
  test('both draw on the same scene; both canvases converge, no badge', async ({ browser }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      await sharedSketch(A, B);
      await A.drawRectangle({ x: 0.1, y: 0.1, w: 0.25, h: 0.2 });
      await expect
        .poll(async () => (await A.drawingElements('Sketch')).length, { timeout: 20_000 })
        .toBeGreaterThan(0);
      const aCount = (await A.drawingElements('Sketch')).length;
      await A.forceSync();
      await B.forceSync();
      await B.waitForDrawingCount(aCount);
      await B.drawRectangle({ x: 0.6, y: 0.55, w: 0.25, h: 0.2 });
      const bOnly = (await B.drawingElements('Sketch')).length - aCount;
      expect(bOnly).toBeGreaterThan(0);

      const ids = await waitForDrawingConvergence([A, B], { note: 'Sketch' });
      expect(ids).toHaveLength(aCount + bOnly);
      await expect(A.conflictBadges()).toHaveCount(0);
      await expect(B.conflictBadges()).toHaveCount(0);
      await expectClean(A);
      await expectClean(B);
    } finally {
      await close();
    }
  });

  test('both draw at the same time — interleaved strokes still merge', async ({ browser }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      await sharedSketch(A, B);
      await A.drawRectangle({ x: 0.1, y: 0.1, w: 0.2, h: 0.15 });
      await B.drawRectangle({ x: 0.6, y: 0.1, w: 0.2, h: 0.15 });
      await A.drawRectangle({ x: 0.1, y: 0.6, w: 0.2, h: 0.15 });
      await B.drawRectangle({ x: 0.6, y: 0.6, w: 0.2, h: 0.15 });
      await A.forceSync();
      await B.forceSync();

      const ids = await waitForDrawingConvergence([A, B], { note: 'Sketch' });
      expect(ids.length).toBeGreaterThanOrEqual(4);
      await waitForConvergence([A, B]);
      await expectClean(A);
      await expectClean(B);
    } finally {
      await close();
    }
  });

  test('one device draws offline, then reconnects', async ({ browser }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      await sharedSketch(A, B);
      await A.drawRectangle({ x: 0.1, y: 0.1, w: 0.25, h: 0.2 });
      await A.forceSync();
      await B.forceSync();
      const base = (await A.drawingElements('Sketch')).length;

      await B.goOffline();
      await B.drawRectangle({ x: 0.6, y: 0.55, w: 0.25, h: 0.2 });
      await expect
        .poll(async () => (await B.drawingElements('Sketch')).length, { timeout: 20_000 })
        .toBeGreaterThan(base);
      // A draws while B is away — no shared ancestor for the strokes.
      await A.drawRectangle({ x: 0.6, y: 0.1, w: 0.25, h: 0.2 });
      await A.forceSync();
      await B.goOnline();

      const ids = await waitForDrawingConvergence([A, B], { note: 'Sketch' });
      expect(ids.length).toBeGreaterThanOrEqual(4);
      await expectClean(A);
      await expectClean(B);
    } finally {
      await close();
    }
  });
});
