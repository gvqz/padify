/**
 * The voice card's transcription chrome — chip, tier chooser, panel,
 * insert — pinned through the stub seam: the full loop (click → choose a
 * tier → busy → transcript) runs without the model, and the sanitizer's
 * voice verdict is re-pinned so the chrome can never walk into a stored
 * note.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decorateVoiceNotes,
  initVoiceTranscriptionUI,
  insertTranscriptIntoNote,
  resetVoiceNotesForTests,
} from './voice-notes';
import { resetVoiceTranscribeForTests } from './voice-transcribe';
import { setEditorPort, type EditorPort } from './port';
import { sanitizeNoteHtml } from './storage-subset';
import { padifyAttRef } from '../../shared/att-refs';
import { getSetting } from '../state/settings';

const GOOD_ID = 'att-0123456789abcdef01234567';
const SECOND_ID = 'att-9876543210fedcba98765432';
const MODEL_SETTING = 'userChosenTranscribeModel';

async function eventually(probe: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) {
      throw new Error('eventually: probe never passed');
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function stubTranscribe(stub: Record<string, unknown>): void {
  (window as { __padifyVoiceTranscribeStub?: unknown }).__padifyVoiceTranscribeStub = stub;
}

/** A card in a live #note host — the phase ripple repaints through it. */
function mountCard(durationMs = 42_000, id: string = GOOD_ID): HTMLElement {
  document.body.innerHTML = '';
  const host = document.createElement('div');
  host.id = 'note';
  host.innerHTML = `<audio src="${padifyAttRef(id)}" data-duration="${durationMs}"></audio>`;
  document.body.appendChild(host);
  decorateVoiceNotes(host);
  return host.querySelector('figure.padify-voice') as HTMLElement;
}

/**
 * The first click opens the TIER CHOOSER (the upgrade's one door) — every
 * loop test drives through it. Returns the chooser panel.
 */
async function openChooser(wrapper: HTMLElement): Promise<HTMLElement> {
  (wrapper.querySelector('.padify-voice-transcribe') as HTMLElement).click();
  await eventually(() => wrapper.querySelector('.padify-voice-model-picker') !== null);
  return wrapper.querySelector('.padify-voice-model-picker')!.parentElement as HTMLElement;
}

async function startFromChooser(wrapper: HTMLElement, row?: HTMLElement): Promise<void> {
  const panel = await openChooser(wrapper);
  if (row) {
    row.click();
  }
  const start = [...panel.querySelectorAll('.padify-voice-action')].find((node) =>
    node.textContent?.startsWith('Transcribe ·'),
  ) as HTMLElement;
  start.click();
}

beforeEach(() => {
  resetVoiceTranscribeForTests();
  resetVoiceNotesForTests();
  initVoiceTranscriptionUI();
  localStorage.removeItem(MODEL_SETTING);
});

afterEach(() => {
  delete (window as { __padifyVoiceTranscribeStub?: unknown }).__padifyVoiceTranscribeStub;
  resetVoiceTranscribeForTests();
  resetVoiceNotesForTests();
  localStorage.removeItem(MODEL_SETTING);
  document.body.innerHTML = '';
});

