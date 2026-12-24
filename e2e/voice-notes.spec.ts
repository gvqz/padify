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

import { useZeroPageErrorBar } from './helpers';
useZeroPageErrorBar();

// Chromium's fake media flags (the mic auto-grants and the device
// streams a real generated tone, so MediaRecorder produces real bytes)
// live in the chromium project's launchOptions in playwright.config.ts —
// pinned there because WebKit's launcher refuses the unknown options and
// dies. The other engines have no fake-device flags at all; the
// beforeEach below hands them a real WebAudio stream instead.
test.beforeEach(async ({ page }) => {
  // THE CAPTURE CEILING, named up front: a headless engine with no
  // MediaRecorder (Playwright's Linux WebKit — verified 2026-12-24, see
  // docs/TEST-STRATEGY.md's engine-lane section) can never run these
  // flows, stub or no stub: every spec here needs real recorded bytes.
  // Real Safari HAS MediaRecorder (audio/mp4 — the ladder's third rung),
  // so this is a proxy limitation, not an app one; the honest gate is
  // the capability itself, not the engine name.
  const engineHasRecorder = await page
    .evaluate(() => typeof MediaRecorder !== 'undefined')
    .catch(() => false);
  test.skip(!engineHasRecorder, 'engine has no MediaRecorder — capture flows cannot run');

  if (test.info().project.name === 'chromium') return;
  await page.addInitScript(() => {
    // navigator.mediaDevices is also optional in a bare headless engine —
    // guard the stub the same way (Firefox and real Safari have it).
    const devices = navigator.mediaDevices;
    if (devices?.getUserMedia) {
      const real = devices.getUserMedia.bind(devices);
      devices.getUserMedia = (constraints?: MediaStreamConstraints) => {
        if (constraints && constraints.audio === false) return real(constraints);
        // A FRESH stream per call: the app stops the tracks after each
        // recording (as it should with a real mic), so a shared stream
        // would hand the second recording a dead one.
        const ctx = new AudioContext();
        const dest = ctx.createMediaStreamDestination();
        const osc = ctx.createOscillator();
        osc.frequency.value = 440;
        osc.connect(dest);
        osc.start();
        return Promise.resolve(dest.stream);
      };
    }
    // Headless Firefox/WebKit have no audio sink: an UNMUTED playback
    // element fires the non-fatal OnMediaSinkAudioError whose handler
    // stops playback and marks the card missing — an environment
    // artifact, not an app bug. Muting at play() keeps the clock and
    // events honest (the specs assert playback state, not decibels).
    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      this.muted = true;
      return origPlay.call(this);
    };
  });
});

/** A fresh rich text note on stage — shared by the capture and the
 *  transcription blocks (the transcription block records its own cards). */
async function newRichNote(page: import('@playwright/test').Page): Promise<void> {
  await page.locator('#addTabTypeMenu').click();
  await page
    .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Rich text note' })
    .click();
  await expect(page.locator('#richToolbar')).toBeVisible();
}

