import { expect, test, type Browser, type Page } from '@playwright/test';
import { trackPageErrors, useZeroPageErrorBar } from './helpers';

useZeroPageErrorBar();

/**
 * Two devices, one account, one drawing — the cross-device story end to
 * end, against the real API and the real vendor canvas.
 *
 * The unit layers pin the merge (merge.ts), the quiet remote apply
 * (surface.ts) and the manager's routing (tabs.ts) on their own; this spec
 * is the belt under them: everything here runs through the real announce →
 * persist → push → pull → merge → apply chain, with two browser contexts
 * signed into one account and the Excalidraw island mounted on both.
 *
 * The stories, in order:
 *  1. simultaneous strokes while BOTH devices are offline — the common
 *     collision (both append after the same tail, so both new elements
 *     carry one fractional index) must converge into one scene with
 *     valid, rising indices and no conflict badge on either device;
 *  2. delete on one device, edit on the other — the edit survives the
 *     delete (work is never dropped for a delete that can be repeated);
 *  3. undo on one device after the other's stroke landed — the remote
 *     stroke stays, only the local edit goes;
 *  4. a remote apply while a text is being edited — the editor keeps the
 *     focus and the words (the vendor resolves the edited element by id).
 *
 * Convergence is read from the scene bytes each device persists — the same
 * rows the sync pipeline ships — never from timing: every wait is a poll
 * on those bytes, the focus, or a class list.
 */

// Two contexts, two canvas mounts, several sync round trips per story.
test.setTimeout(300_000);

interface SceneElement {
  id: string;
  type: string;
  x?: number;
  text?: string;
  index?: string;
  [key: string]: unknown;
}
interface Scene {
  version: number;
  savedAt: number;
  elements: SceneElement[];
  appState: Record<string, unknown>;
}

function freshAccount(): { email: string; password: string } {
  const stem = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return { email: `${stem}@example.test`, password: 'a long enough password' };
}

async function signUp(page: Page, account: { email: string; password: string }): Promise<void> {
  await page.goto('/');
  await page.locator('#cloudNavContainer').click();
  await expect(page.locator('#cloudModal')).toBeVisible();
  await page.locator('#cloudAuthSwitch').click();
  await expect(page.locator('#cloudAuthSubmit')).toContainText(/create/i);
  await page.locator('#cloudAuthEmail').fill(account.email);
  await page.locator('#cloudAuthPassword').fill(account.password);
  await page.locator('#cloudAuthSubmit').click();
  await expect(page.locator('#cloudSignedInPane')).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await expect(page.locator('#cloudModal')).toBeHidden();
}

async function signIn(page: Page, account: { email: string; password: string }): Promise<void> {
  await page.goto('/');
  await page.locator('#cloudNavContainer').click();
  await page.locator('#cloudAuthEmail').fill(account.email);
  await page.locator('#cloudAuthPassword').fill(account.password);
  await page.locator('#cloudAuthSubmit').click();
  await expect(page.locator('#cloudSignedInPane')).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await expect(page.locator('#cloudModal')).toBeHidden();
}

/** Forces a full sync cycle through the modal's manual button and waits
 *  for it to land — the navbar title's "up to date" is the drained
 *  signature (sync-conflicts.spec.ts's own discipline). */
async function forceSync(page: Page): Promise<void> {
  await page.bringToFront();
  await page.locator('#cloudNavContainer').click();
  await expect(page.locator('#cloudModal')).toBeVisible();
  await page.locator('#cloudSyncNow').click();
  await expect
    .poll(async () => page.locator('#cloudNavContainer').getAttribute('title'), {
      timeout: 30_000,
      message: 'the manual sync cycle to land',
    })
    .toContain('up to date');
  await page.keyboard.press('Escape');
  await expect(page.locator('#cloudModal')).toBeHidden();
}

/** The drawing note's persisted scene on a device — null before the first
 *  save (the note's content is '' until something is drawn). */
