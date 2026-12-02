/**
 * The voice card's transcription chrome — chip, panel, insert — pinned
 * through the stub seam: the full loop (click → busy → transcript) runs
 * without the model, and the sanitizer's voice verdict is re-pinned so
 * the chrome can never walk into a stored note.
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

const GOOD_ID = 'att-0123456789abcdef01234567';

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
function mountCard(durationMs = 42_000): HTMLElement {
  document.body.innerHTML = '';
  const host = document.createElement('div');
  host.id = 'note';
  host.innerHTML = `<audio src="${padifyAttRef(GOOD_ID)}" data-duration="${durationMs}"></audio>`;
  document.body.appendChild(host);
  decorateVoiceNotes(host);
  return host.querySelector('figure.padify-voice') as HTMLElement;
}

beforeEach(() => {
  resetVoiceTranscribeForTests();
  resetVoiceNotesForTests();
  initVoiceTranscriptionUI();
});

afterEach(() => {
  delete (window as { __padifyVoiceTranscribeStub?: unknown }).__padifyVoiceTranscribeStub;
  resetVoiceTranscribeForTests();
  resetVoiceNotesForTests();
  document.body.innerHTML = '';
});

describe('the transcribe chip', () => {
  it('decorates every card with the idle affordance', () => {
    const wrapper = mountCard();
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    expect(chip).not.toBeNull();
    expect(chip.textContent).toBe('Transcribe');
    expect(chip.getAttribute('role')).toBe('button');
    expect(chip.getAttribute('tabindex')).toBe('0');
  });

  it('runs the stub loop: busy chip → done chip', async () => {
    const wrapper = mountCard();
    stubTranscribe({ text: 'the heard words', delayMs: 60 });

    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    chip.click();

    await eventually(() => chip.dataset.phase === 'busy');
    expect(chip.textContent).toMatch(/^Transcribing|Loading model/);

    await eventually(() => chip.textContent === 'Transcript');
    expect(chip.classList.contains('voice-chip-done')).toBe(true);
  });

  it('opens the transcript panel from the done chip and closes it', async () => {
    const wrapper = mountCard();
    stubTranscribe({ text: 'the heard words', delayMs: 40 });
    (wrapper.querySelector('.padify-voice-transcribe') as HTMLElement).click();
    await eventually(
      () =>
        (wrapper.querySelector('.padify-voice-transcribe') as HTMLElement).textContent ===
        'Transcript',
    );

    (wrapper.querySelector('.padify-voice-transcribe') as HTMLElement).click();
    await eventually(() => wrapper.querySelector('.padify-voice-transcript') !== null);
    const panel = wrapper.querySelector('.padify-voice-transcript') as HTMLElement;
    expect(wrapper.classList.contains('voice-transcript-open')).toBe(true);
    expect((panel.querySelector('.padify-voice-transcript-text') as HTMLElement).textContent).toBe(
      'the heard words',
    );

    (panel.querySelector('.padify-voice-action') as HTMLElement).click();
    expect(wrapper.querySelector('.padify-voice-transcript')).toBeNull();
    expect(wrapper.classList.contains('voice-transcript-open')).toBe(false);
  });

  it('cancels from the busy chip and returns to idle', async () => {
    const wrapper = mountCard();
    stubTranscribe({ text: 'late words', delayMs: 5_000 });
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    chip.click();
    await eventually(() => chip.dataset.phase === 'busy');

    chip.click();
    await eventually(() => chip.textContent === 'Transcribe');
    expect(chip.dataset.phase).not.toBe('busy');
  });

  it('surfaces an honest failure with a retry', async () => {
    const wrapper = mountCard();
    stubTranscribe({ error: 'the model download failed', delayMs: 30 });
    const chip = wrapper.querySelector('.padify-voice-transcribe') as HTMLElement;
    chip.click();

    await eventually(() => chip.textContent === 'Retry');
    chip.click();
    const panel = wrapper.querySelector('.padify-voice-transcript') as HTMLElement;
    expect((panel.querySelector('.padify-voice-transcript-text') as HTMLElement).textContent).toBe(
      'the model download failed',
    );
    expect(
      [...panel.querySelectorAll('.padify-voice-action')].map((node) => node.textContent),
    ).toEqual(['Try again', 'Dismiss']);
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

  it('rides insertHtml paragraphs for multi-line transcripts', () => {
    const port = fakePort();
    setEditorPort(port);
    expect(insertTranscriptIntoNote('first\n\nsecond')).toBe(true);
    expect(port.insertHtml).toHaveBeenCalledWith('<p>first</p><p>second</p>');
  });

  it('escapes the transcript before offering it as html', () => {
    const port = fakePort();
    setEditorPort(port);
    insertTranscriptIntoNote('a <b> tag & more\nsecond line');
    expect(port.insertHtml).toHaveBeenCalledWith(
      '<p>a &lt;b&gt; tag &amp; more</p><p>second line</p>',
    );
  });

  it('refuses nothing-to-say and no-port', () => {
    setEditorPort(null as unknown as EditorPort);
    expect(insertTranscriptIntoNote('   ')).toBe(false);
    expect(insertTranscriptIntoNote('words')).toBe(false);
  });
});

describe('the sanitizer verdict (storage story)', () => {
  it('keeps only the audio — the chip and the panel are never stored', () => {
    const wrapper = mountCard();
    // Force a panel into the wrapper, the way an open card looks.
    const panel = document.createElement('div');
    panel.className = 'padify-voice-transcript';
    panel.textContent = 'machine words that must never persist';
    wrapper.append(panel);

    // The absorb always walks the WRAPPED card — the figure is what the
    // voice verdict judges, so the pin rides the real shape.
    const stored = sanitizeNoteHtml(`<figure class="padify-voice">${wrapper.innerHTML}</figure>`);
    expect(stored).toBe(`<audio src="${padifyAttRef(GOOD_ID)}" data-duration="42000"></audio>`);
    expect(stored).not.toContain('machine words');
    expect(stored).not.toContain('Transcribe');
  });
});
