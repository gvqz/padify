import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  activeTranscriptionId,
  cancelTranscription,
  getTranscribePhase,
  getTranscriptText,
  onTranscribePhaseChange,
  resetVoiceTranscribeForTests,
  startTranscription,
  type TranscribeDeps,
  type TranscribeWorkerEvent,
  type TranscribeWorkerHandle,
} from './voice-transcribe';
import type { TranscriptRecord } from '../storage/transcripts';

/**
 * The transcription orchestrator, pinned: single-flight, the honest
 * phase ladder (loading → transcribing → done/error), the cancel path
 * (worker dead, waiters rejected, phase back to idle), the unavailable
 * bytes copy, and the stub seam the e2e rides.
 */

interface FakeWorker extends TranscribeWorkerHandle {
  emit(event: TranscribeWorkerEvent): void;
  crash(message: string): void;
  posted(): unknown[];
  wasTerminated(): boolean;
}

function fakeWorker(): FakeWorker {
  const handlers: Array<(event: TranscribeWorkerEvent) => void> = [];
  const errorHandlers: Array<(message: string) => void> = [];
  const posted: unknown[] = [];
  let terminated = false;
  return {
    post: (message) => {
      posted.push(message);
    },
    terminate: () => {
      terminated = true;
    },
    onMessage: (handler) => {
      handlers.push(handler);
    },
    onError: (handler) => {
      errorHandlers.push(handler);
    },
    emit: (event) => {
      for (const handler of handlers) {
        handler(event);
      }
    },
    crash: (message) => {
      for (const handler of errorHandlers) {
        handler(message);
      }
    },
    posted: () => posted,
    wasTerminated: () => terminated,
  };
}

/** Polls until the probe passes — the runs are async by design. */
async function eventually(probe: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) {
      throw new Error('eventually: probe never passed');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function depsWith(worker: FakeWorker, extra: Partial<TranscribeDeps> = {}): TranscribeDeps {
  return {
    createWorker: () => worker,
    preparePcm: async () => new Float32Array(1600),
    loadLocal: async () => new ArrayBuffer(16),
    loadRemote: async () => null,
    storeTranscript: async () => true,
    ...extra,
  };
}

beforeEach(() => {
  resetVoiceTranscribeForTests();
});

afterEach(() => {
  delete (window as { __padifyVoiceTranscribeStub?: unknown }).__padifyVoiceTranscribeStub;
  resetVoiceTranscribeForTests();
});

describe('the happy path', () => {
  it('rides loading → transcribing → done and stores the transcript', async () => {
    const worker = fakeWorker();
    const stored: TranscriptRecord[] = [];
    resetVoiceTranscribeForTests(
      depsWith(worker, { storeTranscript: async (record) => (stored.push(record), true) }),
    );
    const seen: string[] = [];
    onTranscribePhaseChange((id) => seen.push(`${id}:${getTranscribePhase(id).state}`));

    expect(startTranscription('att-1')).toBe('started');
    await eventually(() => worker.posted().length === 1);
    expect(worker.posted()[0]).toMatchObject({ type: 'load', ortDir: '/vendor/ort/' });
    expect(getTranscribePhase('att-1').state).toBe('loading');

    worker.emit({ type: 'status', phase: 'ready' });
    await eventually(() => worker.posted().length === 2);
    expect(getTranscribePhase('att-1').state).toBe('transcribing');

    worker.emit({
      type: 'result',
      id: 'att-1',
      text: '  the standup notes  ',
      model: 'onnx-community/whisper-base',
    });

    await eventually(() => getTranscribePhase('att-1').state === 'idle');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: 'att-1',
      text: 'the standup notes',
      model: 'onnx-community/whisper-base',
    });
    expect(seen).toContain('att-1:loading');
    expect(seen).toContain('att-1:transcribing');
  });

  it('feeds the worker real bytes it decoded', async () => {
    const worker = fakeWorker();
    const prepared: ArrayBuffer[] = [];
    resetVoiceTranscribeForTests(
      depsWith(worker, {
        loadLocal: async () => new ArrayBuffer(64),
        preparePcm: async (bytes) => (prepared.push(bytes), new Float32Array(16000)),
      }),
    );

    startTranscription('att-2');
    await eventually(() => worker.posted().length === 1);
    worker.emit({ type: 'status', phase: 'ready' });
    await eventually(() => worker.posted().length === 2);
    expect(prepared).toHaveLength(1);
    expect(prepared[0].byteLength).toBe(64);
    expect(worker.posted()[1]).toMatchObject({ type: 'transcribe', id: 'att-2' });
    cancelTranscription();
  });
});