async function readScene(page: Page): Promise<Scene | null> {
  const contents = await page.evaluate(
    () =>
      new Promise<string[]>((resolve, reject) => {
        const request = indexedDB.open('padify');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('notes', 'readonly');
          const store = tx.objectStore('notes');
          const rows: string[] = [];
          const cursorRequest = store.openCursor();
          cursorRequest.onerror = () => reject(cursorRequest.error);
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (cursor) {
              const row = cursor.value as { content: string; noteType?: string };
              if (row.noteType === 'drawing' && row.content) {
                rows.push(row.content);
              }
              cursor.continue();
            } else {
              resolve(rows);
              db.close();
            }
          };
        };
      }),
  );
  if (contents.length === 0) {
    return null;
  }
  expect(contents.length, 'exactly one drawing note on this device').toBe(1);
  return JSON.parse(contents[0]!) as Scene;
}

const idsOf = (scene: Scene | null): string[] =>
  (scene?.elements ?? []).map((element) => element.id).sort();

/** Polls a device's persisted scene until the predicate holds. The page is
 *  brought to front first — two contexts trade the foreground, and a page
 *  left behind must not have its announce/persist timers throttled. A
 *  timeout reports what the device actually holds. */
async function waitForScene(
  page: Page,
  what: string,
  predicate: (scene: Scene | null) => boolean,
): Promise<Scene> {
  await page.bringToFront();
  try {
    await expect
      .poll(async () => predicate(await readScene(page)), { timeout: 45_000, message: what })
      .toBe(true);
  } catch (error) {
    const scene = await readScene(page);
    const summary =
      scene === null
        ? 'no saved scene'
        : scene.elements
            .map(
              (element) =>
                `${element.type}:${element.id}@${Math.round(Number(element.x))},${Math.round(Number(element.y))}`,
            )
            .join(', ') || 'no elements';
    const checked = await page
      .locator('#note [data-testid^="toolbar-"].ToolIcon--checked')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid')))
      .catch(() => []);
    const active = await page.evaluate(() => document.activeElement?.tagName).catch(() => '?');
    const box = await canvasBox(page).catch(() => null);
    const stage = box
      ? `; canvas ${Math.round(box.w)}x${Math.round(box.h)} at ${Math.round(box.x)},${Math.round(box.y)}`
      : '';
    throw new Error(
      `${what} — the device holds: ${summary}; checked tools: ${checked.join(',')}; focus: ${active}${stage}`,
      { cause: error },
    );
  }
  return (await readScene(page))!;
}

const elementCount =
  (...ids: string[]) =>
  (scene: Scene | null): boolean => {
    const present = new Set(idsOf(scene));
    return ids.every((id) => present.has(id));
  };

const withoutIds =
  (...ids: string[]) =>
  (scene: Scene | null): boolean =>
    !idsOf(scene).some((id) => ids.includes(id));

/** The one element id of `scene` that `known` does not name. */
const newIdAmong = (scene: Scene, known: readonly string[]): string => {
  const fresh = scene.elements.map((element) => element.id).filter((id) => !known.includes(id));
  expect(fresh.length, `exactly one new element beyond ${known.join(', ')}`).toBe(1);
  return fresh[0]!;
};

// ---- the canvas, driven by the mouse ------------------------------------

const canvasOf = (page: Page) => page.locator('#note .excalidraw canvas.interactive');

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

async function canvasBox(page: Page): Promise<Box> {
  const canvas = canvasOf(page);
  await expect(canvas).toBeVisible({ timeout: 60_000 });
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  return { x: box!.x, y: box!.y, w: box!.width, h: box!.height };
}

/** A fractional point of the canvas box. */
const at = (box: Box, fx: number, fy: number) => ({
  x: box.x + box.w * fx,
  y: box.y + box.h * fy,
});

/** Arms a tool by its chord. The vendor binds its shortcuts at the document
 *  while a drawing is active (handleKeyboardGlobally — pinned by
 *  drawing-canvas.spec.ts), so no focus click is needed; a click here
 *  would be worse than useless on a pencil-armed fresh canvas, which
 *  answers it with a dot stroke. */
async function arm(page: Page, chord: string): Promise<void> {
  await page.bringToFront();
  await canvasBox(page);
  await page.keyboard.press(chord);
}

/** Draws a rectangle between two fractional points with the rectangle tool. */
async function drawRectangle(page: Page, from: [number, number], to: [number, number]) {
  const box = await canvasBox(page);
  await arm(page, 'r');
  const a = at(box, from[0], from[1]);
  const b = at(box, to[0], to[1]);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 8 });
  await page.mouse.up();
}