describe('the transcribe chip', () => {
  it('decorates every card with the idle affordance', () => {
    const wrapper = mountCard();
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    expect(chip).not.toBeNull();
    expect(chip.textContent).toBe('Transcribe');
    expect(chip.tagName).toBe('BUTTON');
    expect(chip.getAttribute('type')).toBe('button');
  });

  it('gates the preload probe off (issue #173 — the console CSP-spam)', () => {
    const host = document.createElement('div');
    host.id = 'note';
    host.innerHTML = `<audio src="${padifyAttRef(GOOD_ID)}" data-duration="42000"></audio>`;
    document.body.appendChild(host);
    decorateVoiceNotes(host);
    // The live card carries the gate; the STORED verdict strips it (the
    // sanitizer test below proves the model never changes).
    expect((host.querySelector('audio') as HTMLElement).getAttribute('preload')).toBe('none');
  });

  it('runs the stub loop: chooser → busy chip → done chip', async () => {
    const wrapper = mountCard();
    stubTranscribe({ text: 'the heard words', delayMs: 60 });
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;

    await startFromChooser(wrapper);

    await eventually(() => chip.dataset.phase === 'busy');
    expect(chip.textContent).toMatch(/^Transcribing|Loading model/);

    await eventually(() => chip.textContent === 'Transcript');
    expect(chip.classList.contains('voice-chip-done')).toBe(true);
  });

  it('the chooser states every rung with honest sizes, gates unavailable engines, and remembers the pick', async () => {
    const wrapper = mountCard();
    stubTranscribe({ text: 'the heard words', delayMs: 60 });
    const panel = await openChooser(wrapper);
    const text = panel.textContent ?? '';
    expect(text).toContain('Browser · No download');
    expect(text).toContain('Quick · ~42 MB');
    expect(text).toContain('Standard · ~77 MB');
    expect(text).toContain('Accurate · ~250 MB');
    // The GB rung speaks GB — and without WebGPU (this jsdom has none) it
    // says so instead of offering a download that would die.
    expect(text).toContain('Max · ~1.6 GB');
    expect(text).toContain('the audio never leaves your browser');
    const rows = [...panel.querySelectorAll('.padify-voice-model-option')];
    expect(rows).toHaveLength(5);
    const browserRow = rows.find((row) => row.textContent?.includes('Browser ·')) as HTMLElement;
    expect(browserRow.getAttribute('aria-disabled')).toBe('true');
    const maxRow = rows.find((row) => row.textContent?.includes('Max ·')) as HTMLElement;
    expect(maxRow.getAttribute('aria-disabled')).toBe('true');
    expect(maxRow.getAttribute('tabindex')).toBe('-1');

    // Pick the accurate rung: the row flips, Start names its size, the
    // choice rides the settings choke point for every recording after.
    const accurate = rows.find((row) => row.textContent?.includes('Accurate ·')) as HTMLElement;
    accurate.click();
    expect(accurate.getAttribute('aria-checked')).toBe('true');
    await startFromChooser(wrapper, accurate);
    await eventually(() => getSetting(MODEL_SETTING) === 'accurate');
  });

  it('picks the built-in browser engine when SpeechRecognition exists and labels the transcript cleanly', async () => {
    (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition = function () {};
    try {
      const wrapper = mountCard();
      stubTranscribe({ text: 'spoken live words', delayMs: 40 });
      const panel = await openChooser(wrapper);
      const rows = [...panel.querySelectorAll('.padify-voice-model-option')];
      const browserRow = rows.find((row) => row.textContent?.includes('Browser ·')) as HTMLElement;
      expect(browserRow.getAttribute('aria-disabled')).toBeNull();
      await startFromChooser(wrapper, browserRow);

      const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
      await eventually(() => chip.textContent === 'Transcript');
      expect(getSetting(MODEL_SETTING)).toBe('browser');
      chip.click();
      await eventually(() => wrapper.querySelector('.padify-voice-transcript') !== null);
      expect(wrapper.querySelector('.padify-voice-transcript')?.textContent).toContain(
        'Via browser (built-in speech recognition)',
      );
    } finally {
      delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
    }
  });

  it('opens the transcript panel from the done chip and closes it', async () => {
    const wrapper = mountCard();
    stubTranscribe({ text: 'the heard words', delayMs: 40 });
    await startFromChooser(wrapper);
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    await eventually(() => chip.textContent === 'Transcript');

    chip.click();
    await eventually(() => wrapper.querySelector('.padify-voice-transcript') !== null);
    const panel = wrapper.querySelector('.padify-voice-transcript') as HTMLElement;
    expect(wrapper.classList.contains('voice-transcript-open')).toBe(true);
    expect((panel.querySelector('.padify-voice-transcript-text') as HTMLElement).textContent).toBe(
      'the heard words',
    );
    // The engine tag names the rung that produced the words.
    expect(panel.textContent).toContain('Via standard (whisper-base)');

    (panel.querySelector('.padify-voice-action') as HTMLElement).click();
    expect(wrapper.querySelector('.padify-voice-transcript')).toBeNull();
    expect(wrapper.classList.contains('voice-transcript-open')).toBe(false);
  });

  it('cancels from the busy chip and returns to idle', async () => {
    const wrapper = mountCard();
    stubTranscribe({ text: 'late words', delayMs: 5_000 });
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    await startFromChooser(wrapper);
    await eventually(() => chip.dataset.phase === 'busy');

    chip.click();
    await eventually(() => chip.textContent === 'Transcribe');
    expect(chip.dataset.phase).not.toBe('busy');
  });

  it('surfaces an honest failure with a retry', async () => {
    const wrapper = mountCard();
    stubTranscribe({ error: 'the model download failed', delayMs: 30 });
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    await startFromChooser(wrapper);

    await eventually(() => chip.textContent === 'Retry');
    chip.click();
    const panel = wrapper.querySelector('.padify-voice-transcript') as HTMLElement;
    expect((panel.querySelector('.padify-voice-transcript-text') as HTMLElement).textContent).toBe(
      'the model download failed',
    );
    expect(
      [...panel.querySelectorAll('.padify-voice-action')].map((node) => node.textContent),
    ).toEqual(['Try again', 'Change engine', 'Dismiss']);
  });

  it('re-transcribe re-runs the remembered engine — the chooser never opens twice', async () => {
    const wrapper = mountCard();
    stubTranscribe({ text: 'the heard words', delayMs: 40 });
    await startFromChooser(wrapper);
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    await eventually(() => chip.textContent === 'Transcript');

    chip.click();
    await eventually(() => wrapper.querySelector('.padify-voice-transcript') !== null);
    const panel = wrapper.querySelector('.padify-voice-transcript') as HTMLElement;
    const rerun = [...panel.querySelectorAll('.padify-voice-action')].find(
      (node) => node.textContent === 'Re-transcribe',
    ) as HTMLElement;
    rerun.click();
    // The choice was made once: the re-run is a silent same-engine run
    // (busy chip), never a second ask. Changing engines is a Settings act.
    await eventually(() => chip.dataset.phase === 'busy');
    expect(wrapper.querySelector('.padify-voice-model-picker')).toBeNull();
    await eventually(() => chip.textContent === 'Transcript');
  });

  it('choose once — a second card with the setting set runs without the chooser', async () => {
    const wrapper = mountCard();
    stubTranscribe({ text: 'first take', delayMs: 30 });
    await startFromChooser(wrapper); // the ONE pick: sets the setting
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    await eventually(() => chip.textContent === 'Transcript');

    // A fresh recording's card (a different attachment, fresh-decorated):
    const second = mountCard(42_000, SECOND_ID);
    const secondChip = second.querySelector('.padify-voice-transcribe') as HTMLElement;
    secondChip.click();
    await eventually(() => secondChip.dataset.phase === 'busy');
    expect(second.querySelector('.padify-voice-model-picker')).toBeNull();
    await eventually(() => secondChip.textContent === 'Transcript');
  });

  it('the busy path never double-opens the chooser after a repaint', async () => {
    const wrapper = mountCard();
    stubTranscribe({ text: 'the heard words', delayMs: 40 });
    await startFromChooser(wrapper);
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    await eventually(() => chip.textContent === 'Transcript');

    // The reader opened the panel; an engine-made repaint (undo, a
    // toolbar format) rebuilds the note — the panel comes BACK, because
    // the interruption never asked the reader to stop reading.
    chip.click();
    await eventually(() => wrapper.querySelector('.padify-voice-transcript') !== null);
    const host = document.getElementById('note') as HTMLElement;
    // A repaint: the bare audio repainted under a fresh decoration pass.
    host.innerHTML = `<audio src="${padifyAttRef(GOOD_ID)}" data-duration="42000"></audio>`;
    decorateVoiceNotes(host);
    const rebuilt = host.querySelector('figure.padify-voice') as HTMLElement;
    await eventually(() => rebuilt.querySelector('.padify-voice-transcript') !== null);
    expect(rebuilt.classList.contains('voice-transcript-open')).toBe(true);
    expect(
      (rebuilt.querySelector('.padify-voice-transcript-text') as HTMLElement).textContent,
    ).toBe('the heard words');
  });

  it('the error panel\u2019s retry pays the remembered engine — never a silent downgrade', async () => {
    const wrapper = mountCard();
    stubTranscribe({ error: 'the model download failed', delayMs: 20 });
    // Pick the accurate rung once (the setting), then fail.
    const rows = [...(await openChooser(wrapper)).querySelectorAll('.padify-voice-model-option')];
    const accurate = rows.find((row) => row.textContent?.includes('Accurate ·')) as HTMLElement;
    await startFromChooser(wrapper, accurate);
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    await eventually(() => chip.textContent === 'Retry');

    chip.click();
    const panel = wrapper.querySelector('.padify-voice-transcript') as HTMLElement;
    const retry = [...panel.querySelectorAll('.padify-voice-action')].find(
      (node) => node.textContent === 'Try again',
    ) as HTMLElement;
    // The retry re-runs the accurate engine: a working stub proves the
    // run went through with the same setting (no chooser re-ask either).
    stubTranscribe({ text: 'second attempt', delayMs: 20 });
    retry.click();
    await eventually(() => chip.dataset.phase === 'busy');
    expect(wrapper.querySelector('.padify-voice-model-picker')).toBeNull();
    await eventually(() => chip.textContent === 'Transcript');
    chip.click();
    await eventually(() => wrapper.querySelector('.padify-voice-transcript') !== null);
    const restored = wrapper.querySelector('.padify-voice-transcript') as HTMLElement;
    expect(
      (restored.querySelector('.padify-voice-transcript-text') as HTMLElement).textContent,
    ).toBe('second attempt');
    expect(restored.textContent).toContain('Via accurate (whisper-small)');
  });

  it('disables Copy and Insert when transcript is empty instead of copying placeholder text', async () => {
    const wrapper = mountCard();
    stubTranscribe({ text: '', delayMs: 20 });
    await startFromChooser(wrapper);
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    await eventually(() => chip.textContent === 'Transcript');

    chip.click();
    await eventually(() => wrapper.querySelector('.padify-voice-transcript') !== null);
    const panel = wrapper.querySelector('.padify-voice-transcript') as HTMLElement;
    const body = panel.querySelector('.padify-voice-transcript-text') as HTMLElement;
    expect(body.textContent).toBe('(nothing was heard)');
    expect(body.classList.contains('is-empty')).toBe(true);

    const copyBtn = [...panel.querySelectorAll<HTMLButtonElement>('.padify-voice-action')].find(
      (b) => b.textContent === 'Copy',
    )!;
    const insertBtn = [...panel.querySelectorAll<HTMLButtonElement>('.padify-voice-action')].find(
      (b) => b.textContent === 'Insert into note',
    )!;
    expect(copyBtn.disabled).toBe(true);
    expect(insertBtn.disabled).toBe(true);
  });

  it('supports Arrow navigation and Escape close inside chooser and transcript panel', async () => {
    const wrapper = mountCard();
    const panel = await openChooser(wrapper);
    const quick = [...panel.querySelectorAll<HTMLElement>('.padify-voice-model-option')].find(
      (row) => row.textContent?.includes('Quick ·'),
    )!;
    quick.click();
    expect(quick.getAttribute('aria-checked')).toBe('true');

    quick.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    const standard = [...panel.querySelectorAll<HTMLElement>('.padify-voice-model-option')].find(
      (row) => row.textContent?.includes('Standard ·'),
    )!;
    expect(standard.getAttribute('aria-checked')).toBe('true');

    standard.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(wrapper.querySelector('.padify-voice-transcript')).toBeNull();
  });

  it('paints Transcript synchronously after hydration without flashing Transcribe', async () => {
    const wrapper = mountCard();
    stubTranscribe({ text: 'cached line', delayMs: 20 });
    await startFromChooser(wrapper);
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    await eventually(() => chip.textContent === 'Transcript');

    // Repaint the bare card — chip should immediately show "Transcript" on frame 0.
    const host = document.getElementById('note') as HTMLElement;
    host.innerHTML = `<audio src="${padifyAttRef(GOOD_ID)}" data-duration="42000"></audio>`;
    decorateVoiceNotes(host);
    const rebuiltChip = host.querySelector('.padify-voice-transcribe') as HTMLElement;
    expect(rebuiltChip.textContent).toBe('Transcript');
    expect(rebuiltChip.classList.contains('voice-chip-done')).toBe(true);
  });

  it('lets Change engine reopen the chooser from the transcript panel', async () => {
    const wrapper = mountCard();
    stubTranscribe({ text: 'some words', delayMs: 20 });
    await startFromChooser(wrapper);
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    await eventually(() => chip.textContent === 'Transcript');

    chip.click();
    await eventually(() => wrapper.querySelector('.padify-voice-transcript') !== null);
    const changeBtn = [...wrapper.querySelectorAll<HTMLButtonElement>('.padify-voice-action')].find(
      (b) => b.textContent === 'Change engine',
    )!;
    changeBtn.click();
    expect(wrapper.querySelector('.padify-voice-model-picker')).not.toBeNull();
  });
});

describe('insert into note', () => {
  function fakePort(): EditorPort & {
    insertText: ReturnType<typeof vi.fn>;
    insertHtml: ReturnType<typeof vi.fn>;
  } {
    return {
      focus: vi.fn(),
      ensureCaretInside: vi.fn(() => true),
      insertText: vi.fn(() => true),
      insertHtml: vi.fn(() => true),
    } as unknown as EditorPort & {
      insertText: ReturnType<typeof vi.fn>;
      insertHtml: ReturnType<typeof vi.fn>;
    };
  }

  it('rides insertText for one line', () => {
    const port = fakePort();
    setEditorPort(port);
    expect(insertTranscriptIntoNote('  one line  ')).toBe(true);
    expect(port.insertText).toHaveBeenCalledWith('one line');
    expect(port.insertHtml).not.toHaveBeenCalled();
  });

  it('rides insertHtml soft breaks for multi-line transcripts (blocks unwrap at carets)', () => {
    const port = fakePort();
    setEditorPort(port);
    expect(insertTranscriptIntoNote('first\n\nsecond')).toBe(true);
    expect(port.insertHtml).toHaveBeenCalledWith('first<br><br>second');
  });

  it('escapes the transcript before offering it as html', () => {
    const port = fakePort();
    setEditorPort(port);
    insertTranscriptIntoNote('a <b> tag & more\nsecond line');
    expect(port.insertHtml).toHaveBeenCalledWith('a &lt;b&gt; tag &amp; more<br>second line');
  });

  it('falls back to the parked caret, then to plain insertText, when insertHtml refuses', () => {
    // insertHtml false once (the atom-adjacent caret trap) → the park +
    // retry runs; the fake answers true on the second call.
    const port = fakePort();
    let htmlCalls = 0;
    port.insertHtml = vi.fn(() => {
      htmlCalls += 1;
      return htmlCalls > 1;
    });
    setEditorPort(port);
    const wrapper = mountCard();
    expect(insertTranscriptIntoNote('first\n\nsecond', wrapper)).toBe(true);
    expect(port.insertHtml).toHaveBeenCalledTimes(2);
    expect(port.insertText).not.toHaveBeenCalled();
  });

  it('refuses nothing-to-say and no-port', () => {
    setEditorPort(null as unknown as EditorPort);
    expect(insertTranscriptIntoNote('   ')).toBe(false);
    expect(insertTranscriptIntoNote('words')).toBe(false);
  });

  it('never leaves the spliced zero-width anchor behind when every html path refuses', () => {
    // The leak this pins: insertHtml refused twice, the plain-text
    // fallback carried the insert — and the ZWSP the caret park spliced
    // stayed in the note as silent content. Plumbing must never persist.
    const port = fakePort();
    port.insertHtml = vi.fn(() => false);
    setEditorPort(port);
    const host = document.createElement('div');
    host.id = 'note';
    host.setAttribute('contenteditable', 'true');
    host.innerHTML = `<audio src="${padifyAttRef(GOOD_ID)}" data-duration="42000"></audio>`;
    document.body.appendChild(host);
    decorateVoiceNotes(host);
    const wrapper = host.querySelector('figure.padify-voice') as HTMLElement;

    expect(insertTranscriptIntoNote('first\nsecond', wrapper)).toBe(true);
    expect(port.insertText).toHaveBeenCalledWith('first\nsecond');
    expect(host.textContent).not.toContain('\u200B');
  });
});

describe('the sanitizer verdict (storage story)', () => {
  it('keeps only the audio — the chip, the panel and the preload gate are never stored', () => {
    const wrapper = mountCard();
    // Force a panel into the wrapper, the way an open card looks.
    const panel = document.createElement('div');
    panel.className = 'padify-voice-transcript';
    panel.textContent = 'machine words that must never persist';
    wrapper.append(panel);

    // The absorb always walks the WRAPPED card — the figure is what the
    // voice verdict judges, so the pin rides the real shape. The live
    // card's preload="none" (the #173 gate) strips away with the chrome.
    const stored = sanitizeNoteHtml(`<figure class="padify-voice">${wrapper.innerHTML}</figure>`);
    expect(stored).toBe(`<audio src="${padifyAttRef(GOOD_ID)}" data-duration="42000"></audio>`);
    expect(stored).not.toContain('machine words');
    expect(stored).not.toContain('Transcribe');
    expect(stored).not.toContain('preload');
  });
});
