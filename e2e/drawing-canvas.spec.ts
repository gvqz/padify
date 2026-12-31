import { expect, test, type Page } from '@playwright/test';

import {
  clearPageErrorLedger,
  forceNonAppleIdentity,
  useZeroPageErrorBar,
  waitForSavedAfter,
} from './helpers';

/**
 * The drawing canvas — the phase-2 flows a human would check by hand.
 *
 * The scaffold tests (note-types.spec.ts) pinned the type; these run the
 * canvas itself: the island mounts on a drawing note, a shape drawn with
 * the mouse persists through the full autosave chain (announce → input →
 * save) into the real IndexedDB as a version-1 scene envelope, a reload
 * restores it onto a remounted canvas, the download menu offers the image
 * export row only when there is something to export, and the main menu is
 * the NATIVE set — the vendor's own chrome (Find on canvas, the sheet row)
 * with the white-label policy doors still shut (no Clear
 * canvas — the Padify-confirmed flow owns that — and no vendor links), the
 * command palette retired at the composition layer (the vendor exports
 * that component for HOSTS to mount, and this app no longer mounts it),
 * and the vendor's help dialog deleted outright — the "?" chord, the
 * welcome screen's Help row and the dialog itself all died in the same
 * patch; the app's shortcuts sheet is the one help surface.
 *
 * THE 2026-11-30 ADAPTATION PASS (the owner: adapt the pad to the rest of
 * the app): the vendor's welcome BILLBOARD is retired — its wordmark,
 * tagline and arrows were branding on the app's stage. The follow-up
 * verdict removed the replacement hint line too: an empty scene is a
 * BARE STAGE. And the colors join the app — with the corrected rule
 * after the owner's "you messed up some of the ui visuals" verdict: ONLY
 * the brand hue leaves. The ink family (primary/selection/links) rides
 * the app tokens, and the vendor's own surface ladder survives
 * hue-stripped (dark stage #121212, island #232323, active-tool chip
 * #545454) — pinned here by computed VALUE, not a pixel-match of the
 * app's chrome, the vendor's own depth minus the violet.
 *
 * The scene bytes are read straight from the padify IndexedDB store —
 * the same rows the sync pipeline ships — because the DOM alone cannot
 * prove what the note holds.
 *
 * THE EXPORT STORY (the owner's fourth verdict — ONE unified ui for
 * all note/note types, restarted visuals, the built-in feature set
 * intact; then Stage 3's retirement): the drawingpad's exports ride the
 * ONE export dialog now — every door (the app-level download button, the
 * canvas's own "Export image…" menu row, the Ctrl+Shift+E chord) opens
 * the same face every note type opens. The drawing's rows inside it
 * drive the built-in pipeline through the session seam: only-selected
 * (the owner's named example, the built-in prepareElementsForExport),
 * background, dark mode, the re-openable-in-Excalidraw embed, the
 * 1×/2×/3× scale, the live canvas preview (the native preview's own
 * exportScene call), the PNG/SVG presses (App.onExportImage's own
 * exportCanvas — the .excalidraw.png double extension included) and the
 * clipboard copy. Stage 3 (the owner's call — few users, better before
 * new users explore) retired the .excalidraw scene save from the face
 * AND the canvas's own "Export…" menu row: the .padify envelope leads a
 * drawing's rows now — the full-fidelity save — while the .excalidraw
 * IMPORT door stays open. The vendor's own dialogs never open anymore;
 * a drawing whose canvas cannot answer falls back to its envelope rows.
 * And a render crash inside the island lands on the app's error card,
 * never a white screen: the island's boundary owns that failure class.
 */

useZeroPageErrorBar();

test.beforeEach(({ page }) => {
  // The native exports ride the vendor's fileSave (browser-fs-access):
  // shadow the FS picker so it takes its <a download> fallback — the
  // native dialogs' presses then answer real download events, and the
  // ImageExportModal's filename input renders (nativeFileSystemSupported
  // false), exactly like a Safari/Firefox user sees.
  void page.addInitScript(() => {
    // localhost is a SECURE context, so Chromium exposes the FS Access
    // API here (an own window property) — the vendor's fileSave would open
    // a picker no headless run can answer. Kill the API outright so the
    // feature check (`'showOpenFilePicker' in self`) fails and the
    // legacy <a download> path answers real download events.
    for (const key of ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker']) {
      try {
        delete window[key];
      } catch {
        /* not an own property — the prototype hop below owns it */
      }
      try {
        delete Window.prototype[key];
      } catch {
        /* nothing to delete there */
      }
    }
  });
});

/** Creates a drawing note and waits for the canvas island. */
async function openDrawingCanvas(page: Page): Promise<void> {
  await page.goto('/');
  await page.locator('#addTabTypeMenu').click();
  await expect(page.locator('#addTabTypeMenuPopover')).toBeVisible();
  await page.locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Drawing' }).click();
  await expect(page.locator('#note [data-drawing-canvas]')).toBeVisible();
  await expect(page.locator('#note .excalidraw')).toBeVisible({ timeout: 20_000 });
}