describe('the refusal paths', () => {
  it('refuses a second run while one is active', async () => {
    const worker = fakeWorker();
    resetVoiceTranscribeForTests(depsWith(worker));
    expect(startTranscription('att-1')).toBe('started');
    await eventually(() => worker.posted().length === 1);
    expect(startTranscription('att-2')).toBe('busy');
    cancelTranscription();
  });

  it('refuses when the engine cannot start at all', async () => {
    resetVoiceTranscribeForTests({ createWorker: () => null });
    expect(startTranscription('att-1')).toBe('started');
    // The refusal reports through the phase, not an exception.
    await eventually(() => getTranscribePhase('att-1').state === 'error');
    const phase = getTranscribePhase('att-1');
    expect(phase.state === 'error' && phase.message).toMatch(/Web Worker/);
  });
});

describe('the failure paths', () => {
  it('reports an engine error on the attachment that asked for it', async () => {
    const worker = fakeWorker();
    resetVoiceTranscribeForTests(depsWith(worker));
    startTranscription('att-1');
    await eventually(() => worker.posted().length === 1);
    worker.emit({ type: 'status', phase: 'ready' });
    await eventually(() => worker.posted().length === 2);
    worker.emit({ type: 'status', phase: 'error', id: 'att-1', message: 'the encoder choked' });

    await eventually(() => getTranscribePhase('att-1').state === 'error');
    const phase = getTranscribePhase('att-1');
    expect(phase.state === 'error' && phase.message).toBe('the encoder choked');
    expect(startTranscription('att-1')).toBe('started'); // an error is retryable
    cancelTranscription();
  });

  it('says the recording is unavailable when no bytes resolve', async () => {
    const worker = fakeWorker();
    resetVoiceTranscribeForTests(
      depsWith(worker, { loadLocal: async () => null, loadRemote: async () => null }),
    );
    startTranscription('att-1');
    await eventually(() => getTranscribePhase('att-1').state === 'error');
    const phase = getTranscribePhase('att-1');
    expect(phase.state === 'error' && phase.message).toMatch(/isn't on this device yet/);
  });

  it('reports undecodable audio when the prep fails', async () => {
    const worker = fakeWorker();
    resetVoiceTranscribeForTests(
      depsWith(worker, { preparePcm: async () => Promise.reject(new Error('bad container')) }),
    );
    startTranscription('att-1');
    await eventually(() => getTranscribePhase('att-1').state === 'error');
    const phase = getTranscribePhase('att-1');
    expect(phase.state === 'error' && phase.message).toMatch(/couldn't be decoded/);
  });

  it('recovers cleanly when the worker crashes (onerror) and clears activeTranscriptionId before notifying', async () => {
    const worker1 = fakeWorker();
    const worker2 = fakeWorker();
    let created = 0;
    let activeDuringErrorNotice: string | null = 'unset';
    resetVoiceTranscribeForTests(
      depsWith(worker1, {
        createWorker: () => {
          created += 1;
          return created === 1 ? worker1 : worker2;
        },
      }),
    );
    onTranscribePhaseChange((id) => {
      if (getTranscribePhase(id).state === 'error') {
        activeDuringErrorNotice = activeTranscriptionId();
      }
    });

    startTranscription('att-1');
    await eventually(() => worker1.posted().length === 1);
    worker1.crash('worker exploded');

    await eventually(() => getTranscribePhase('att-1').state === 'error');
    expect(worker1.wasTerminated()).toBe(true);
    expect(activeDuringErrorNotice).toBeNull();
    expect(getTranscribePhase('att-1')).toEqual({ state: 'error', message: 'worker exploded' });

    // A crashed worker was evicted — retrying creates a fresh worker.
    expect(startTranscription('att-1')).toBe('started');
    await eventually(() => worker2.posted().length === 1);
    cancelTranscription();
  });

  it('surfaces an early load failure that fires while audio prep is still pending', async () => {
    const worker = fakeWorker();
    let releaseBytes!: (bytes: ArrayBuffer) => void;
    const slowBytes = new Promise<ArrayBuffer>((resolve) => {
      releaseBytes = resolve;
    });
    resetVoiceTranscribeForTests(
      depsWith(worker, {
        loadLocal: () => slowBytes,
      }),
    );

    startTranscription('att-early');
    await eventually(() => worker.posted().length === 1);
    // Worker fails its load BEFORE local bytes finish resolving.
    worker.emit({ type: 'status', phase: 'error', message: 'model download aborted' });
    releaseBytes(new ArrayBuffer(32));

    await eventually(() => getTranscribePhase('att-early').state === 'error');
    expect(getTranscribePhase('att-early')).toEqual({
      state: 'error',
      message: 'model download aborted',
    });
  });
});

describe('cancel', () => {
  it('terminates the worker, rejects the run and returns to idle', async () => {
    const worker = fakeWorker();
    const stored: TranscriptRecord[] = [];
    resetVoiceTranscribeForTests(
      depsWith(worker, { storeTranscript: async (record) => (stored.push(record), true) }),
    );
    startTranscription('att-1');
    await eventually(() => worker.posted().length === 1);

    cancelTranscription();
    expect(worker.wasTerminated()).toBe(true);
    await eventually(() => getTranscribePhase('att-1').state === 'idle');
    expect(stored).toHaveLength(0);

    // A cancelled run frees the lane — a new one may start.
    expect(startTranscription('att-1')).toBe('started');
    await eventually(() => worker.posted().length >= 1);
    cancelTranscription();
  });
});

describe('the session fallback (degraded store)', () => {
  it('keeps the transcript in memory when the sidecar refuses', async () => {
    const worker = fakeWorker();
    resetVoiceTranscribeForTests(depsWith(worker, { storeTranscript: async () => false }));
    (window as { __padifyVoiceTranscribeStub?: unknown }).__padifyVoiceTranscribeStub = {
      text: 'session copy',
    };
    startTranscription('att-1');
    await eventually(() => getTranscribePhase('att-1').state === 'idle');
    expect(await getTranscriptText('att-1')).toBe('session copy');
  });
});

describe('the stub seam', () => {
  it('runs the canned answer without touching the worker', async () => {
    const worker = fakeWorker();
    const stored: TranscriptRecord[] = [];
    resetVoiceTranscribeForTests(
      depsWith(worker, { storeTranscript: async (record) => (stored.push(record), true) }),
    );
    (window as { __padifyVoiceTranscribeStub?: unknown }).__padifyVoiceTranscribeStub = {
      text: 'stubbed words',
      delayMs: 30,
    };
    expect(startTranscription('att-1')).toBe('started');
    await eventually(() => getTranscribePhase('att-1').state === 'idle');
    expect(worker.posted()).toHaveLength(0);
    expect(stored[0]?.text).toBe('stubbed words');
  });

  it('can stub an honest failure', async () => {
    resetVoiceTranscribeForTests(depsWith(fakeWorker()));
    (window as { __padifyVoiceTranscribeStub?: unknown }).__padifyVoiceTranscribeStub = {
      error: 'the model download failed',
    };
    startTranscription('att-1');
    await eventually(() => getTranscribePhase('att-1').state === 'error');
    const phase = getTranscribePhase('att-1');
    expect(phase.state === 'error' && phase.message).toBe('the model download failed');
  });
});

describe('the built-in browser engine', () => {
  it('runs without spawning the Whisper worker and stores transcript under browser/speech-recognition', async () => {
    const worker = fakeWorker();
    const stored: TranscriptRecord[] = [];
    const receivedBytes: number[] = [];
    resetVoiceTranscribeForTests(
      depsWith(worker, {
        loadLocal: async () => new ArrayBuffer(48),
        storeTranscript: async (record) => (stored.push(record), true),
        transcribeBrowser: async (bytes) => {
          receivedBytes.push(bytes.byteLength);
          return '  built in words  ';
        },
      }),
    );

    expect(startTranscription('att-browser', 'browser')).toBe('started');
    await eventually(() => getTranscribePhase('att-browser').state === 'idle');
    expect(worker.posted()).toHaveLength(0);
    expect(receivedBytes).toEqual([48]);
    expect(stored[0]).toMatchObject({
      id: 'att-browser',
      text: 'built in words',
      model: 'browser/speech-recognition',
    });
  });

  it('aborts built-in browser recognition on cancelTranscription', async () => {
    const worker = fakeWorker();
    let aborted = false;
    resetVoiceTranscribeForTests(
      depsWith(worker, {
        transcribeBrowser: (_bytes, signal) =>
          new Promise<string>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              aborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            });
          }),
      }),
    );

    expect(startTranscription('att-browser-cancel', 'browser')).toBe('started');
    await eventually(() => getTranscribePhase('att-browser-cancel').state === 'transcribing');
    cancelTranscription();
    await eventually(() => aborted && getTranscribePhase('att-browser-cancel').state === 'idle');
    expect(activeTranscriptionId()).toBeNull();
  });
});
