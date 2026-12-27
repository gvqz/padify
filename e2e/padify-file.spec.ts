import { expect, test, type Page } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';

/**
 * The .padify file — the note as a file, end to end.
 *
 * The flows a human would check by hand: a note saves as a strict
 * .padify envelope (title-named file, every field present), the very
 * bytes downloaded open back as the same kind of note, a native
 * .excalidraw file from excalidraw.com lands as a drawing note with its
 * elements intact, a drawing note exports back out as a native file —
 * and every way a file can fail to be one of ours is refused with an
 * honest toast instead of a mangled note.
 *
 * Scene bytes are read straight from the padify IndexedDB store (same
 * as drawing-canvas.spec.ts) because the DOM alone cannot prove what
 * the note holds.
 */

const pageErrors = new WeakMap<Page, string[]>();

test.beforeEach(({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on('pageerror', (error) => errors.push(String(error)));
  // The vendor's own fileSave (browser-fs-access) must take its
  // <a download> fallback — the drawing's native export doors then
  // answer real download events.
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

test.afterEach(async ({ page }) => {
  expect(pageErrors.get(page) ?? [], 'uncaught page errors').toEqual([]);
});

/** A .padify envelope for one note — the format's own shape, hand-built
 * the way a file on disk would be. */
function padifyFile(note: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'padify-note',
    format: 1,
    generator: 'padify',
    exportedAt: 1_737_200_000_000,
    note,
  });
}

async function railCount(page: Page): Promise<number> {
  return page.locator('#tabStripTabs .tab-strip-tab').count();
}

/** The rail AFTER boot settles. The never-empty invariant mints the first
 *  note during async IndexedDB hydration — after `load`, not before — so a
 *  railCount read straight after goto() races it: under load the import
 *  specs read before=0 and then compared against the settled 1, failing
 *  a correct refusal. The first tab is the boot note on any fresh pad,
 *  so waiting for it is the deterministic steady state. */
async function settledRailCount(page: Page): Promise<number> {
  await expect(page.locator('#tabStripTabs .tab-strip-tab').first()).toBeVisible();
  return railCount(page);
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
          const cursorRequest = tx.objectStore('notes').openCursor();
          const rows: { id: string; content: string }[] = [];
          cursorRequest.onerror = () => reject(cursorRequest.error);
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (cursor) {
              const row = cursor.value as { id: string; content: string; noteType?: string };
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

/** Draws one rectangle on the interactive canvas (from drawing-canvas.spec.ts). */
async function drawRectangle(page: Page): Promise<void> {
  const canvas = page.locator('#note .excalidraw canvas.interactive');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.keyboard.press('r');
  await page.mouse.move(box!.x + box!.width * 0.3, box!.y + box!.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width * 0.7, box!.y + box!.height * 0.6, { steps: 8 });
  await page.mouse.up();
}

test.describe('the .padify file', () => {
  test('a note saves as a .padify envelope and the same bytes open back as a note', async ({
    page,
  }, testInfo) => {
    await page.goto('/');
    const before = await settledRailCount(page);

    await page.locator('#note').click();
    await page.keyboard.type('hello padify file');

    // The save: the export center's Padify-file type (the ONE export popup
    // — the nine-row dropdown it replaces is gone).
    await page.locator('#downloadNotes').click();
    const dialog = page.locator('dialog.export-center');
    await expect(dialog).toBeVisible();
    await dialog.locator('.export-center-chip', { hasText: 'Padify file' }).click();
    const download = page.waitForEvent('download');
    await dialog.locator('.export-center-export').click();
    const file = await download;
    // The file is named what the rail calls the note. WebKit's download
    // shim sanitizes spaces to underscores in suggested names (real
    // Safari does the same dance for some filesystems) — the app asked
    // for the note's name; the engine's filename rules are not the
    // assertion. Both spellings are the same note.
    expect(file.suggestedFilename()).toMatch(/^hello[ _]padify[ _]file\.padify$/);
    const savedPath = testInfo.outputPath('saved.padify');
    await file.saveAs(savedPath);

    // The envelope: strict on every field the format owns.
    const envelope = JSON.parse(readFileSync(savedPath, 'utf8')) as {
      type: string;
      format: number;
      generator: string;
      note: { noteType: string; content: string; name: string | null };
    };
    expect(envelope.type).toBe('padify-note');
    expect(envelope.format).toBe(1);
    expect(envelope.generator).toBe('padify');
    expect(envelope.note.noteType).toBe('standard');
    expect(envelope.note.name).toBe(null);
    expect(envelope.note.content).toContain('hello padify file');

    // The open: the very bytes that left come back as a fresh note.
    await page.locator('input.padify-open-input').setInputFiles(savedPath);
    await expect(page.locator('#toast')).toContainText('Opened "hello padify file".');
    expect(await railCount(page)).toBe(before + 1);
    const activeTab = page.locator('#tabStripTabs .tab-strip-tab.active');
    await expect(activeTab).toContainText('hello padify file');
    await expect(page.locator('#note')).toContainText('hello padify file');
  });

  test('every note kind keeps its kind through the file', async ({ page }, testInfo) => {
    await page.goto('/');

    // A Markdown note rides its source verbatim and reopens on the
    // Markdown surface.
    const markdownPath = testInfo.outputPath('markdown.padify');
    writeFileSync(
      markdownPath,
      padifyFile({
        name: 'Readme notes',
        noteType: 'markdown',
        content: '# Imported heading\n\n- one\n- two',
        createdAt: 1,
        updatedAt: 2,
      }),
    );
    await page.locator('input.padify-open-input').setInputFiles(markdownPath);
    await expect(page.locator('#toast')).toContainText('Opened "Readme notes".');
    const activeTab = page.locator('#tabStripTabs .tab-strip-tab.active');
    await expect(activeTab.locator('.tab-strip-type')).toHaveCount(1);
    // The Markdown surface speaks through its source pane, not #note's
    // text content (the html host div the surface mounts inside).
    const source = page.locator('#note .markdown-source');
    await expect(source).toBeVisible();
    await expect(source).toHaveValue(/# Imported heading\n\n- one\n- two/);

    // A drawing note carries its scene and reopens on the canvas.
    const drawingPath = testInfo.outputPath('drawing.padify');
    writeFileSync(
      drawingPath,
      padifyFile({
        name: 'Site sketch',
        noteType: 'drawing',
        content: JSON.stringify({
          version: 1,
          savedAt: 9,
          elements: [{ id: 'el-1', type: 'rectangle', x: 0, y: 0, isDeleted: false }],
          appState: { viewBackgroundColor: '#ffffff' },
        }),
        createdAt: 1,
        updatedAt: 2,
      }),
    );
    await page.locator('input.padify-open-input').setInputFiles(drawingPath);
    await expect(page.locator('#toast')).toContainText('Opened "Site sketch".');
    await expect(page.locator('#note [data-drawing-canvas]')).toBeVisible();
    await expect(page.locator('#note .excalidraw')).toBeVisible({ timeout: 20_000 });
  });

  test('a native .excalidraw file from excalidraw.com opens as a drawing note', async ({
    page,
  }, testInfo) => {
    await page.goto('/');
    const before = await settledRailCount(page);

    const nativePath = testInfo.outputPath('my-sketch.excalidraw');
    writeFileSync(
      nativePath,
      JSON.stringify({
        type: 'excalidraw',
        version: 2,
        source: 'https://excalidraw.com',
        elements: [
          { id: 'a', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, isDeleted: false },
        ],
        appState: { viewBackgroundColor: '#fafafa', viewModeEnabled: true },
        files: {},
      }),
    );
    await page.locator('input.padify-open-input').setInputFiles(nativePath);

    // The file's own name is the note's name; the canvas mounts.
    await expect(page.locator('#toast')).toContainText('Opened "my-sketch".');
    await expect(page.locator('#note .excalidraw')).toBeVisible({ timeout: 20_000 });
    expect(await railCount(page)).toBe(before + 1);

    // The stored scene: this build's envelope, the element verbatim, the
    // appState whitelisted (viewModeEnabled is a viewport state, not
    // content — it does not survive the whitelist).
    await page.waitForTimeout(1_000);
    const drawings = await readDrawingNotes(page);
    expect(drawings).toHaveLength(1);
    const scene = JSON.parse(drawings[0].content) as {
      version: number;
      elements: { id: string }[];
      appState: Record<string, unknown>;
    };
    expect(scene.version).toBe(1);
    expect(scene.elements).toHaveLength(1);
    expect(scene.elements[0].id).toBe('a');
    expect(scene.appState.viewBackgroundColor).toBe('#fafafa');
    expect(scene.appState.viewModeEnabled).toBeUndefined();
  });

  test("a drawing note's default save is the .padify envelope — the full note, end to end", async ({
    page,
  }, testInfo) => {
    await page.goto('/');
    await page.locator('#addTabTypeMenu').click();
    await page
      .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Drawing' })
      .click();
    await expect(page.locator('#note .excalidraw')).toBeVisible({ timeout: 20_000 });

    // Draw, wait for the save chain: the scene envelope must exist before
    // an export means anything.
    await drawRectangle(page);
    await page.waitForTimeout(2_000);

    // Stage 3 — the .padify envelope is the drawing's default save: the
    // download button opens the ONE dialog with the Padify chip checked,
    // the .excalidraw scene format is gone from the face, and the press
    // writes the envelope the whole app round-trips (the note, its scene,
    // its attachments — nothing left behind the way an .excalidraw file
    // would leave it).
    await page.locator('#downloadNotes').click();
    const center = page.locator('dialog.export-center');
    await expect(center).toBeVisible();
    await expect(center.locator('.export-center-chip[aria-checked="true"]')).toHaveText(
      'Padify file',
    );
    await expect(
      center.locator('.export-center-chip', { hasText: 'Excalidraw scene' }),
    ).toHaveCount(0);

    const download = page.waitForEvent('download');
    await center.locator('.export-center-export').click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('Drawing.padify');
    const savedPath = testInfo.outputPath('drawing.padify');
    await file.saveAs(savedPath);

    // The envelope shape, the drawn element aboard: the padify-note
    // wrapper, the drawing type, the scene verbatim in the content.
    const envelope = JSON.parse(readFileSync(savedPath, 'utf8')) as {
      type: string;
      format: number;
      note: { noteType: string; content: string };
    };
    expect(envelope.type).toBe('padify-note');
    expect(envelope.format).toBe(1);
    expect(envelope.note.noteType).toBe('drawing');
    const scene = JSON.parse(envelope.note.content) as {
      version: number;
      elements: { type: string; points?: number[][] }[];
    };
    expect(scene.version).toBe(1);
    // TWO elements by intent — the pencil-armed canvas answers the
    // helper's focus click with a one-point dot before 'r' arms the
    // rectangle (the bare stage draws; see the envelope pins in
    // drawing-canvas.spec.ts).
    expect(scene.elements).toHaveLength(2);
    expect(scene.elements.find((element) => element.type === 'rectangle')).toBeDefined();
    expect(scene.elements.find((element) => element.type === 'freedraw')).toBeDefined();
  });

  test("the rail's Export… row and the download button both answer the one dialog on a live drawing", async ({
    page,
  }) => {
    await page.goto('/');
    await page.locator('#addTabTypeMenu').click();
    await page
      .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Drawing' })
      .click();
    await expect(page.locator('#note .excalidraw')).toBeVisible({ timeout: 20_000 });
    await drawRectangle(page);
    await page.waitForTimeout(2_000);

    // The ONE dialog carries everything a drawing can become, Stage 3's
    // order: the Padify envelope LEADS (the default press — the full-
    // fidelity save), the image formats follow on the built-in pipeline,
    // and the .excalidraw scene format is gone — no second face, no
    // fallback split, no lossy scene door.
    await page.locator('#downloadNotes').click();
    const center = page.locator('dialog.export-center');
    await expect(center).toBeVisible();
    await expect(center.locator('.export-center-chip[aria-checked="true"]')).toHaveText(
      'Padify file',
    );
    await expect(center.locator('.export-center-chip', { hasText: 'PNG' })).toBeVisible();
    await expect(center.locator('.export-center-chip', { hasText: 'SVG' })).toBeVisible();
    await expect(center.locator('.export-center-chip', { hasText: 'Whole pad' })).toBeVisible();
    await expect(
      center.locator('.export-center-chip', { hasText: 'Excalidraw scene' }),
    ).toHaveCount(0);
    // The native dialog never rides — one face only.
    await expect(page.locator('.ImageExportModal')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(center).toBeHidden();

    // The rail's Export… row (the note context menu) answers the same
    // face on the same default — right-click the DRAWING's tab (the
    // first tab is the fresh pad's original text note).
    const tab = page.locator('#tabStripTabs .tab-strip-tab', { hasText: 'Drawing' });
    await tab.click({ button: 'right' });
    const ctxMenu = page.locator('#noteCtxMenu');
    await expect(ctxMenu).toBeVisible();
    await ctxMenu.locator('[data-action="export"]').click();
    await expect(center).toBeVisible();
    await expect(center.locator('.export-center-chip[aria-checked="true"]')).toHaveText(
      'Padify file',
    );
    await page.keyboard.press('Escape');
    await expect(center).toBeHidden();
  });

  test('the open door refuses what it cannot open honestly', async ({ page }, testInfo) => {
    await page.goto('/');
    const before = await settledRailCount(page);

    // A newer format version: "update the app", not a mangled note.
    const newerPath = testInfo.outputPath('future.padify');
    writeFileSync(
      newerPath,
      JSON.stringify({
        type: 'padify-note',
        format: 99,
        note: { name: null, noteType: 'standard', content: 'x', createdAt: 0, updatedAt: 0 },
      }),
    );
    await page.locator('input.padify-open-input').setInputFiles(newerPath);
    await expect(page.locator('#toast')).toContainText('newer Padify');
    expect(await railCount(page)).toBe(before);

    // Junk with a familiar extension.
    const junkPath = testInfo.outputPath('junk.padify');
    writeFileSync(junkPath, 'just some text someone renamed');
    await page.locator('input.padify-open-input').setInputFiles(junkPath);
    await expect(page.locator('#toast')).toContainText('is not a Padify or Excalidraw file');
    expect(await railCount(page)).toBe(before);

    // A native drawing with embedded bitmaps — ADMITTED since the canvas
    // learned images: the files map decodes into the store under the
    // vendor's fileIds, the drawing opens as a note.
    const imagesPath = testInfo.outputPath('with-images.excalidraw');
    writeFileSync(
      imagesPath,
      JSON.stringify({
        type: 'excalidraw',
        elements: [{ id: 'e1', type: 'image', fileId: 'abcdefgh1234', isDeleted: false }],
        files: {
          abcdefgh1234: { mimeType: 'image/png', dataURL: 'data:image/png;base64,AAAA' },
        },
      }),
    );
    await page.locator('input.padify-open-input').setInputFiles(imagesPath);
    await expect(page.locator('#toast')).toContainText('Opened');
    expect(await railCount(page)).toBe(before + 1);
  });
});

test.describe('the workspace file — a whole pad, as one file', () => {
  test('the whole pad saves as one file and reopens as fresh notes', async ({ page }, testInfo) => {
    await page.goto('/');

    // Two notes, both carrying live text: the first from the fresh pad,
    // the second from a mid-session add — the export must catch the
    // unsaved tail of whichever note is active (the duplicate gesture's
    // flush discipline).
    await page.locator('#note').click();
    await page.keyboard.type('first note text');
    await page.locator('#addTab').click();
    await page.keyboard.type('second note text');
    const before = await railCount(page);
    expect(before).toBe(2);

    // The save: the center's Whole-pad type, after the hairline.
    await page.locator('#downloadNotes').click();
    const dialog = page.locator('dialog.export-center');
    await expect(dialog).toBeVisible();
    await dialog.locator('.export-center-chip', { hasText: 'Whole pad' }).click();
    const download = page.waitForEvent('download');
    await dialog.locator('.export-center-export').click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^Notes-\d{2}-\d{2}-\d{4}\.padify$/);
    const savedPath = testInfo.outputPath('pad.padify');
    await file.saveAs(savedPath);

    // The manifest: the sibling discriminator, both notes in rail order,
    // the live text of the note that was active at export time.
    const envelope = JSON.parse(readFileSync(savedPath, 'utf8')) as {
      type: string;
      format: number;
      generator: string;
      notes: { name: string | null; noteType: string; content: string }[];
    };
    expect(envelope.type).toBe('padify-workspace');
    expect(envelope.format).toBe(1);
    expect(envelope.generator).toBe('padify');
    expect(envelope.notes).toHaveLength(2);
    expect(envelope.notes[0]!.content).toContain('first note text');
    expect(envelope.notes[1]!.content).toContain('second note text');
    expect(envelope.notes.map((note) => note.noteType)).toEqual(['standard', 'standard']);

    // The open: the pad's notes come back as fresh additions — the count
    // said honestly, the rail doubled, and the first of the batch (the
    // every-file-opens-what-it-brought rule) takes the stage.
    await page.locator('input.padify-open-input').setInputFiles(savedPath);
    await expect(page.locator('#toast')).toContainText('Added 2 notes.');
    expect(await railCount(page)).toBe(4);
    const activeTab = page.locator('#tabStripTabs .tab-strip-tab.active');
    await expect(activeTab).toContainText('first note text');
    await expect(page.locator('#note')).toContainText('first note text');
  });

  test('a newer-format workspace is refused with the same honesty', async ({ page }, testInfo) => {
    await page.goto('/');
    const before = await settledRailCount(page);

    const newerPath = testInfo.outputPath('future-pad.padify');
    writeFileSync(
      newerPath,
      JSON.stringify({
        type: 'padify-workspace',
        format: 99,
        notes: [{ name: null, noteType: 'standard', content: 'x', createdAt: 0, updatedAt: 0 }],
      }),
    );
    await page.locator('input.padify-open-input').setInputFiles(newerPath);
    await expect(page.locator('#toast')).toContainText('newer Padify');
    expect(await railCount(page)).toBe(before);
  });

  test('a workspace whose entries are junk says the honest nothing', async ({ page }, testInfo) => {
    await page.goto('/');
    const before = await settledRailCount(page);

    const emptyPath = testInfo.outputPath('empty-pad.padify');
    writeFileSync(
      emptyPath,
      JSON.stringify({
        type: 'padify-workspace',
        format: 1,
        notes: [{ noContentHere: true }, 42],
      }),
    );
    await page.locator('input.padify-open-input').setInputFiles(emptyPath);
    await expect(page.locator('#toast')).toContainText('This pad has no notes.');
    expect(await railCount(page)).toBe(before);
  });
});