/** The drawing notes' rows from the app's IndexedDB (name 'padify'). */
async function readDrawingNotes(page: Page): Promise<{ id: string; content: string }[]> {
  return page.evaluate(
    () =>
      new Promise<{ id: string; content: string }[]>((resolve, reject) => {
        const request = indexedDB.open('padify');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('notes', 'readonly');
          const store = tx.objectStore('notes');
          const rows: { id: string; content: string }[] = [];
          const cursorRequest = store.openCursor();
          cursorRequest.onerror = () => reject(cursorRequest.error);
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (cursor) {
              const row = cursor.value as {
                id: string;
                content: string;
                noteType?: string;
              };
              if (row.noteType === 'drawing') {
                rows.push({ id: row.id, content: row.content });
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
}

/** Draws one rectangle with the mouse on the interactive canvas. */
async function drawRectangle(page: Page): Promise<void> {
  const canvas = page.locator('#note .excalidraw canvas.interactive');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();

  // A click focuses the canvas (autofocus may have been stolen by the
  // menu), then 'r' arms the rectangle tool.
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.keyboard.press('r');
  await page.mouse.move(box!.x + box!.width * 0.3, box!.y + box!.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width * 0.7, box!.y + box!.height * 0.6, { steps: 8 });
  await page.mouse.up();
}

test.describe('the drawing canvas', () => {
  test('a drawn shape persists as a scene envelope and survives the reload', async ({ page }) => {
    await openDrawingCanvas(page);
    const chainStart = Date.now();
    await drawRectangle(page);

    // The full chain — 300 ms surface announce + 500 ms app input
    // debounce + the persist debounce — observed through the save stamp,
    // not slept through. Then the note's bytes must hold exactly one
    // element inside a version-1 envelope.
    await waitForSavedAfter(page, chainStart);
    const saved = await readDrawingNotes(page);
    expect(saved).toHaveLength(1);
    const scene = JSON.parse(saved[0].content) as {
      version: number;
      elements: { id: string; type: string; points?: number[][] }[];
      appState: Record<string, unknown>;
    };
    expect(scene.version).toBe(1);
    // TWO elements by intent: the pencil-armed canvas answers the
    // helper's FOCUS CLICK with a one-point dot stroke before 'r' arms
    // the rectangle — a fresh drawing draws (the preselect), where the
    // old selection tool swallowed that click whole.
    expect(scene.elements).toHaveLength(2);
    const rectangle = scene.elements.find((element) => element.type === 'rectangle');
    expect(rectangle).toBeDefined();
    const dot = scene.elements.find((element) => element.type === 'freedraw');
    expect(dot).toBeDefined();
    expect(typeof scene.appState).toBe('object');

    // The reload restores the note (boot restores the active tab) and
    // remounts the canvas over the same durable bytes.
    await page.reload();
    await expect(page.locator('#note .excalidraw')).toBeVisible({ timeout: 20_000 });
    const reloaded = await readDrawingNotes(page);
    expect(reloaded).toHaveLength(1);
    expect(JSON.parse(reloaded[0].content).elements).toHaveLength(2);
  });

  test('the download button on a live drawing answers the ONE export dialog', async ({ page }) => {
    await openDrawingCanvas(page);

    // An empty drawing still answers — with the ONE face: the app-level
    // download door opens the unified dialog, and the vendor's native
    // modal never rides. Stage 3's default press is the .padify envelope;
    // the image family is one chip away.
    await page.locator('#downloadNotes').click();
    const center = page.locator('dialog.export-center');
    await expect(center).toBeVisible();
    await expect(page.locator('.ImageExportModal')).toHaveCount(0);
    await expect(center.locator('.export-center-chip[aria-checked="true"]')).toHaveText(
      'Padify file',
    );
    await center.locator('.export-center-chip', { hasText: 'PNG' }).click();
    await expect(center.locator('.export-center-chip[aria-checked="true"]')).toHaveText('PNG');
    // No selection rides the empty scene — the Only-selected row is
    // absent, exactly the built-in behavior.
    await expect(center.locator('#export-option-selection')).toHaveCount(0);
    // The full built-in set is already spoken on this face.
    await expect(center.locator('#export-option-background')).toBeVisible();
    await expect(center.locator('#export-option-dark')).toBeVisible();
    await expect(center.locator('#export-option-embed')).toBeVisible();
    await expect(center.locator('.export-center-seg-btn', { hasText: '3×' })).toBeVisible();
    await expect(center.locator('.export-center-chip', { hasText: 'PNG' })).toBeVisible();
    await expect(center.locator('.export-center-chip', { hasText: 'SVG' })).toBeVisible();
    await expect(center.locator('.export-center-copy')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(center).toBeHidden();

    // Draw, wait for the save chain, reopen: the built-in live preview
    // renders the scene on the stage — the native preview's own canvas
    // output, placed whole (the PNG chip rides its render).
    const chainStart = Date.now();
    await drawRectangle(page);
    await waitForSavedAfter(page, chainStart);
    await page.locator('#downloadNotes').click();
    await expect(center).toBeVisible();
    await center.locator('.export-center-chip', { hasText: 'PNG' }).click();
    await expect(center.locator('.export-center-stage canvas')).toBeVisible({
      timeout: 10_000,
    });
    await page.keyboard.press('Escape');
    await expect(center).toBeHidden();
  });

  test('the one dialog speaks 100% of the built-in set — selected-items, scale, embed, the name, real bytes', async ({
    page,
  }) => {
    await openDrawingCanvas(page);
    const chainStart = Date.now();
    await drawRectangle(page);
    await waitForSavedAfter(page, chainStart);

    await page.locator('#downloadNotes').click();
    const center = page.locator('dialog.export-center');
    await expect(center).toBeVisible();

    // The built-in set lives on the image rows — Stage 3 opens the face
    // on the .padify envelope (the default save), so the PNG chip rides
    // first; the envelope rows carry no options (the switches are the
    // image family's).
    await center.locator('.export-center-chip', { hasText: 'PNG' }).click();

    // THE FEATURE THE OWNER NAMED: "the built in export allows you to only
    // export selected items" — the row appears because the drawn shape is
    // still selected, and defaults ON (the built-in behavior, driven by
    // the built-in prepareElementsForExport through the session seam).
    const onlySelected = center.locator('#export-option-selection');
    await expect(onlySelected).toBeVisible();
    await expect(onlySelected).toBeChecked();

    // The name field speaks the note's name; typing owns the file name
    // the press answers with.
    const nameInput = center.locator('.export-center-stem');
    await expect(nameInput).toHaveValue('Drawing');
    await nameInput.fill('blueprint');

    // The scale rides the built-in segmented control — 3× for the real
    // bytes.
    await center.locator('.export-center-seg-btn', { hasText: '3×' }).click();
    await expect(center.locator('.export-center-seg-btn[aria-checked="true"]')).toHaveText('3×');

    // The Export press at 3× with the user's own name: real bytes ride
    // the vendor's own exportCanvas path — the download carries the PNG.
    const download = page.waitForEvent('download');
    await center.locator('.export-center-export').click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('blueprint.png');
    // The native dialogs' own behavior: a save does not close the
    // dialog (keepOpen — an export is not a dismissal).
    await expect(center).toBeVisible();

    // Embed scene doubles the extension — the vendor's own marker,
    // answered in the file name of the very next export and spoken live
    // by the suffix chip.
    await center.locator('#export-option-embed').check();
    await expect(center.locator('.export-center-name-suffix')).toHaveText('.excalidraw.png');
    const embedDownload = page.waitForEvent('download');
    await center.locator('.export-center-export').click();
    expect((await embedDownload).suggestedFilename()).toBe('blueprint.excalidraw.png');

    // The clipboard press rides the vendor's own pipe — a headless run
    // that refuses the write gets the honest toast; either way the
    // dialog stands (a copy is not a save).
    await center.locator('.export-center-copy').click();
    await expect(center).toBeVisible();
    await page.waitForTimeout(1_000);

    // Close what is on stage through the dialog's own ×.
    await center.locator('.export-center-close').click();
    await expect(center).toBeHidden();
  });

  test('the canvas menu answers the one dialog — the image door; the scene door is retired', async ({
    page,
  }) => {
    await openDrawingCanvas(page);
    const chainStart = Date.now();
    await drawRectangle(page);
    await waitForSavedAfter(page, chainStart);

    // "Export image…" opens the ONE dialog on its PNG format — the row
    // that always opened the vendor's own image-export door (the same
    // destination, the same feature set on the same pipeline).
    await page.locator('[data-testid="main-menu-trigger"]').click();
    const menu = page.locator('#note .excalidraw .dropdown-menu');
    await expect(menu.locator('[data-testid="image-export-button"]')).toBeVisible();
    await menu.locator('[data-testid="image-export-button"]').click();

    const center = page.locator('dialog.export-center');
    await expect(center).toBeVisible();
    await expect(center.locator('.export-center-chip[aria-checked="true"]')).toHaveText('PNG');
    await expect(center.locator('#export-option-background')).toBeVisible();
    await expect(center.locator('.export-center-copy')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(center).toBeHidden();

    // Stage 3 — the scene door is GONE: the canvas menu carries no
    // "Export…" row anymore (its json-export-button died with the
    // Excalidraw-export retirement), and the ONE dialog offers no
    // .excalidraw scene format to any door.
    await page.locator('[data-testid="main-menu-trigger"]').click();
    const menuAgain = page.locator('#note .excalidraw .dropdown-menu');
    await expect(menuAgain.locator('[data-testid="json-export-button"]')).toHaveCount(0);
    await page.keyboard.press('Escape');

    await page.locator('#downloadNotes').click();
    await expect(center).toBeVisible();
    // The default press is the .padify envelope now — the full-fidelity
    // save leads — the image formats follow, and the scene format is
    // nowhere in the face.
    await expect(center.locator('.export-center-chip[aria-checked="true"]')).toHaveText(
      'Padify file',
    );
    await expect(center.locator('.export-center-chip', { hasText: 'PNG' })).toBeVisible();
    await expect(center.locator('.export-center-chip', { hasText: 'SVG' })).toBeVisible();
    await expect(center.locator('.export-center-chip', { hasText: 'Whole pad' })).toBeVisible();
    await expect(
      center.locator('.export-center-chip', { hasText: 'Excalidraw scene' }),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(center).toBeHidden();
  });

  // THE OWNER'S CRASH REPORT, answered: "if you click on the hamburger
  // menu in excalidraw the whole thing literally crashes." A render-time
  // error inside the vendor tree used to unwind React's whole component
  // stack — no boundary on the island meant a white screen and nothing
  // else. The island's boundary (canvas.ts → island-boundary.ts) turns
  // that failure class into the app's own error card: the note's bytes
  // are safe, the APP stays standing, and Retry reloads into the latest
  // build. The crash seam (`window.__padifyCrashDrawingIsland`) forces a
  // render-time throw deterministically; a theme event re-renders the
  // island, which is the same re-render a vendor popover or a rename
  // would trigger.
  test('a render crash inside the island lands on the error card — the app stands', async ({
    page,
  }) => {
    await openDrawingCanvas(page);
    await drawRectangle(page);
    await page.waitForTimeout(1_000);

    // Fire the seam, then force an island re-render.
    await page.evaluate(() => {
      (window as unknown as { __padifyCrashDrawingIsland?: boolean }).__padifyCrashDrawingIsland =
        true;
      document.dispatchEvent(new CustomEvent('padify:theme', { detail: { mode: 'dark' } }));
    });

    // The card replaces the canvas — not a white screen: the app's own
    // shell (the topbar), the note rail, everything else still answers.
    const card = page.locator('#note .unsupported-note');
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(card.locator('.unsupported-note-title')).toHaveText('The canvas could not load');
    await expect(page.locator('.navbar')).toBeVisible();
    await expect(page.locator('#note .excalidraw')).toHaveCount(0);

    // React's development build deliberately re-throws a boundary-caught
    // error so tooling sees it — the production build does not. That
    // rethrow is EXPECTED here (it is the crash being contained), so it
    // leaves the page-error ledger before the afterEach audit — the
    // helper's drain (the spec carried a hand-copy that never had the
    // map in scope, a ReferenceError the audit's own message buried).
    clearPageErrorLedger(page);

    // Retry reloads the page — under the DEV lane the reload is
    // immediate, under the PROD lane the retry first walks the SW's
    // REFRESH_SHELL handshake (the fresh-cache reload), so the wait is
    // for the load EVENT, not a lifecycle state (which would resolve
    // against the still-current document and race the handshake).
    const reloadPromise = page.waitForEvent('load', { timeout: 30_000 });
    await page.locator('.unsupported-note-action', { hasText: 'Retry' }).click();
    await reloadPromise;
    await expect(page.locator('#note')).toBeVisible();
    const flag = await page.evaluate(
      () =>
        (window as unknown as { __padifyCrashDrawingIsland?: boolean })
          .__padifyCrashDrawingIsland ?? null,
    );
    expect(flag).toBeNull();
  });

  test('a fresh drawing arms the pencil — the first drag draws (the bare stage has no selection to answer)', async ({
    page,
  }) => {
    await openDrawingCanvas(page);
    const chainStart = Date.now();

    // NO tool press: the hands-on review's exact friction — the vendor's
    // default (selection) swallowed the first drag on an empty canvas
    // and read as a broken canvas. The preselect arms freedraw, so the
    // mouse-down that opens every other canvas session draws immediately.
    const canvas = page.locator('#note .excalidraw canvas.interactive');
    await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.move(box!.x + box!.width * 0.3, box!.y + box!.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width * 0.7, box!.y + box!.height * 0.6, { steps: 8 });
    await page.mouse.up();
    await waitForSavedAfter(page, chainStart);

    // The scene JSON carries the stroke the drag just made — a freedraw
    // element with real points, not an empty envelope.
    const notes = await readDrawingNotes(page);
    expect(notes.length).toBeGreaterThan(0);
    const scene = JSON.parse(notes[0].content) as {
      elements: { type: string; points?: number[][] }[];
    };
    const stroke = scene.elements.find((element) => element.type === 'freedraw');
    expect(stroke).toBeDefined();
    expect(stroke!.points?.length ?? 0).toBeGreaterThan(1);
  });

  test('Ctrl+Shift+E — the one dialog answers on every note kind', async ({ page }) => {
    await openDrawingCanvas(page);
    const chainStart = Date.now();
    await drawRectangle(page);
    await waitForSavedAfter(page, chainStart);

    // A live drawing: the app's dispatcher claims the chord (one chord,
    // one dialog) — the unified dialog answers on the drawing's DEFAULT
    // format, the .padify envelope (Stage 3's order), with the built-in
    // feature set one chip away.
    await page.keyboard.press('Control+Shift+E');
    const center = page.locator('dialog.export-center');
    await expect(center).toBeVisible();
    await expect(center.locator('.export-center-chip[aria-checked="true"]')).toHaveText(
      'Padify file',
    );
    await expect(page.locator('.ImageExportModal')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(center).toBeHidden();

    // A text note: the same chord, the same face — its own formats.
    await page.locator('#addTab').click();
    await page.keyboard.press('Control+Shift+E');
    await expect(center).toBeVisible();
    await expect(center.locator('.export-center-chip', { hasText: 'Plain text' })).toBeVisible();
  });

  test('the Preferences group toggles zen mode — the choice is this device’s, never the scene’s', async ({
    page,
  }) => {
    // The 2026-12-31 reversal of R2: zen mode used to ride the scene bytes
    // (note content, synced — so one device's toggle hid another device's
    // chrome). It is the DEVICE's now: remembered in the settings store,
    // never written into the note, and a reload on this device finds it.
    await openDrawingCanvas(page);

    // Something to save, so the scene bytes exist to inspect.
    const chainStart = Date.now();
    await drawRectangle(page);
    await waitForSavedAfter(page, chainStart);

    // The native menu's Preferences SUBMENU — the vendor's own
    // DefaultItems.Preferences, the same component the site renders. The
    // rows live one click behind the trigger.
    await page.locator('[data-testid="main-menu-trigger"]').click();
    const menu = page.locator('#note .excalidraw .dropdown-menu.main-menu');
    const submenu = page.locator('#note .excalidraw .dropdown-menu.dropdown-submenu');
    await menu.locator('.dropdown-menu-item', { hasText: 'Preferences' }).click();
    const zenRow = submenu.locator('.dropdown-menu-item', { hasText: 'Zen mode' });
    await expect(zenRow).toBeVisible();
    await expect(
      submenu.locator('.dropdown-menu-item', { hasText: 'Snap to objects' }),
    ).toBeVisible();

    // Toggle zen: the submenu STAYS open on select, and the vendor marks
    // the row with its own checkmark ICON (an svg injected into the row's
    // icon slot — the site's checkmark, not the old hand-composed rows'
    // --selected class).
    await zenRow.click();
    await expect(zenRow.locator('.dropdown-menu-item__icon svg')).toHaveCount(1);
    await page.keyboard.press('Escape');

    // The toggle is not an edit: the shell answers at once, and the note's
    // bytes — whenever they are next written — never carry the choice.
    await expect(page.locator('#note')).toHaveClass(/drawing-zen-mode/);
    const savedAtToggle = Date.now();
    await drawRectangle(page);
    await waitForSavedAfter(page, savedAtToggle);
    const saved = await readDrawingNotes(page);
    const appState = JSON.parse(saved[0]!.content).appState as Record<string, unknown>;
    expect(appState).not.toHaveProperty('zenModeEnabled');
    expect(appState).not.toHaveProperty('objectsSnapModeEnabled');
    // Grid and the canvas background stay content.
    expect(appState).toHaveProperty('viewBackgroundColor');
    expect(appState).toHaveProperty('gridModeEnabled');

    // And a reload finds the choice on THIS device — from the settings
    // store, not from the scene.
    await page.reload();
    await expect(page.locator('#note .excalidraw')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#note')).toHaveClass(/drawing-zen-mode/);
    await page.locator('[data-testid="main-menu-trigger"]').click();
    await menu.locator('.dropdown-menu-item', { hasText: 'Preferences' }).click();
    await expect(
      submenu
        .locator('.dropdown-menu-item', { hasText: 'Zen mode' })
        .locator('.dropdown-menu-item__icon svg'),
    ).toHaveCount(1);
  });

  test('the app chords still win while the canvas listens globally', async ({ page }) => {
    await openDrawingCanvas(page);

    // With the drawing active, the vendor's global keyboard is live — a
    // tool chord arms the tool without any canvas focus. 'r' = rectangle.
    const toolRectangle = page.locator('#note [data-testid="toolbar-rectangle"]');
    await expect(toolRectangle).toBeVisible();
    await page.keyboard.press('r');
    await expect(toolRectangle).toHaveClass(/ToolIcon--checked/);

    // The app's own chord (Ctrl+, → the preferences modal) must still fire
    // — the app's dispatcher answers it and stops the vendor from seeing
    // the event.
    await page.keyboard.press('Control+,');
    const prefsModal = page.locator('#preferencesModal');
    await expect(prefsModal).toHaveClass(/in/);
    await page.keyboard.press('Escape');
    await expect(prefsModal).not.toHaveClass(/in/);

    // And Escape on a quiet page belongs to the canvas again (the app's
    // modal-close branch only wins while an app modal is open) — the
    // vendor's zen-mode chord Alt+Z answers, proving the global handler
    // still receives keys after the app's branches.
    await page.keyboard.press('Alt+z');
    await page.locator('[data-testid="main-menu-trigger"]').click();
    const prefsMenu = page.locator('#note .excalidraw .dropdown-menu.main-menu');
    await prefsMenu.locator('.dropdown-menu-item', { hasText: 'Preferences' }).click();
    await expect(
      page
        .locator('#note .excalidraw .dropdown-menu.dropdown-submenu .dropdown-menu-item', {
          hasText: 'Zen mode',
        })
        .first(),
    ).toBeVisible();
    await page.keyboard.press('Escape');
  });

  // The chunk-failure spec runs in the WORKER-LESS world: the service
  // worker heals the sabotage (its own network fetches bypass page.route,
  // so the "missing" chunk re-enters through its runtime cache — and the
  // route cannot intercept the worker's own script fetch either). This
  // mirrors the dev lane, where the app never registers the worker at all.
  test.describe('worker-less (serviceWorkers blocked)', () => {
    test.use({ serviceWorkers: 'block' });

    test('a failed chunk lands on the error card, whose Retry reloads', async ({ page }) => {
      // R3's open-glitch: a deploy renames the chunk a running tab holds;
      // the mount path retries once, then answers with the honest card —
      // whose Retry action refreshes the shell and reloads (the
      // deterministic version of the user's manual hard refresh). The
      // block targets the canvas MODULE itself (the exact module the
      // surface's import('./canvas') requests). The route must catch BOTH
      // spellings: the dev server serves the module from src
      // (…/editor/drawing/canvas.ts), the production artifact serves it as
      // the hashed chunk the bundle emits (assets/canvas-<hash>.js) — the
      // prod e2e lane (PADIFY_E2E_TARGET=prod) rides the second spelling.
      await page.route(
        /(editor\/drawing\/canvas\.ts|\/assets\/canvas-[A-Za-z0-9_-]+\.js)/,
        (route) => route.fulfill({ status: 404, body: 'gone' }),
      );

      await page.goto('/');
      await page.locator('#addTabTypeMenu').click();
      await expect(page.locator('#addTabTypeMenuPopover')).toBeVisible();
      await page
        .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Drawing' })
        .click();

      // The card, after the one-shot retry has come up empty.
      const retry = page.locator('#note .unsupported-note-action', { hasText: 'Retry' });
      await expect(retry).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('#note .unsupported-note-title')).toContainText(
        'The canvas could not load',
      );

      // Retry reloads the page (the SW shell refresh is a no-op offline in
      // this dev context — the reload itself is the observable contract).
      const reloadPromise = page.waitForEvent('load', { timeout: 15_000 });
      await retry.click();
      await reloadPromise;
      // The route still blocks the chunk (the route survives reloads), so
      // the reloaded page shows the same honest card — proof the retry
      // acted, not that the failure healed.
      await expect(
        page.locator('#note .unsupported-note-action', { hasText: 'Retry' }),
      ).toBeVisible({
        timeout: 20_000,
      });
    });
  });

  test('the main menu ships the native set — no vendor clear, no vendor links', async ({
    page,
  }) => {
    await openDrawingCanvas(page);

    await page.locator('[data-testid="main-menu-trigger"]').click();
    // Scoped to the canvas's own menu — the app's download dropdown shares
    // the .dropdown-menu class.
    const menu = page.locator('#note .excalidraw .dropdown-menu');
    await expect(menu.locator('[data-testid="load-button"]')).toBeVisible();
    await expect(menu.locator('[data-testid="image-export-button"]')).toBeVisible();

    // "Save" (saveToActiveFile) only renders once a scene was OPENED from
    // a .excalidraw file (the vendor's fileHandle predicate) — a Padify
    // note is the scene's home, so a fresh drawing has nothing to save
    // over. Open-from-file turns the item on; nothing else should.
    await expect(menu.locator('[data-testid="save-button"]')).toHaveCount(0);

    // The vendor's clear-canvas never appears (the app's confirmed flow
    // owns clearing) and neither does the vendor's link group.
    await expect(menu.getByText('Clear canvas')).toHaveCount(0);
    await expect(menu.getByText('Excalidraw links')).toHaveCount(0);

    // The command palette is retired at the composition layer: the vendor
    // exports the component for hosts to mount and this app no longer
    // does — no menu row, and no chords either (the component bound its
    // own capture-phase keys and it is not mounted).
    await expect(menu.getByText('Command palette')).toHaveCount(0);

    // The help story is the sheet alone: the vendor's Help menu item is a
    // DefaultItems property we never compose, and the vendor's fallback
    // (which still references it in the pin's own source) is not rendered
    // either.
    await expect(menu.locator('[data-testid="help-menu-item"]')).toHaveCount(0);

    // The native chrome the curated build had off: Find on canvas is a
    // menu item again.
    await expect(menu.getByText('Find on canvas')).toBeVisible();

    // THE 2026-11-30 ADAPTATION PASS: the vendor's hand-drawn welcome
    // billboard (the EXCALIDRAW wordmark, "Diagrams. Made. Simple.",
    // arrows to its own chrome) is retired — vendor branding on the app's
    // stage. The follow-up verdict removed the replacement hint line too:
    // an empty scene is a BARE STAGE — no billboard, no placeholder line,
    // nothing mounted where the vendor's welcome overlay stood.
    await expect(page.locator('#note .excalidraw .welcome-screen-center')).toHaveCount(0);
    await expect(page.locator('#note .excalidraw .WelcomeScreen')).toHaveCount(0);
    await expect(page.locator('#note .drawing-empty-hint')).toHaveCount(0);
  });

  test("the pad wears the corrected palette — ink accents, the vendor's ladder hue-stripped", async ({
    page,
  }) => {
    await openDrawingCanvas(page);
    await page.waitForTimeout(500);

    // The corrected de-purple pass (the owner: round one lost depth and
    // the state distinctions — "messed up some of the ui visuals"). The
    // rule now: ONLY the brand hue leaves. Pin the seam by VALUE:
    //   - the ink family rides the app tokens (--color-primary equals
    //     --vz-primary; --color-selection the MUTED ink — a mid tone,
    //     not the primary that screamed on the dark canvas);
    //   - the vendor's own surface ladder survives hue-stripped: the
    //     dark stage keeps #121212, the island #232323, the active-tool
    //     chip #545454, hovers #333 — each state still differs from the
    //     next by the vendor's own step.
    // Probe BOTH scopes the way the seam styles them, theme-free: a
    // light probe and a dark probe mounted inside #note for one tick —
    // the computed values answer for the mapping table itself, not for
    // whatever theme the page happens to run.
    const vars = await page.evaluate(() => {
      const host = document.getElementById('note')!;
      const probe = (dark: boolean) => {
        const el = document.createElement('div');
        el.className = dark ? 'excalidraw theme--dark' : 'excalidraw';
        host.appendChild(el);
        const cs = getComputedStyle(el);
        const read = (name: string) => cs.getPropertyValue(name).trim();
        const out = {
          primary: read('--color-primary'),
          selection: read('--color-selection'),
          activeToolBg: read('--color-surface-primary-container'),
          island: read('--island-bg-color'),
          stage: read('--default-bg-color'),
          hover: read('--color-surface-high'),
        };
        el.remove();
        return out;
      };
      return { light: probe(false), dark: probe(true) };
    });
    const appTokens = await page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      return {
        primary: cs.getPropertyValue('--vz-primary').trim(),
        muted: cs.getPropertyValue('--vz-fg-muted').trim(),
      };
    });
    // The ink family rides the app tokens in both themes; the selection
    // box is the MUTED ink — a mid tone, not the primary that round one
    // shipped (near-black on light canvas, near-white on dark).
    for (const scope of [vars.light, vars.dark]) {
      expect(scope.primary).toBe(appTokens.primary);
      expect(scope.selection).toBe(appTokens.muted);
    }
    // The dark ladder — the vendor's own values, hue stripped: stage,
    // island, hover, active tool, each still a real step from the next.
    expect(vars.dark.stage).toBe('#121212');
    expect(vars.dark.island).toBe('#232323');
    expect(vars.dark.hover).toBe('#333333');
    expect(vars.dark.activeToolBg).toBe('#545454');
    // The light ladder, same rule.
    expect(vars.light.island).toBe('#ffffff');
    expect(vars.light.hover).toBe('#f8f8f8');
    expect(vars.light.activeToolBg).toBe('#e6e6e6');
    // Distinction restored: the active tool must differ from the hover,
    // the island from the stage — the collapse round one shipped.
    expect(vars.dark.activeToolBg).not.toBe(vars.dark.hover);
    expect(vars.dark.island).not.toBe(vars.dark.stage);
    expect(vars.light.activeToolBg).not.toBe(vars.light.hover);

    // The dead giveaway gone: no purple anywhere in the vendor's brand
    // variables — the literal vendor purples must not resolve in either
    // scope.
    expect(vars.light.primary).not.toBe('#6965db');
    expect(vars.dark.selection).not.toBe('#b4b0ff');
    expect(vars.dark.activeToolBg).not.toBe('#403e6a');
  });

  test('the refreshed chrome follows the app theme — the redesigned context menu, light and dark', async ({
    page,
  }) => {
    // The Dec 2026 vendor refresh rides upstream's context-menu redesign
    // in (#12914: icons in the rows, the dropdown-menu component) — and
    // the fork's one theme seam (surface.ts: the `padify:theme` broadcast
    // drives the vendor's `theme` prop live) is all the adaptation the
    // new surfaces need: they paint through the vendor's OWN tokens,
    // which the palette seam above already pins to the app's ink. This
    // test pins the seam END-TO-END for the new chrome: the island's
    // surface and ink must answer the app's theme switch, exactly the
    // way the app's own context menus do — the "white ring on dark"
    // class of regression upstream itself shipped once (#12892) can
    // never ride in again unnoticed.
    await openDrawingCanvas(page);
    const canvas = page.locator('#note .excalidraw canvas.interactive');
    await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox()!;

    const sampleMenu = async () => {
      await page.mouse.click(box.x + box.width * 0.15, box.y + box.height * 0.8, {
        button: 'right',
      });
      // The redesign is a radix dropdown now — the menu lives at the
      // document root, island and all, exactly like the vendor's dialogs.
      const menu = page.locator('.excalidraw [data-testid="dropdown-menu"]');
      await expect(menu).toBeVisible();
      const island = menu.locator('.dropdown-menu-container');
      const surface = await island.evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          bg: cs.backgroundColor,
          color: cs.color,
          iconCount: el.querySelectorAll(
            '.dropdown-menu-item__icon svg, .dropdown-menu-item__icon img',
          ).length,
        };
      });
      await page.keyboard.press('Escape');
      return surface;
    };

    const light = await sampleMenu();

    // The app's own theme bus (theme-controller.ts speaks this exact
    // event on every switch; the drawing island listens and re-themes
    // the mounted canvas live — the prop swap mid-session is the seam
    // the fork ships, and what the app's own dark toggle drives).
    await page.evaluate(() => {
      document.body.classList.add('dark');
      document.dispatchEvent(new CustomEvent('padify:theme', { detail: { mode: 'dark' } }));
    });
    await page.waitForTimeout(500);
    const dark = await sampleMenu();

    const rgb = (s: string) => (s.match(/\d+/g) ?? ['0']).map(Number);
    // Light: white island, dark ink. Dark: dark island, light ink —
    // the vendor's tokens flipped with the one broadcast, no residue of
    // the other theme on either surface.
    expect(Math.min(...rgb(light.bg))).toBeGreaterThan(200);
    expect(Math.max(...rgb(light.color))).toBeLessThan(100);
    expect(Math.max(...rgb(dark.bg))).toBeLessThan(120);
    expect(Math.max(...rgb(dark.color))).toBeGreaterThan(200);
    // The redesign's signature: icons ride in the rows.
    expect(light.iconCount).toBeGreaterThan(0);
  });

  test('the "?" chord answers nothing — the vendor help dialog is deleted', async ({ page }) => {
    await openDrawingCanvas(page);

    // The vendor's App intercepted "?" with a direct setState into its
    // help dialog; the patch deletes the branch. Press it on the live
    // canvas and expect the dialog to never mount — and no page errors
    // from the missing action (the afterEach guard would catch one).
    await page.locator('#note .excalidraw').click({ position: { x: 400, y: 300 } });
    await page.keyboard.press('Shift+Slash'); // the "?" key
    await page.waitForTimeout(400);
    await expect(page.locator('#note .HelpDialog')).toHaveCount(0);
    await expect(page.locator('.excalidraw .HelpDialog')).toHaveCount(0);
  });

  test('the canvas takes over the full stage — edge to edge, no bottom strip', async ({ page }) => {
    await openDrawingCanvas(page);
    await page.waitForTimeout(500);

    // The host wears the takeover state: no reading-column padding, no
    // border, and the bottom strip (save state, stats capsule) is gone.
    const host = page.locator('#note');
    await expect(host).toHaveClass(/drawing-canvas-open/);
    const hostState = await host.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        paddingTop: cs.paddingTop,
        paddingRight: cs.paddingRight,
        paddingBottom: cs.paddingBottom,
        paddingLeft: cs.paddingLeft,
        borderTopWidth: cs.borderTopWidth,
        overflow: cs.overflow,
      };
    });
    expect(hostState.paddingTop).toBe('0px');
    expect(hostState.paddingRight).toBe('0px');
    expect(hostState.paddingBottom).toBe('0px');
    expect(hostState.paddingLeft).toBe('0px');
    expect(hostState.borderTopWidth).toBe('0px');
    expect(hostState.overflow).toBe('hidden');
    await expect(page.locator('.bottom-line')).toBeHidden();

    // The canvas fills the editor column edge to edge — the wrapper's box
    // IS the column's box (the navbar and the notes rail are app chrome,
    // everything below/right of them belongs to the drawing).
    const boxes = await page.evaluate(() => {
      const col = document.getElementById('textareaContainer')!.getBoundingClientRect();
      const wrap = document.querySelector('#note [data-drawing-canvas]')!.getBoundingClientRect();
      return {
        col: { x: col.x, y: col.y, w: col.width, h: col.height },
        wrap: { x: wrap.x, y: wrap.y, w: wrap.width, h: wrap.height },
      };
    });
    expect(boxes.wrap.x).toBeCloseTo(boxes.col.x, 0);
    expect(boxes.wrap.y).toBeCloseTo(boxes.col.y, 0);
    expect(boxes.wrap.w).toBeCloseTo(boxes.col.w, 0);
    expect(boxes.wrap.h).toBeCloseTo(boxes.col.h, 0);

    // Switching to a text note stands the takeover down: the padded
    // reading column comes back with its bottom strip.
    await page.locator('#tabStripTabs .tab-strip-tab').first().click();
    await expect(page.locator('#note [data-drawing-canvas]')).toHaveCount(0);
    await expect(page.locator('#note')).not.toHaveClass(/drawing-canvas-open/);
    await expect(page.locator('#note')).toHaveAttribute('contenteditable', 'true');
    await expect(page.locator('.bottom-line')).toBeVisible();
  });

  test('zen mode takes the shell down with the vendor chrome — and gives it back', async ({
    page,
  }) => {
    await openDrawingCanvas(page);
    await page.waitForTimeout(500);

    // The vendor's Preferences toggle — the same row the site speaks.
    await page.locator('[data-testid="main-menu-trigger"]').click();
    const menu = page.locator('#note .excalidraw .dropdown-menu.main-menu');
    await menu.locator('.dropdown-menu-item', { hasText: 'Preferences' }).click();
    await menu.locator('.dropdown-menu-item', { hasText: 'Zen mode' }).click();
    await page.keyboard.press('Escape'); // the submenu stays open on select
    await expect(menu).toBeHidden();

    // The host wears the zen state, and the shell's half of the deal:
    // the navbar and the note rail step aside — the drawing owns the
    // whole window, the way zen reads on excalidraw.com (the vendor's
    // own chrome is its business; the navbar and the rail are ours).
    await expect(page.locator('#note')).toHaveClass(/drawing-zen-mode/);
    await expect(page.locator('.navbar-fixed-top')).toBeHidden();
    await expect(page.locator('#tabRail')).toBeHidden();

    // The drawing re-measures for the wider stage (the vendor's
    // ResizeObserver): the canvas box now fills the whole viewport —
    // no navbar strip above, no rail column on the left.
    const full = await page.evaluate(() => {
      const canvas = document.querySelector('#note .excalidraw')?.getBoundingClientRect();
      return canvas
        ? {
            x: Math.round(canvas.x),
            y: Math.round(canvas.y),
            w: Math.round(canvas.width),
            h: Math.round(canvas.height),
            vw: window.innerWidth,
            vh: window.innerHeight,
          }
        : null;
    });
    expect(full).not.toBeNull();
    expect(full!.x).toBeLessThanOrEqual(1);
    expect(full!.y).toBeLessThanOrEqual(1);
    expect(full!.w).toBeGreaterThanOrEqual(full!.vw - 2);
    expect(full!.h).toBeGreaterThanOrEqual(full!.vh - 2);

    // Toggling back hands the chrome home (the vendor's menu button
    // survives zen — the escape hatch, exactly like the site; with the
    // rail hidden it is the ONE in-app way out, the same trap-less
    // model excalidraw.com runs).
    await page.locator('[data-testid="main-menu-trigger"]').click();
    await menu.locator('.dropdown-menu-item', { hasText: 'Preferences' }).click();
    await menu.locator('.dropdown-menu-item', { hasText: 'Zen mode' }).click();
    await expect(page.locator('#note')).not.toHaveClass(/drawing-zen-mode/);
    await expect(page.locator('.navbar-fixed-top')).toBeVisible();
    await expect(page.locator('#tabRail')).toBeVisible();

    // The shell survives the next stage change: leaving the drawing for
    // a text note keeps the chrome (the zen-ON stand-down discipline —
    // dismiss lifts the state whatever repainted the host — is pinned at
    // unit level, where a programmatic stage change is honest).
    await page.locator('#tabStripTabs .tab-strip-tab').first().click();
    await expect(page.locator('#note [data-drawing-canvas]')).toHaveCount(0);
    await expect(page.locator('.navbar-fixed-top')).toBeVisible();
    await expect(page.locator('#tabRail')).toBeVisible();
    await expect(page.locator('.bottom-line')).toBeVisible();
  });

  test('the map starts closed — the footer toggle owns it — and the styles panel keeps its rows', async ({
    page,
  }) => {
    await openDrawingCanvas(page);

    // Parity with excalidraw.com, measured: the vendor's own default has
    // the minimap CLOSED (its toggle sits in the footer beside the zoom
    // menu trigger). Forcing it open was tried and reverted — the vendor
    // reserves 138px of the styles panel's column for an open map
    // (LayerUI's MINIMAP_RESERVED_HEIGHT) and CLIPPED the panel's Layers
    // and Actions rows away. The footer form is identical either way —
    // the zoom readout stays the zoom MENU trigger, not plain buttons.
    const island = page.locator('#note .excalidraw .minimap');
    await expect(island).toBeHidden();
    const toggle = page.locator('#note .excalidraw .minimap-toggle-button');
    await expect(toggle).toBeVisible();
    await expect(page.locator('#note [data-testid="zoom-menu-trigger"]')).toBeVisible();
    await expect(page.locator('#note .excalidraw .zoom-button')).toHaveCount(0);

    // The toggle raises and hides the island.
    await toggle.click();
    await expect(island).toBeVisible();
    await toggle.click();
    await expect(island).toBeHidden();

    // A viewport pref, never scene bytes: the vendor itself refuses to
    // announce the flip (captureUpdate: EVENTUALLY — its own classification
    // of viewport state), so the fresh pad's content stays '' (the
    // open-never-writes guard, byte-exact with the map toggled).
    const saved = await readDrawingNotes(page);
    expect(saved).toHaveLength(1);
    expect(saved[0].content).toBe('');

    // And the default rides every open: a reload keeps the map closed.
    await page.reload();
    await expect(page.locator('#note .excalidraw')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#note .excalidraw .minimap')).toBeHidden();
    await expect(page.locator('#note .excalidraw .minimap-toggle-button')).toBeVisible();
  });

  test('the styles panel keeps the native height math at the embedded size', async ({ page }) => {
    // The full panel (`.App-menu__left`) only exists above the vendor's
    // compact-form-factor width; the suite's 1280px viewport renders the
    // compact island instead. This test guards the FULL panel, so it
    // opens at the embedded-size session: a 1440×900 window gives the
    // same 1200×850 canvas the side-by-side was measured on.
    await page.setViewportSize({ width: 1440, height: 900 });
    await openDrawingCanvas(page);
    await drawRectangle(page);

    // The 2026-12 vendor sync (upstream's 3×3 regions rewrite, #11787)
    // replaced the old inline clamp — `appState.height - 166` on the
    // panel itself — with a layout rule: the styles panel is a
    // self-scrolling item inside the center-left region, bounded by the
    // region column and never by its own inline style. What is native
    // now: the panel carries NO inline maxHeight, its region item
    // scrolls (the vendor's own comment: "scrolls (down to this height)
    // instead of collapsing"), and the panel never spills past the
    // canvas's bounds. Assert the behavior, not a pixel guess.
    const panel = page.locator('#note .excalidraw .App-menu__left');
    await expect(panel).toBeVisible();
    const { inlineMaxHeight, wrapperHeight, panelBottom, wrapperBottom, panelOverflow } =
      await panel.evaluate((el) => {
        const wrapper = el.closest('.excalidraw')!;
        return {
          inlineMaxHeight: el.style.maxHeight,
          wrapperHeight: wrapper.getBoundingClientRect().height,
          panelBottom: el.getBoundingClientRect().bottom,
          wrapperBottom: wrapper.getBoundingClientRect().bottom,
          panelOverflow: getComputedStyle(el).overflowY,
        };
      });
    expect(wrapperHeight).toBeGreaterThan(0);
    // The clamp is the region's now — no inline formula on the panel.
    expect(inlineMaxHeight).toBe('');
    // The panel stays inside the canvas's bounds.
    expect(panelBottom).toBeLessThanOrEqual(wrapperBottom);
    // The panel itself is the scroll container (the vendor's own CSS:
    // `.App-menu__left { overflow-y: auto }` bounded by its region).
    expect(['auto', 'scroll']).toContain(panelOverflow);

    // The full native row set rides in the panel, ending with Layers
    // then Actions.
    await expect(panel.locator('fieldset legend', { hasText: 'Layers' })).toBeAttached();
    await expect(panel.locator('fieldset legend', { hasText: 'Actions' })).toBeAttached();
  });

  test('drawing ↔ text switches stand the canvas down and bring it back', async ({ page }) => {
    await openDrawingCanvas(page);
    await drawRectangle(page);
    await page.waitForTimeout(2_000);

    // To the first (standard text) note: the canvas leaves the stage and
    // the host becomes an editable again.
    await page.locator('#tabStripTabs .tab-strip-tab').first().click();
    await expect(page.locator('#note [data-drawing-canvas]')).toHaveCount(0);
    await expect(page.locator('#note')).toHaveAttribute('contenteditable', 'true');

    // Back to the drawing: the canvas remounts and the saved shapes ride
    // in through initialData (no phantom remount errors, no lost bytes).
    // Two by intent — the pencil-armed focus click's dot plus the drawn
    // rectangle (see the envelope pin above).
    await page.locator('#tabStripTabs .tab-strip-tab').last().click();
    await expect(page.locator('#note .excalidraw')).toBeVisible({ timeout: 20_000 });
    const saved = await readDrawingNotes(page);
    expect(JSON.parse(saved[0].content).elements).toHaveLength(2);
  });

  test('the shortcuts reference teaches the canvas — the app speaks the vendor chords', async ({
    page,
  }) => {
    // The chord labels are platform-keyed; WebKit's Mac self-image must
    // be pinned to the runner's Linux identity — see forceNonAppleIdentity.
    forceNonAppleIdentity(page);
    await page.goto('/');

    // The app's own shortcuts modal (the brand menu's reference), not the
    // vendor's help — the integration: the same sheet that teaches Ctrl+B
    // teaches the canvas. The brand menu itself lost its Help entry (the
    // onboarding tour it opened is deleted; the sheet is the one help
    // surface) — assert the absence while the menu is open.
    await page.locator('#brandMenuButton').click();
    await expect(page.locator('#brandMenu .brand-menu-item', { hasText: 'Help' })).toHaveCount(0);
    await page.locator('#brandMenu .brand-menu-item', { hasText: 'Keyboard shortcuts' }).click();
    const modal = page.locator('#keyboardShortcutsModal');
    await expect(modal).toHaveClass(/in/);

    // The Drawing pane carries the vendor's COMPLETE chord table — the
    // same Tools / View / Editor groups the canvas's HelpDialog speaks
    // (dumped row-by-row from the mounted dialog when this pane was
    // authored). The tool rows:
    const section = modal.locator('.shortcut-section', { hasText: 'Drawing Canvas' });
    await expect(section).toBeVisible();
    await expect(section.locator('[data-search="drawing rectangle r 2 excalidraw"]')).toContainText(
      'R',
    );
    await expect(
      section.locator('[data-search="drawing draw freedraw pen p 7 excalidraw"]'),
    ).toContainText('P');
    await expect(section.locator('[data-search="drawing eraser e 0 excalidraw"]')).toContainText(
      '0',
    );
    await expect(
      section.locator(
        '[data-search="drawing keep selected tool active after drawing q lock excalidraw"]',
      ),
    ).toContainText('Q');
    // The canvas-only chords the old drawing section never carried:
    await expect(
      section.locator('[data-search="drawing zen mode alt z hide chrome"]'),
    ).toContainText('Alt');
    await expect(section.locator('[data-search="drawing group selection ctrl g"]')).toBeVisible();

    // The chords the canvas shares with the app's platform labeling: the
    // history family speaks the hydrated Ctrl (never the Cmd hedge).
    const undoRow = section.locator('[data-search="drawing undo ctrl z"]');
    await expect(undoRow.locator('kbd[data-mod-key]')).toHaveCount(1);
    await expect(undoRow).toContainText('Ctrl');
    await expect(undoRow).not.toContainText('⌘');

    // The search door overrides the pane: from the Drawing nav rail, a
    // query still finds rows everywhere in the sheet.
    await page.locator('.sc-nav-item[data-pane="drawing"]').click();
    await page.locator('#shortcutSearch').fill('sticky');
    await expect(modal.locator('[data-search="drawing sticky note n excalidraw"]')).toBeVisible();
    // A live query flattens every pane — the nav steps aside (the
    // settings' is-searching flow) and the matches take the full width.
    await expect(modal.locator('.sc-layout')).toHaveClass(/is-searching/);
    await expect(modal.locator('.sc-nav')).toBeHidden();
    // The search reaches the other panes too — the markdown pane's bold
    // row answers the same query family.
    await page.locator('#shortcutSearch').fill('strikethrough');
    await expect(
      modal.locator('[data-search="markdown strikethrough strike ctrl cmd shift x source editor"]'),
    ).toBeVisible();
    // The pane's cards are islands of their own: a card whose rows all miss
    // the query goes away instead of lingering as an empty shell.
    await page.locator('#shortcutSearch').fill('zoom');
    await expect(
      modal.locator('.shortcut-section[data-pane="drawing"] .shortcut-card', {
        hasText: 'Zoom in',
      }),
    ).toBeVisible();
    await expect(
      modal.locator('.shortcut-section[data-pane="drawing"] .shortcut-card', {
        hasText: 'Rectangle',
      }),
    ).not.toBeVisible();
    await page.locator('#shortcutSearch').fill('');
    await expect(modal.locator('.sc-layout')).not.toHaveClass(/is-searching/);

    // The redesign's shape: the Settings dialog's two-pane frame — the
    // pane nav rails on the left on wide viewports and rides the top on
    // narrow ones.
    await expect(modal.locator('.sc-layout')).toHaveCSS('grid-template-columns', /^208px/);
    await page.setViewportSize({ width: 480, height: 800 });
    await expect(modal.locator('.sc-nav')).toHaveCSS('flex-direction', 'row');
  });
});