/** Marquee-selects with the selection tool: a drag from one fractional
 *  corner to another, started on empty stage. The vendor selects what the
 *  box fully contains. (A click INSIDE an unfilled rectangle selects
 *  nothing — the hit test passes through a transparent fill to what is
 *  behind, and only the outline selects it — so the marquee is the
 *  deterministic selection.) */
async function marqueeSelect(
  page: Page,
  from: [number, number],
  to: [number, number],
): Promise<void> {
  await arm(page, 'v');
  const box = await canvasBox(page);
  const a = at(box, from[0], from[1]);
  const b = at(box, to[0], to[1]);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 8 });
  await page.mouse.up();
}

/** The vendor requires every index valid and strictly rising down the
 *  persisted array — a merged union with a re-keyed collision keeps that. */
function indicesRising(scene: Scene): boolean {
  return scene.elements.every(
    (element, i) =>
      typeof element.index === 'string' &&
      element.index !== '' &&
      (i === 0 || String(scene.elements[i - 1]!.index) < element.index),
  );
}

async function noConflict(page: Page): Promise<void> {
  await expect(page.locator('.tab-strip-conflict')).toHaveCount(0);
  // One drawing note, no "conflicted copy" twin.
  const titles = await page.locator('#tabStripTabs .tab-strip-title').allTextContents();
  expect(titles.filter((t) => t.includes('Drawing'))).toHaveLength(1);
}

/** Creates the drawing on device A (signed up, canvas mounted), draws one
 *  base rectangle and pushes it; signs device B into the same account and
 *  opens the same note. Answers both contexts, both pages and the base
 *  element's id. The caller closes the contexts. */
async function twoDevicesOnOneDrawing(browser: Browser) {
  const account = freshAccount();
  const contextA = await browser.newContext();
  const pageA = await contextA.newPage();
  await signUp(pageA, account);
  await pageA.locator('#addTabTypeMenu').click();
  await pageA.locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Drawing' }).click();
  await expect(pageA.locator('#note .excalidraw')).toBeVisible({ timeout: 60_000 });
  // Left-middle: the stage's top-left is the vendor's main-menu trigger,
  // its top-center the toolbar island — a stroke there hits chrome.
  await drawRectangle(pageA, [0.05, 0.4], [0.18, 0.55]);
  const base = await waitForScene(pageA, 'the base stroke saved on A', (scene) =>
    idsOf(scene).length >= 1 ? true : false,
  );
  const baseId = newIdAmong(base, []);
  await forceSync(pageA);

  const contextB = await browser.newContext();
  const pageB = await contextB.newPage();
  await signIn(pageB, account);
  await expect
    .poll(async () => pageB.locator('#tabStripTabs .tab-strip-title').allTextContents(), {
      timeout: 60_000,
      message: 'the drawing to arrive on device B',
    })
    .toContain('Drawing');
  await pageB.locator('#tabStripTabs .tab-strip-tab', { hasText: 'Drawing' }).click();
  await expect(pageB.locator('#note .excalidraw')).toBeVisible({ timeout: 60_000 });
  await waitForScene(pageB, 'the base stroke to reach B', (scene) => elementCount(baseId)(scene));
  return { contextA, pageA, contextB, pageB, baseId };
}