test.describe('voice notes', () => {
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

    // The first click opens the ENGINE CHOOSER — the ONE time the user
    // picks. Every rung with its honest size, the privacy line, the
    // change-anytime line — and Start is the only door to a run.
    await chip.click();
    const chooser = page.locator('#note .padify-voice-model-picker');
    await expect(chooser).toBeVisible();
    await expect(page.locator('#note .padify-voice-transcript')).toContainText('Quick · ~42 MB');
    await expect(page.locator('#note .padify-voice-transcript')).toContainText('Standard · ~77 MB');
    await expect(page.locator('#note .padify-voice-transcript')).toContainText(
      'Accurate · ~250 MB',
    );
    await expect(page.locator('#note .padify-voice-transcript')).toContainText('Max · ~1.6 GB');
    await expect(page.locator('#note .padify-voice-transcript')).toContainText(
      'the audio never leaves your browser',
    );
    await expect(page.locator('#note .padify-voice-transcript')).toContainText(
      'change it anytime in Settings',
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
      'Via standard (whisper-base)',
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

  test('re-transcribe re-runs the remembered engine — the chooser never opens twice', async ({
    page,
  }) => {
    await page.goto('/');
    await recordCard(page);

    const chip = page.locator('#note .padify-voice-transcribe');
    await chip.click();
    // Pick the ACCURATE rung this time: the row flips, the start button
    // names its (much bigger) download, and the settings remember it.
    const accurateRow = page.locator('#note .padify-voice-model-option', {
      hasText: 'Accurate · ~250 MB',
    });
    await accurateRow.click();
    await expect(accurateRow).toHaveAttribute('aria-checked', 'true');
    await page.locator('#note .padify-voice-action', { hasText: 'Transcribe · ~250 MB' }).click();
    await expect(chip).toHaveText('Transcript', { timeout: 10_000 });

    await chip.click();
    const panel = page.locator('#note .padify-voice-transcript');
    await expect(panel).toContainText('Via accurate (whisper-small)');

    // Re-transcribe is a SILENT same-engine run now — the choice was made
    // once, changing engines is a Settings act, and a second ask would
    // make every re-run a re-choose.
    await panel.locator('.padify-voice-action', { hasText: 'Re-transcribe' }).click();
    await expect(chip).toHaveAttribute('data-phase', 'busy', { timeout: 5_000 });
    await expect(page.locator('#note .padify-voice-model-picker')).toHaveCount(0);
    await expect(chip).toHaveText('Transcript', { timeout: 10_000 });

    // The words came back through the same engine.
    await chip.click();
    await expect(page.locator('#note .padify-voice-transcript')).toContainText(
      'Via accurate (whisper-small)',
    );
  });

  test('choose once — a second recording just runs, the setting owns the engine', async ({
    page,
  }) => {
    await page.goto('/');
    await recordCard(page);

    // The one pick: standard (the default pre-selection), through Start.
    const chip = page.locator('#note .padify-voice-transcribe');
    await chip.click();
    await page.locator('#note .padify-voice-action', { hasText: 'Transcribe · ~77 MB' }).click();
    await expect(chip).toHaveText('Transcript', { timeout: 10_000 });

    // A second recording: its chip click runs IMMEDIATELY — no chooser,
    // because the choice was made once and rides the settings.
    await recordCard(page);
    const secondChip = page.locator('#note .padify-voice-transcribe');
    await expect(secondChip).toHaveText('Transcribe');
    await secondChip.click();
    await expect(secondChip).toHaveAttribute('data-phase', 'busy', { timeout: 5_000 });
    await expect(page.locator('#note .padify-voice-model-picker')).toHaveCount(0);
    await expect(secondChip).toHaveText('Transcript', { timeout: 10_000 });
  });

  test('the Settings Voice pane changes the engine — the next run pays it', async ({ page }) => {
    await page.goto('/');
    await recordCard(page);

    // Choose once through the card's chooser (the default rung).
    const chip = page.locator('#note .padify-voice-transcribe');
    await chip.click();
    await page.locator('#note .padify-voice-action', { hasText: 'Transcribe · ~77 MB' }).click();
    await expect(chip).toHaveText('Transcript', { timeout: 10_000 });

    // Change the engine in Settings: the Voice pane's select speaks the
    // registry, the change writes the setting, the hint follows.
    await page.locator('[data-target="#preferencesModal"]').first().click();
    await expect(page.locator('#preferencesModal')).toBeVisible();
    await page.locator('#prefNavVoice').click();
    const select = page.locator('#transcribeModel');
    await expect(page.locator('#prefPaneVoice')).toBeVisible();
    await expect(select).toHaveValue('standard');
    await select.selectOption('accurate');
    await expect(page.locator('#transcribeModelHint')).toContainText(
      'Better punctuation and noisy audio',
    );
    await page.locator('#preferencesModal .pref-done-btn').click();
    await expect(page.locator('#preferencesModal')).toBeHidden();

    // The next run pays the new engine: the panel first serves the cached
    // standard-engine words, and Re-transcribe overwrites them through
    // the accurate engine the setting now names.
    await chip.click();
    await expect(page.locator('#note .padify-voice-transcript')).toContainText(
      'Via standard (whisper-base)',
      { timeout: 10_000 },
    );
    await page
      .locator('#note .padify-voice-transcript .padify-voice-action', { hasText: 'Re-transcribe' })
      .click();
    await expect(chip).toHaveAttribute('data-phase', 'busy', { timeout: 5_000 });
    await expect(chip).toHaveText('Transcript', { timeout: 10_000 });
    await chip.click();
    await expect(page.locator('#note .padify-voice-transcript')).toContainText(
      'Via accurate (whisper-small)',
    );
  });

  test('the note keeps working around a card — typing at the end, arrows across', async ({
    page,
  }) => {
    // The end-of-note trap: a voice card as the note's LAST child owns
    // every "end of note" caret position (the atom swallows boundary
    // carets for execCommand). The engine's typed ops must keep landing
    // text after it, and the arrows must cross it without the caret
    // dying inside the atom.
    await page.goto('/');
    await newRichNote(page);
    await page.locator('#note').click();
    await page.keyboard.type('before the take');
    await page.locator('#richToolbar [data-rich-action="voice"]').click();
    await expect(page.locator('#voiceRecordBar')).toBeVisible();
    await page.waitForTimeout(1_100);
    await page.locator('#voiceRecordStop').click();
    const wrapper = page.locator('#note figure.padify-voice');
    await expect(wrapper).toHaveCount(1, { timeout: 10_000 });

    // Click into the note's tail and keep typing — the words land AFTER
    // the card, not inside it, and undo takes exactly the typed run back.
    await page.locator('#note').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' after words');
    await expect(page.locator('#note')).toContainText('after words');
    const noteText = await page.evaluate(() => document.querySelector('#note')?.textContent ?? '');
    expect(noteText).toContain('after words');
    expect(noteText.indexOf('before the take')).toBeGreaterThanOrEqual(0);
    expect(noteText.indexOf('before the take')).toBeLessThan(noteText.indexOf('after words'));

    await page.keyboard.press('Control+z');
    await expect(page.locator('#note')).not.toContainText('after words');
    // The card survived the undo — only the typed run went.
    await expect(wrapper).toHaveCount(1);

    // Home crosses the card to the note's head; typing lands there.
    await page.keyboard.press('Home');
    await page.keyboard.type('X');
    await expect(page.locator('#note')).toContainText('Xbefore the take');
  });

  test('recording without pre-clicking editor, word count, Find, playback repaint resume, pause reset, and zero scheme errors', async ({
    page,
  }) => {
    const schemeErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error' && msg.text().includes('ERR_UNKNOWN_URL_SCHEME')) {
        schemeErrors.push(msg.text());
      }
    });

    await page.goto('/');
    await newRichNote(page);

    // Click Voice directly WITHOUT clicking #note first — card must still insert cleanly.
    await page.locator('#richToolbar [data-rich-action="voice"]').click();
    await expect(page.locator('#voiceRecordBar')).toBeVisible();
    await page.waitForTimeout(1_100);
    await page.locator('#voiceRecordStop').click();

    const wrapper = page.locator('#note figure.padify-voice');
    await expect(wrapper).toHaveCount(1, { timeout: 10_000 });

    // A bare voice card does not inflate the note's word count or pollute Ctrl+F.
    await expect(page.locator('#wordCount [data-wc="words"]')).toHaveText('0');
    await page.keyboard.press('Control+f');
    const findBar = page.locator('.find-bar');
    await expect(findBar).toBeVisible();
    await findBar.locator('.find-bar-input').fill('Transcribe');
    await expect(findBar.locator('.find-bar-count')).toHaveText('No results');
    await findBar.locator('.find-bar-close').click();
    await expect(findBar).toBeHidden();

    // Start playback, trigger a ModelPort repaint with Ctrl+B bold typing, then pause cleanly.
    await wrapper.locator('.padify-voice-btn').click();
    await expect(wrapper).toHaveClass(/voice-playing/, { timeout: 5_000 });

    await page.locator('#note').click();
    await page.keyboard.press('End');
    await page.keyboard.press('Control+b');
    await page.keyboard.type('bold tail');
    await expect(page.locator('#note b')).toContainText('bold tail');

    const rebuiltWrapper = page.locator('#note figure.padify-voice');
    await expect(rebuiltWrapper).toHaveCount(1);
    await expect(rebuiltWrapper).toHaveClass(/voice-playing/, { timeout: 5_000 });

    // Pausing stops playback and retains the elapsed time label (true pause/resume).
    await rebuiltWrapper.locator('.padify-voice-btn').click();
    await expect(rebuiltWrapper).not.toHaveClass(/voice-playing/);
    await expect(rebuiltWrapper.locator('.padify-voice-time')).toHaveText(
      /^\d+:\d{2} \/ \d+:\d{2}$/,
    );

    // Choosing Accurate inside the card chooser updates Settings -> Voice select immediately.
    await rebuiltWrapper.locator('.padify-voice-transcribe').click();
    await page
      .locator('#note .padify-voice-model-option', { hasText: 'Accurate · ~250 MB' })
      .click();
    await page.locator('#note .padify-voice-action', { hasText: 'Transcribe · ~250 MB' }).click();
    await expect(rebuiltWrapper.locator('.padify-voice-transcribe')).toHaveText('Transcript', {
      timeout: 10_000,
    });

    await page.locator('[data-target="#preferencesModal"]').first().click();
    await page.locator('#prefNavVoice').click();
    await expect(page.locator('#transcribeModel')).toHaveValue('accurate');
    await page.locator('#preferencesModal .pref-done-btn').click();

    // Reload keeps the card cleanly without ERR_UNKNOWN_URL_SCHEME console spam.
    await page.reload();
    await expect(page.locator('#note figure.padify-voice')).toHaveCount(1, { timeout: 10_000 });
    expect(schemeErrors).toEqual([]);
  });
});
