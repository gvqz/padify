import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setEditorPort, type EditorPort } from './editor/port';
import { initVoiceTyping, isListening, startVoiceTyping, stopVoiceTyping } from './voice';

interface FakeSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  onresult: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
}

describe('voice typing (Web Speech dictation)', () => {
  let instances: FakeSpeechRecognition[] = [];
  const originalSpeech = (window as { SpeechRecognition?: unknown }).SpeechRecognition;

  beforeEach(() => {
    instances = [];
    document.body.innerHTML = `
      <div id="voiceTypeContainer" hidden>
        <button id="voiceTypeButton" type="button" aria-pressed="false"></button>
      </div>
      <div id="voiceBar" hidden>
        <span id="voiceBarText"></span>
        <button id="voiceBarStop" type="button">Done</button>
      </div>
    `;
    (window as { SpeechRecognition?: unknown }).SpeechRecognition = class {
      lang = '';
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      start = vi.fn();
      stop = vi.fn();
      abort = vi.fn();
      onresult = null;
      onerror = null;
      onend = null;
      onstart = null;
      constructor() {
        instances.push(this);
      }
    };
    initVoiceTyping();
  });

  afterEach(() => {
    stopVoiceTyping();
    (window as { SpeechRecognition?: unknown }).SpeechRecognition = originalSpeech;
    setEditorPort(null as unknown as EditorPort);
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('parks caret via ensureCaretInside before inserting finalized dictation', () => {
    const port = {
      focus: vi.fn(),
      ensureCaretInside: vi.fn(() => true),
      charBeforeCaret: vi.fn(() => ''),
      insertText: vi.fn(() => true),
    } as unknown as EditorPort;
    setEditorPort(port);

    startVoiceTyping();
    expect(isListening()).toBe(true);
    expect(port.ensureCaretInside).toHaveBeenCalledTimes(1);
    expect(instances).toHaveLength(1);

    instances[0]!.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'hello world', confidence: 0.9 } }],
    });

    expect(port.ensureCaretInside).toHaveBeenCalledTimes(3);
    expect(port.insertText).toHaveBeenCalledWith('Hello world ');
  });

  it('stops listening when recording starts and ignores stale SpeechRecognition onend', () => {
    vi.useFakeTimers();
    const port = {
      focus: vi.fn(),
      ensureCaretInside: vi.fn(() => true),
      charBeforeCaret: vi.fn(() => ''),
      insertText: vi.fn(() => true),
    } as unknown as EditorPort;
    setEditorPort(port);

    startVoiceTyping();
    const first = instances[0]!;
    expect(isListening()).toBe(true);

    // Voice recording starts — dictation must stand down and broadcast nothing stale.
    document.dispatchEvent(new CustomEvent('padify:voice-recording-starting'));
    expect(isListening()).toBe(false);

    // Start a fresh session, then simulate the old recognition firing onend late.
    startVoiceTyping();
    const second = instances[1]!;
    first.onend?.();
    vi.advanceTimersByTime(500);
    expect(second.start).toHaveBeenCalledTimes(1);
    expect(first.start).toHaveBeenCalledTimes(1);
  });

  it('does not reset noSpeechStrikes on empty SpeechRecognitionResult events', () => {
    const port = {
      focus: vi.fn(),
      ensureCaretInside: vi.fn(() => true),
      charBeforeCaret: vi.fn(() => ''),
      insertText: vi.fn(() => true),
    } as unknown as EditorPort;
    setEditorPort(port);

    startVoiceTyping();
    const rec = instances[0]!;

    rec.onerror?.({ error: 'no-speech' });
    rec.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: false, 0: { transcript: '   ', confidence: 0 } }],
    });
    rec.onerror?.({ error: 'no-speech' });

    expect(isListening()).toBe(false);
    expect(document.getElementById('voiceBar')?.classList.contains('error')).toBe(true);
  });

  it('stays stopped if SpeechRecognition.start() fires a fatal onerror synchronously', () => {
    const port = {
      focus: vi.fn(),
      ensureCaretInside: vi.fn(() => true),
      charBeforeCaret: vi.fn(() => ''),
      insertText: vi.fn(() => true),
    } as unknown as EditorPort;
    setEditorPort(port);

    const baseCtor = (window as unknown as { SpeechRecognition: new () => FakeSpeechRecognition })
      .SpeechRecognition;
    (window as { SpeechRecognition?: unknown }).SpeechRecognition = class extends baseCtor {
      constructor() {
        super();
        this.start = vi.fn(() => {
          this.onerror?.({ error: 'not-allowed' });
        });
      }
    };

    startVoiceTyping();
    expect(isListening()).toBe(false);
    expect(document.getElementById('voiceBar')?.hasAttribute('hidden')).toBe(true);
  });
});