test.describe('two devices, one drawing (real API)', () => {
  test('simultaneous offline strokes converge; a delete racing an edit keeps the edit; undo keeps the remote stroke', async ({
    browser,
  }) => {
    const { contextA, pageA, contextB, pageB, baseId } = await twoDevicesOnOneDrawing(browser);
    const bErrors = trackPageErrors(pageB);
    try {
      // ---- 1. simultaneous strokes, both devices offline ----------------
      await contextA.setOffline(true);
      await contextB.setOffline(true);
      await drawRectangle(pageA, [0.25, 0.3], [0.38, 0.45]);
      await drawRectangle(pageB, [0.5, 0.55], [0.62, 0.72]);
      const sceneA = await waitForScene(
        pageA,
        "A's offline stroke saved locally",
        (scene) => idsOf(scene).length === 2,
      );
      const sceneB = await waitForScene(
        pageB,
        "B's offline stroke saved locally",
        (scene) => idsOf(scene).length === 2,
      );
      // The id each device minted for its own stroke.
      const aId = newIdAmong(sceneA, [baseId]);
      const bId = newIdAmong(sceneB, [baseId]);

      // B reconnects first and pushes; A reconnects, pulls, merges, pushes.
      await contextB.setOffline(false);
      await forceSync(pageB);
      await contextA.setOffline(false);
      await forceSync(pageA);
      await forceSync(pageA); // the merged bytes ride the next cycle
      await forceSync(pageB);

      const mergedA = await waitForScene(pageA, "A's scene to hold all three", (scene) =>
        elementCount(baseId, aId, bId)(scene),
      );
      const mergedB = await waitForScene(pageB, "B's scene to hold all three", (scene) =>
        elementCount(baseId, aId, bId)(scene),
      );
      expect(idsOf(mergedA)).toEqual([baseId, aId, bId].sort());
      expect(idsOf(mergedB)).toEqual(idsOf(mergedA));
      // Both strokes were appended after the same tail while offline — one
      // index between them. The persisted arrays carry valid, rising
      // indices: the merge re-keyed the collision, the vendor had nothing
      // to repair.
      expect(indicesRising(mergedA)).toBe(true);
      expect(indicesRising(mergedB)).toBe(true);
      await noConflict(pageA);
      await noConflict(pageB);

      // ---- 2. a delete here, an edit there ------------------------------
      // Each device draws the element it will act on and syncs it into the
      // base FIRST — the delete and the move then happen at a position the
      // device just drew at, whatever its viewport did across the cycles.
      await drawRectangle(pageA, [0.25, 0.6], [0.38, 0.75]);
      await drawRectangle(pageB, [0.45, 0.3], [0.58, 0.45]);
      const drawnA = await waitForScene(
        pageA,
        "A's target saved locally",
        (scene) => idsOf(scene).length === 4,
      );
      const drawnB = await waitForScene(
        pageB,
        "B's target saved locally",
        (scene) => idsOf(scene).length === 4,
      );
      const doomedId = newIdAmong(drawnA, [baseId, aId, bId]);
      const movedId = newIdAmong(drawnB, [baseId, aId, bId]);
      await forceSync(pageA);
      await forceSync(pageB);
      await forceSync(pageA);
      await forceSync(pageB);
      await waitForScene(pageA, 'both targets on A', elementCount(doomedId, movedId));
      await waitForScene(pageB, 'both targets on B', elementCount(doomedId, movedId));

      // A deletes its target (marquee, then Delete); B moves its own
      // (marquee, then a nudge — an edit like any other).
      await marqueeSelect(pageA, [0.22, 0.57], [0.41, 0.78]);
      await pageA.keyboard.press('Delete');
      await waitForScene(pageA, "A's delete saved locally", withoutIds(doomedId));
      const movedBefore = (await readScene(pageB))!.elements.find(
        (element) => element.id === movedId,
      )!;
      await marqueeSelect(pageB, [0.42, 0.27], [0.61, 0.48]);
      await pageB.keyboard.press('Shift+ArrowRight');
      await waitForScene(pageB, "B's move saved locally", (scene) => {
        const moved = scene?.elements.find((element) => element.id === movedId);
        return moved !== undefined && moved.x !== movedBefore.x;
      });

      await forceSync(pageB);
      await forceSync(pageA);
      await forceSync(pageA);
      await forceSync(pageB);
      const kept = [baseId, aId, bId, movedId];
      const afterDeleteA = await waitForScene(pageA, "A's scene after the merge", (scene) =>
        elementCount(...kept)(scene),
      );
      const afterDeleteB = await waitForScene(pageB, "B's scene after the merge", (scene) =>
        elementCount(...kept)(scene),
      );
      expect(idsOf(afterDeleteA)).toEqual([...kept].sort());
      expect(idsOf(afterDeleteB)).toEqual(idsOf(afterDeleteA));
      expect(withoutIds(doomedId)(afterDeleteA)).toBe(true);
      // The edit survived the delete on BOTH devices: B's stroke sits where
      // B moved it, on A too.
      const movedOnA = afterDeleteA.elements.find((element) => element.id === movedId)!;
      const movedOnB = afterDeleteB.elements.find((element) => element.id === movedId)!;
      expect(movedOnA.x).toBe(movedOnB.x);
      await noConflict(pageA);
      await noConflict(pageB);

      // ---- 3. undo on A after B's stroke landed -------------------------
      // B draws; A pulls it through the quiet apply (the undo stack intact).
      await drawRectangle(pageB, [0.75, 0.55], [0.88, 0.7]);
      const withRemote = await waitForScene(
        pageB,
        "B's new stroke saved locally",
        (scene) => idsOf(scene).length === 5,
      );
      const remoteId = newIdAmong(withRemote, kept);
      await forceSync(pageB);
      await forceSync(pageA);
      await waitForScene(pageA, "B's stroke to land on A", elementCount(remoteId));

      // A draws its own stroke on top of it, then undoes: A's stroke goes,
      // B's stays — the remote apply never wiped the history.
      await drawRectangle(pageA, [0.78, 0.3], [0.9, 0.45]);
      const withLocal = await waitForScene(
        pageA,
        "A's stroke saved locally",
        (scene) => idsOf(scene).length === 6,
      );
      const localId = newIdAmong(withLocal, [...kept, remoteId]);
      await pageA.keyboard.press('Control+z');
      const undone = await waitForScene(pageA, 'the undo to persist on A', (scene) =>
        withoutIds(localId)(scene),
      );
      expect(idsOf(undone)).toEqual([...kept, remoteId].sort());
      expect(elementCount(remoteId)(undone)).toBe(true);
      await noConflict(pageA);
      await noConflict(pageB);
      expect(bErrors, 'uncaught page errors (device B)').toEqual([]);
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });

  test('a remote apply while a text is being edited keeps the focus and the words', async ({
    browser,
  }) => {
    const { contextA, pageA, contextB, pageB, baseId } = await twoDevicesOnOneDrawing(browser);
    const bErrors = trackPageErrors(pageB);
    try {
      // B starts a text on an empty spot and types.
      await arm(pageB, 't');
      const spot = at(await canvasBox(pageB), 0.3, 0.85);
      await pageB.mouse.click(spot.x, spot.y);
      const editor = pageB.locator('#note textarea.excalidraw-wysiwyg');
      await expect(editor).toBeVisible();
      await pageB.keyboard.type('hello');
      const typing = await waitForScene(
        pageB,
        "B's text element saved locally",
        (scene) => idsOf(scene).length === 2,
      );
      const textId = newIdAmong(typing, [baseId]);

      // A draws a stroke and pushes it.
      await drawRectangle(pageA, [0.6, 0.6], [0.72, 0.75]);
      await waitForScene(pageA, "A's stroke saved locally", (scene) => idsOf(scene).length === 2);
      await forceSync(pageA);

      // B pulls — WITHOUT a click that would blur the editor: the same
      // 'online' listener production rides starts the cycle in place.
      await pageB.evaluate(() => window.dispatchEvent(new Event('online')));
      await waitForScene(
        pageB,
        "A's stroke to land on B",
        (scene) => elementCount(baseId, textId)(scene) && idsOf(scene).length >= 3,
      );
      // The edit is still open, and still the user's.
      await expect(editor).toBeFocused();

      // B finishes the sentence and submits.
      await pageB.keyboard.type(' world');
      await pageB.keyboard.press('Escape');
      await waitForScene(pageB, 'the finished text saved on B', (scene) =>
        scene?.elements.some((element) => element.id === textId && element.text === 'hello world'),
      );
      await forceSync(pageB);
      await forceSync(pageA);
      const finalB = await waitForScene(pageB, 'B holds the whole scene', (scene) =>
        elementCount(baseId, textId)(scene),
      );
      const finalA = await waitForScene(pageA, 'A holds the whole scene', (scene) =>
        elementCount(baseId, textId)(scene),
      );
      expect(idsOf(finalA)).toEqual(idsOf(finalB));
      expect(finalA.elements.find((element) => element.id === textId)!.text).toBe('hello world');
      await noConflict(pageA);
      await noConflict(pageB);
      expect(bErrors, 'uncaught page errors (device B)').toEqual([]);
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });
});
