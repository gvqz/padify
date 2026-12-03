/**
 * Voice notes, end-to-end: the rich note's mic records through Chromium's
 * fake media device (a real MediaRecorder producing real audio bytes),
 * the take stores as an attachment, and the card lands in the note as the
 * storage subset's `<audio src="padify-att:…">` form — wired, labeled
 * with the capture-time duration, and gone again after one undo.
 *
 * The fake device (`--use-fake-device-for-media-stream`) generates a real
 * audio tone, so the capture pipeline's chunks, cap check, store write
 * and card insert all run for real; the fake UI flag auto-grants the mic
 * permission the way a user's "Allow" click would.
 */
import { expect, test } from '@playwright/test';

// Chromium's fake media: the mic permission auto-grants and the device
// streams a real generated tone, so MediaRecorder produces real bytes.
// Top-level (a describe group would force a new worker).
test.use({
  launchOptions: {
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  },
});

test.describe('voice notes', () => {
  async function newRichNote(page: import('@playwright/test').Page): Promise<void> {
    await page.locator('#addTabTypeMenu').click();
    await page
      .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Rich text note' })
      .click();
    await expect(page.locator('#richToolbar')).toBeVisible();
  }

  test('a recording becomes a voice card in the note', async ({ page }) => {
    await page.goto('/');
    await newRichNote(page);

    // Park the caret in the note, then open the session from the toolbar.
    await page.locator('#note').click();
    await page.locator('#richToolbar [data-rich-action="voice"]').click();

    // The bar is up and counting; the fake device is already talking.
    const bar = page.locator('#voiceRecordBar');
    await expect(bar).toBeVisible();
    await expect(page.locator('#voiceRecordTime')).not.toHaveText('0:00', {
      timeout: 5_000,
    });

    // Keep the take: assemble → cap → store → insert. The bar closes.
    await page.locator('#voiceRecordStop').click();
    await expect(bar).toBeHidden({ timeout: 10_000 });

    // The card: the storage subset's exact shape, wrapped as an atom, and
    // honest about its length (a little over half a second of tone).
    const wrapper = page.locator('#note figure.padify-voice');
    await expect(wrapper).toHaveCount(1, { timeout: 10_000 });
    const card = page.locator('#note audio[src^="padify-att:"]');
    await expect(card).toHaveCount(1);
    await expect(card).toHaveAttribute('src', /^padify-att:att-[a-f0-9]{24}$/);
    // Capture-time duration in ms — anything from the 300 ms keep-floor up.
    await expect(card).toHaveAttribute('data-duration', /^\d{3,}$/);
    await expect(wrapper).toHaveAttribute('contenteditable', 'false');
    await expect(wrapper).not.toHaveAttribute('data-padify-missing', /.*/, {
      timeout: 10_000,
    });
    const durationLabel = await wrapper.locator('.padify-voice-time').textContent();
    expect(durationLabel ?? '').toMatch(/^0:00 \/ \d+:\d{2}$/);

    // The bytes are really in the store: the attachment layer answers
    // with the recorded take (this is the same IDB store the upload
    // flush reads).
    // Under the dev lane the app's own module answers (the dev server
    // serves /src/ URLs); under the prod lane the bundle is built, so the
    // same store is read straight out of IndexedDB — the same rows, the
    // same assertion.
    const stored = await page.evaluate(async () => {
      try {
        // The dev server serves this /src/ URL; the prod lane's built
        // bundle does not (the import rejects) and falls to the raw read.
        const { listAttachmentMetas } = await import('/src/storage/attachments.ts');
        const metas = await listAttachmentMetas();
        return metas.find((meta) => meta.mime.startsWith('audio/')) ?? null;
      } catch {
        // prod lane: no /src/ URLs in the built bundle
      }
      return new Promise<{ name: string; mime: string; size: number } | null>((resolve) => {
        const open = indexedDB.open('padify');
        open.onerror = () => resolve(null);
        open.onsuccess = () => {
          const tx = open.result.transaction('attachments', 'readonly');
          const req = tx.objectStore('attachments').openCursor();
          const metas: { name: string; mime: string; size: number }[] = [];
          req.onsuccess = () => {
            const cursor = req.result;
            if (cursor) {
              metas.push(cursor.value as { name: string; mime: string; size: number });
              cursor.continue();
            } else {
              resolve(metas.find((m) => m.mime.startsWith('audio/')) ?? null);
            }
          };
          req.onerror = () => resolve(null);
        };
      });
    });
    expect(stored).not.toBeNull();
    expect(stored?.size).toBeGreaterThan(0);
    expect(stored?.name).toContain('Voice recording');
  });

  test('one undo takes the card back out', async ({ page }) => {
    // Fresh context, fresh recording — then the card lands and one undo
    // (the insert is one history group of its own, exactly like an
    // equation) is the whole removal.
    await page.goto('/');
    await newRichNote(page);
    await page.locator('#note').click();
    await page.locator('#richToolbar [data-rich-action="voice"]').click();
    await expect(page.locator('#voiceRecordBar')).toBeVisible();
    await page.waitForTimeout(1_100);
    await page.locator('#voiceRecordStop').click();

    const wrapper = page.locator('#note figure.padify-voice');
    await expect(wrapper).toHaveCount(1, { timeout: 10_000 });

    await page.locator('#note').click();
    await page.keyboard.press('Control+z');
    await expect(page.locator('#note audio[src^="padify-att:"]')).toHaveCount(0, {
      timeout: 10_000,
    });
    await expect(wrapper).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Transcription — the card's Transcribe chip through the stub seam.
// The real model (a ~77 MB download, minutes of WASM inference) has no
// place in CI: `window.__padifyVoiceTranscribeStub` (see
// editor/voice-transcribe.ts) replaces the engine with a canned answer,
// so what the suite exercises is the REAL loop — chip phases, the panel,
// the sidecar write, insert-into-note, the reload-from-cache — with a
// fake engine behind the same seams.
// ---------------------------------------------------------------------------
test.describe('voice transcription', () => {
  const STUB_TEXT = 'The quarterly numbers look strong, and the demo landed on time.';

  test.beforeEach(async ({ page }) => {
    // The stub must exist before the app boots — addInitScript runs ahead
    // of every document script.
    await page.addInitScript((text) => {
      (window as unknown as { __padifyVoiceTranscribeStub?: unknown }).__padifyVoiceTranscribeStub =
        {
          text,
          delayMs: 250,
        };
    }, STUB_TEXT);
  });

  async function recordCard(page: import('@playwright/test').Page): Promise<void> {
    await page.locator('#addTabTypeMenu').click();
    await page
      .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Rich text note' })
      .click();
    await page.locator('#note').click();
    await page.locator('#richToolbar [data-rich-action="voice"]').click();
    await expect(page.locator('#voiceRecordBar')).toBeVisible();
    await page.waitForTimeout(1_100);
    await page.locator('#voiceRecordStop').click();
    await expect(page.locator('#note figure.padify-voice')).toHaveCount(1, { timeout: 10_000 });
  }

  test('a recording transcribes, shows its transcript and lands it in the note', async ({
    page,
  }) => {
    await page.goto('/');
    await recordCard(page);

    const chip = page.locator('#note .padify-voice-transcribe');
    await expect(chip).toHaveText('Transcribe');

    // The first click opens the TIER CHOOSER — both engines, honest sizes,
    // the privacy line — and Start is the only door to a run.
    await chip.click();
    const chooser = page.locator('#note .padify-voice-model-picker');
    await expect(chooser).toBeVisible();
    await expect(page.locator('#note .padify-voice-transcript')).toContainText('Fast · ~77 MB');
    await expect(page.locator('#note .padify-voice-transcript')).toContainText(
      'Accurate · ~250 MB',
    );
    await expect(page.locator('#note .padify-voice-transcript')).toContainText(
      'the audio never leaves your browser',
    );

    await page.locator('#note .padify-voice-action', { hasText: 'Transcribe · ~77 MB' }).click();

    // The busy chip reports honestly, then the sidecar write flips it.
    await expect(chip).toHaveAttribute('data-phase', 'busy', { timeout: 5_000 });
    await expect(chip).toHaveText('Transcript', { timeout: 10_000 });

    // The panel: the stub's words, the engine tag, the honest hint, the actions.
    await chip.click();
    const panel = page.locator('#note .padify-voice-transcript');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.padify-voice-transcript-text')).toHaveText(STUB_TEXT);
    await expect(panel.locator('.padify-voice-transcript-model')).toContainText(
      'Via fast (whisper-base)',
    );
    await expect(panel.locator('.padify-voice-transcript-hint')).toContainText(
      'Machine transcript',
    );

    // Insert into note: the text joins the note body (and the panel closes).
    await panel.locator('.padify-voice-action', { hasText: 'Insert into note' }).click();
    await expect(page.locator('#note')).toContainText(STUB_TEXT);
    await expect(panel).toHaveCount(0);
  });

  test('a transcript survives a reload — the sidecar cache answers', async ({ page }) => {
    await page.goto('/');
    await recordCard(page);

    const chip = page.locator('#note .padify-voice-transcribe');
    await chip.click();
    await page.locator('#note .padify-voice-action', { hasText: 'Transcribe · ~77 MB' }).click();
    await expect(chip).toHaveText('Transcript', { timeout: 10_000 });

    // The whole app reloads; the transcript comes back from IndexedDB
    // (the stub run wrote it through the real storage layer) without a
    // second transcription — and WITHOUT the chooser: the cached record
    // answers, the panel opens directly.
    await page.reload();
    const reloaded = page.locator('#note figure.padify-voice');
    await expect(reloaded).toHaveCount(1, { timeout: 10_000 });
    await expect(page.locator('#note .padify-voice-transcribe')).toHaveText('Transcript', {
      timeout: 10_000,
    });

    // And the panel serves the same words.
    await page.locator('#note .padify-voice-transcribe').click();
    await expect(page.locator('#note .padify-voice-transcript-text')).toHaveText(STUB_TEXT, {
      timeout: 10_000,
    });
    await expect(page.locator('#note .padify-voice-model-picker')).toHaveCount(0);
  });

  test('clicking a busy chip cancels the run', async ({ page }) => {
    await page.goto('/');
    await recordCard(page);

    const chip = page.locator('#note .padify-voice-transcribe');
    await chip.click();
    await page.locator('#note .padify-voice-action', { hasText: 'Transcribe · ~77 MB' }).click();
    await expect(chip).toHaveAttribute('data-phase', 'busy', { timeout: 5_000 });
    await chip.click();
    await expect(chip).toHaveText('Transcribe', { timeout: 5_000 });
  });

  test('re-transcribe reopens the tier chooser — a tier switch is a real choice', async ({
    page,
  }) => {
    await page.goto('/');
    await recordCard(page);

    const chip = page.locator('#note .padify-voice-transcribe');
    await chip.click();
    // Pick the ACCURATE tier this time: the row flips, the start button
    // names its (much bigger) download, and the settings remember it.
    await page.locator('#note .padify-voice-model-option').nth(1).click();
    await expect(page.locator('#note .padify-voice-model-option').nth(1)).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await page.locator('#note .padify-voice-action', { hasText: 'Transcribe · ~250 MB' }).click();
    await expect(chip).toHaveText('Transcript', { timeout: 10_000 });

    await chip.click();
    const panel = page.locator('#note .padify-voice-transcript');
    await expect(panel).toContainText('Via accurate (whisper-small)');

    await panel.locator('.padify-voice-action', { hasText: 'Re-transcribe' }).click();
    // The remembered tier pre-selects its row; the words would be
    // overwritten by whichever engine the user names now.
    await expect(page.locator('#note .padify-voice-model-picker')).toBeVisible();
    await expect(page.locator('#note .padify-voice-model-option').nth(1)).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });
});
