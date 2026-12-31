/**
 * The drawing note surface — the canvas lifecycle, pinned.
 *
 * The vendor is mocked ('./canvas' — the lazy island), so these tests pin
 * the SURFACE's half of the contract: the mount lifecycle (wrapper +
 * loading card + lazy import), the announce discipline (the 300 ms
 * trailing debounce, and the equality guard that keeps opens/pans/zooms
 * from ever writing), capture's savedAt stamping and deleted-element
 * filtering, the clear flow (empties the scene, never announces), the
 * reuse path (drawing → drawing keeps the mounted canvas, swaps the
 * scene, clears the history), the teardown (dismiss unmounts, pending
 * announces die), and the read-only refusal for scenes from a newer
 * format version.
 *
 * The registry claims carry over from the scaffold and must still hold:
 * the TYPE-keyed claim, the tasks coexistence, the unknown-type opaque
 * path. The real Excalidraw mount is pinned by the e2e suite
 * (e2e/drawing-canvas.spec.ts); the scene format by scene.test.ts and
 * the vendor pin (scene-pin.test.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The vendor island, faked: every mount lands in the shared `mounts`
// side-channel so tests drive the vendor through its real seam (the
// handle + the options callbacks the surface owns). The `__failNextMount`
// counter simulates the island crashing mid-mount — once per crash, and
// the surface's retry means a persistent crash asks for two (the
// surface's .catch must answer with the honest error card).
vi.mock('./canvas', () => {
  const mounts: RecordedMount[] = [];
  /** How many upcoming mounts must fail — the mount path retries a
   * transient failure once, so a crash-repeats test asks for two. */
  let failNextCount = 0;
  return {
    mounts,
    mountDrawingCanvas: (
      mount: HTMLElement,
      options: RecordedMount['options'],
    ): RecordedMount['handle'] => {
      if (failNextCount > 0) {
        failNextCount -= 1;
        throw new Error('canvas island crash');
      }
      const handle: RecordedMount['handle'] = {
        updateScene: vi.fn(),
        applyRemoteScene: vi.fn(),
        clearHistory: vi.fn(),
        setViewPrefs: vi.fn(),
        rename: vi.fn(),
        scrollToContent: vi.fn(),
        getScene: vi.fn((): { elements: Record<string, unknown>[]; appState: unknown } => ({
          elements: [],
          appState: {},
        })),
        getExportSnapshot: vi.fn(
          (): {
            appState: Record<string, unknown>;
            elements: Record<string, unknown>[];
            files: Record<string, unknown>;
            clipboardSupported: boolean;
          } | null => ({
            appState: { selectedElementIds: {} },
            elements: [],
            files: {},
            clipboardSupported: true,
          }),
        ),
        resolveExportElements: vi.fn(
          (
            _snapshot: unknown,
            _selectionOnly: boolean,
          ): { elements: Record<string, unknown>[]; exportingFrame: unknown } => ({
            elements: [],
            exportingFrame: null,
          }),
        ),
        setExportPrefs: vi.fn(),
        renderExportPreview: vi.fn(async (): Promise<HTMLCanvasElement> =>
          document.createElement('canvas'),
        ),
        exportImage: vi.fn(async (): Promise<void> => undefined),
        exportSceneJSON: vi.fn(async (): Promise<void> => undefined),
        addFiles: vi.fn(),
        getFiles: vi.fn((): Record<string, unknown> => ({})),
        setTheme: vi.fn(),
        unmount: vi.fn(),
      };
      mounts.push({ mount, options, handle });
      return handle;
    },
    renderDrawingImage: vi.fn(async (kind: 'png' | 'svg') =>
      kind === 'svg' ? '<svg xmlns="x"></svg>' : new Blob(['png-bytes'], { type: 'image/png' }),
    ),
    __resetMounts: (): void => {
      mounts.length = 0;
      failNextCount = 0;
    },
    __failNextMount: (): void => {
      failNextCount += 1;
    },
  };
});

vi.mock('../../ui/toast', () => ({
  showToast: vi.fn(),
}));

// The settings choke point, faked at its seam: the device's view
// preferences (view-prefs.ts) persist through two enumerated keys, and
// these tests seed them, assert the writes, and fire the change
// notification — without a storage backend. The real choke point's own
// contract is pinned in src/state/settings.test.ts.
vi.mock('../../state/settings', () => {
  const store = new Map<string, string>();
  const listeners: Array<{ keys: unknown; listener: (change: unknown) => void }> = [];
  const notify = (key: string, value: string | null): void => {
    for (const entry of [...listeners]) {
      const keys = entry.keys;
      if (keys === '*' || (Array.isArray(keys) && keys.includes(key))) {
        entry.listener({ key, value });
      }
    }
  };
  return {
    getSetting: (key: string): string | null => store.get(key) ?? null,
    setSetting: (key: string, value: string): void => {
      store.set(key, value);
      notify(key, value);
    },
    removeSetting: (key: string): void => {
      store.delete(key);
      notify(key, null);
    },
    onChangeSetting: (keys: unknown, listener: (change: unknown) => void): (() => void) => {
      const entry = { keys, listener };
      listeners.push(entry);
      return () => {
        const at = listeners.indexOf(entry);
        if (at >= 0) listeners.splice(at, 1);
      };
    },
    __store: store,
    __reset: (): void => {
      store.clear();
      listeners.length = 0;
    },
  };
});

// The attachment spine, faked at its seam: the surface drives flush and
// hydration through canvas-images.ts, and these tests control both
// directions without a real store (the real-store paths are pinned in
// canvas-images.test.ts).
vi.mock('./canvas-images', () => ({
  flushSceneFiles: vi.fn(async () => []),
  idsNeedingHydration: vi.fn((): string[] => []),
  loadSceneFiles: vi.fn(async () => []),
}));

import { flushSceneFiles, idsNeedingHydration, loadSceneFiles } from './canvas-images';
import { showToast } from '../../ui/toast';
import * as settingsModule from '../../state/settings';
// The tasks surface registers itself for the 'json' kind at import time
// — importing it here is what makes the coexistence test honest.
import '../../features/tasks/note/surface';
import {
  DRAWING_ANNOUNCE_DEBOUNCE_MS,
  DRAWING_ZEN_MODE_CLASS,
  DrawingNoteSurface,
  drawingCanvasIsLive,
  getDrawingExportSession,
} from './surface';
import { DRAWING_SCENE_SOFT_BUDGET_BYTES, emptyDrawingScene, serializeDrawingScene } from './scene';
import { noteSurfaceFor, opaqueNoteSurface } from '../surface';

interface RecordedMount {
  mount: HTMLElement;
  options: {
    initialScene: { elements: Record<string, unknown>[]; appState: Record<string, unknown> };
    theme: string;
    name: string;
    onChange: (scene: { elements: Record<string, unknown>[]; appState: unknown }) => void;
  };
  handle: {
    updateScene: (scene: unknown) => void;
    applyRemoteScene: (scene: unknown) => void;
    clearHistory: () => void;
    setViewPrefs: (prefs: unknown) => void;
    rename: (name: string) => void;
    scrollToContent: () => void;
    getScene: () => { elements: Record<string, unknown>[]; appState: unknown };
    setTheme: (theme: string) => void;
    getExportSnapshot: () => {
      appState: Record<string, unknown>;
      elements: Record<string, unknown>[];
      files: Record<string, unknown>;
      clipboardSupported: boolean;
    } | null;
    resolveExportElements: (
      snapshot: unknown,
      selectionOnly: boolean,
    ) => { elements: Record<string, unknown>[]; exportingFrame: unknown };
    setExportPrefs: (prefs: {
      background?: boolean;
      embedScene?: boolean;
      scale?: 1 | 2 | 3;
      dark?: boolean;
      name?: string;
    }) => void;
    renderExportPreview: (request: unknown) => Promise<HTMLCanvasElement>;
    exportImage: (
      kind: 'png' | 'svg' | 'clipboard',
      name: string,
      elements: Record<string, unknown>[],
      exportingFrame: unknown,
    ) => Promise<void>;
    exportSceneJSON: (name: string) => Promise<void>;
    addFiles: (files: unknown[]) => void;
    getFiles: () => Record<string, unknown>;
    unmount: () => void;
  };
}

const surface = new DrawingNoteSurface();

const sceneWithElements = serializeDrawingScene({
  version: 1,
  savedAt: 1700000000000,
  elements: [{ id: 'a', type: 'rectangle' }],
  appState: { viewBackgroundColor: '#ffffff' },
});

/** A connected host — the mount guard checks isConnected. */
function connectedHost(): HTMLElement {
  const host = document.createElement('div');
  document.body.append(host);
  return host;
}

// The mocked canvas module, reached through the module registry so the
// test and the surface share the exact same mock instance.
import * as canvasModule from './canvas';
const canvasMock = canvasModule as unknown as {
  mounts: RecordedMount[];
  renderDrawingImage: (kind: 'png' | 'svg', scene: unknown) => Promise<unknown>;
  __resetMounts: () => void;
  __failNextMount: () => void;
};
// The mounts side-channel ships on the mocked module itself.
const settingsMock = settingsModule as unknown as {
  __store: Map<string, string>;
  __reset: () => void;
  setSetting: (key: string, value: string) => void;
};

function lastMount(): RecordedMount {
  const last = canvasMock.mounts.at(-1);
  expect(last, 'a canvas mount happened in this test').toBeDefined();
  return last!;
}

/** Flushes the lazy import so the mount lands before assertions. */
async function canvasReady(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  canvasMock.__resetMounts();
  settingsMock.__reset();
});

afterEach(() => {
  // Real timers drop any pending announce; a cleared body detaches the
  // mounts (the next display stands the stale live down by itself).
  vi.useRealTimers();
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

describe('the registry claim', () => {
  it('drawing notes resolve to the drawing surface (type-keyed, ahead of the json kind)', () => {
    expect(noteSurfaceFor({ content: sceneWithElements, noteType: 'drawing' })).toBeInstanceOf(
      DrawingNoteSurface,
    );
  });

  it('tasks notes keep the tasks surface — two json types coexist', () => {
    const tasks = noteSurfaceFor({ content: '{"tasks":[]}', noteType: 'tasks' });
    expect(tasks).not.toBeInstanceOf(DrawingNoteSurface);
    expect(tasks.editable).toBe(true);
  });

  it('an unknown json type stays opaque — this surface claims only ‘drawing’', () => {
    expect(noteSurfaceFor({ content: '{}', noteType: 'kanban' })).toBe(opaqueNoteSurface);
  });

  it('absent note types still resolve to the html surface (the default note)', () => {
    expect(noteSurfaceFor({ content: '<p>hi</p>' }).kind).toBe('html');
    expect(noteSurfaceFor(null).kind).toBe('html');
  });
});

describe('the canvas state', () => {
  it('is editable — the canvas writes the note (the phase-2 flip)', () => {
    expect(surface.editable).toBe(true);
    expect(surface.kind).toBe('json');
  });
});

describe('display — the mount lifecycle', () => {
  it('mounts the wrapper with a loading card, then the canvas island', async () => {
    const host = connectedHost();
    surface.display(host, { content: sceneWithElements, noteType: 'drawing' });

    expect(host.getAttribute('contenteditable')).toBe('false');
    const wrapper = host.querySelector<HTMLElement>('[data-drawing-canvas]');
    expect(wrapper).not.toBeNull();
    expect(wrapper!.querySelector('.unsupported-note')!.textContent).toContain(
      'Opening the canvas',
    );

    await canvasReady();
    const { options } = lastMount();
    expect(options.initialScene.elements).toEqual([{ id: 'a', type: 'rectangle' }]);
    expect(options.initialScene.appState).toEqual({
      viewBackgroundColor: '#ffffff',
      zenModeEnabled: false,
      objectsSnapModeEnabled: false,
    });
    expect(options.theme).toBe('light');
    // The vendor's faces (its export dialogs' file names) speak the
    // display title — the note as the rail calls it.
    expect(options.name).toBe('Drawing');
    expect(wrapper!.querySelector('.unsupported-note')).toBeNull(); // loading card gone
  });

  it('an empty note feeds the canvas an empty scene (the Gen-2 fresh-canvas rule)', async () => {
    const host = connectedHost();
    surface.display(host, { content: '', noteType: 'drawing' });
    await canvasReady();
    expect(lastMount().options.initialScene.elements).toEqual([]);
  });

  it('junk content refuses the canvas — the read-only card, bytes kept verbatim', async () => {
    const host = connectedHost();
    const mountCount = canvasMock.mounts.length;
    surface.display(host, { content: 'not a scene at all', noteType: 'drawing' });
    await canvasReady();

    const card = host.querySelector('.unsupported-note')!;
    expect(card.textContent).toContain('could not be read');
    expect(canvasMock.mounts.length).toBe(mountCount);
    // The data-loss contract: capture answers null for junk bytes, so the
    // tab-switch save (which writes when capture differs from content)
    // can never overwrite the original bytes with an empty scene.
    expect(surface.capture(host)).toBeNull();
  });

  it('a damaged note survives opening it and switching away — the junk-bytes regression', async () => {
    // The Gen-1 data-loss path: truncated bytes mounted an editable empty
    // canvas; the next tab switch captured that empty scene and persisted
    // it, wiping the original without a single edit. Now the damaged note
    // opens as a card, captures null on the junk tab, and a following
    // drawing reuses the stage normally without touching the damaged one.
    const junkHost = connectedHost();
    surface.display(junkHost, { content: '{"version":2,"ele', noteType: 'drawing' });
    expect(surface.capture(junkHost)).toBeNull();

    // The tab switch: a different note takes the stage on another host.
    const goodHost = connectedHost();
    surface.display(goodHost, { content: sceneWithElements, noteType: 'drawing' });
    await canvasReady();
    expect(lastMount().options.initialScene.elements).toEqual([{ id: 'a', type: 'rectangle' }]);

    // Re-opening the damaged note still shows the card, not an empty
    // canvas — the original bytes were never overwritten by anything.
    surface.display(junkHost, { content: '{"version":2,"ele', noteType: 'drawing' });
    expect(junkHost.querySelector('.unsupported-note')!.textContent).toContain('could not be read');
  });

  it('follows the app theme at mount time', async () => {
    document.body.classList.add('dark');
    try {
      const host = connectedHost();
      surface.display(host, { content: '', noteType: 'drawing' });
      await canvasReady();
      expect(lastMount().options.theme).toBe('dark');
    } finally {
      document.body.classList.remove('dark');
    }
  });

  it('follows the app theme LIVE — the island never keeps its own truth', async () => {
    // The visual battery's island-theme finding: a theme flip left the
    // island on its own light state. The owner of truth is the app
    // (theme-controller's padify:theme broadcast); the surface forwards
    // it to the mounted handle, and a flip DURING the lazy chunk's
    // download still reaches the mount (the snapshot is read at mount,
    // not captured at display).
    const host = connectedHost();
    surface.display(host, { content: '', noteType: 'drawing' });
    await canvasReady();
    const { handle } = lastMount();
    expect(lastMount().options.theme).toBe('light');

    document.dispatchEvent(new CustomEvent('padify:theme', { detail: { mode: 'dark' } }));
    expect(handle.setTheme).toHaveBeenCalledWith('dark');

    // A non-mode detail (the controller only ever sends light/dark, but
    // the guard is the point) never reaches the vendor.
    document.dispatchEvent(new CustomEvent('padify:theme', { detail: { mode: 'device' } }));
    expect(handle.setTheme).toHaveBeenCalledTimes(1);

    // And a flip while the chunk is still downloading lands on the
    // mount snapshot — no stale first paint.
    document.body.innerHTML = '';
    const secondHost = connectedHost();
    surface.display(secondHost, { content: '', noteType: 'drawing' });
    document.dispatchEvent(new CustomEvent('padify:theme', { detail: { mode: 'dark' } }));
    await canvasReady();
    expect(lastMount().options.theme).toBe('dark');
    document.body.classList.remove('dark');
  });

  it('a json note of another type takes the opaque card, never the canvas', async () => {
    const host = connectedHost();
    const mountCount = canvasMock.mounts.length;
    surface.display(host, { content: '{"tasks":[]}', noteType: 'tasks' });
    await canvasReady();
    expect(host.querySelector('.unsupported-note')!.textContent).toContain("can't open it yet");
    expect(canvasMock.mounts.length).toBe(mountCount);
  });

  it('a newer format version refuses the canvas — unknown bytes are never editable', async () => {
    const host = connectedHost();
    const newer = serializeDrawingScene({
      version: 9,
      savedAt: 1,
      elements: [{ id: 'x', type: 'rectangle' }],
      appState: {},
    });
    surface.display(host, { content: newer, noteType: 'drawing' });
    await canvasReady();

    const card = host.querySelector('.unsupported-note')!;
    expect(card.textContent).toContain('newer Padify');
    // The opaque discipline for the refused scene: capture stays null, so
    // the bytes can never be rewritten by this build.
    expect(surface.capture(host)).toBeNull();
  });

  it('no note open clears the host and stands the canvas down', async () => {
    const host = connectedHost();
    surface.display(host, { content: '', noteType: 'drawing' });
    await canvasReady();
    surface.display(host, null);
    expect(host.textContent).toBe('');
    expect(surface.capture(host)).toBeNull();
  });

  it('an island crash swaps the loading card for an honest error card', async () => {
    // The mount path retries a failure ONCE (R3's open-glitch work: a
    // transient chunk-fetch failure recovers in place) — so the crash
    // must repeat to reach the card. The fake fails both attempts.
    canvasMock.__failNextMount();
    canvasMock.__failNextMount();
    const host = connectedHost();
    surface.display(host, { content: sceneWithElements, noteType: 'drawing' });
    await vi.advanceTimersByTimeAsync(10);
    expect(host.querySelector('.unsupported-note')).toBeNull(); // still retrying
    await vi.advanceTimersByTimeAsync(500);
    expect(host.querySelector('.unsupported-note')!.textContent).toContain('could not load');
    // The card carries the Retry action — the deterministic hard refresh
    // through the service worker (a deploy had renamed the chunk the
    // running tab holds; no in-tab retry can fetch a name that is gone).
    const retry = host.querySelector<HTMLButtonElement>('.unsupported-note-action');
    expect(retry?.textContent).toBe('Retry');
    // The refused note stays honest: with no canvas there is nothing new
    // to save, and capture answers the fed bytes EXACTLY — a save against
    // them is a no-op, never a rewrite.
    expect(surface.capture(host)).toBe(sceneWithElements);
  });
});

describe('view preferences — the device’s, never the scene’s', () => {
  // The 2026-12-31 reversal of R2: zen mode and snap-to-objects are the
  // DEVICE's. The scene whitelist no longer carries them, the surface
  // overlays the device's stored choice onto every scene it hands the
  // vendor, the vendor's own toggle writes the choice back through the
  // settings choke point, and a remote scene can never flip it.
  /** Bytes saved before the reversal still carry zen — they paint nothing. */
  const legacyZenScene = JSON.stringify({
    version: 1,
    savedAt: 1700000000000,
    elements: [],
    appState: { zenModeEnabled: true, objectsSnapModeEnabled: true },
  });
  const deviceViewOff = { zenModeEnabled: false, objectsSnapModeEnabled: false };
  const deviceViewOn = { zenModeEnabled: true, objectsSnapModeEnabled: false };
  const seedZen = (on: boolean): void => {
    settingsMock.__store.set('userChosenDrawingZenMode', String(on));
  };

  it('legacy bytes with zen on paint nothing — a device that never chose is not zen', async () => {
    const host = connectedHost();
    surface.display(host, { content: legacyZenScene, noteType: 'drawing' });
    await canvasReady();
    expect(host.classList.contains(DRAWING_ZEN_MODE_CLASS)).toBe(false);
    expect(lastMount().options.initialScene.appState).toEqual(deviceViewOff);
    surface.display(host, null);
  });

  it('the device’s stored choice paints the state class at mount and rides into the vendor', async () => {
    seedZen(true);
    const host = connectedHost();
    surface.display(host, { content: sceneWithElements, noteType: 'drawing' });
    await canvasReady();
    expect(host.classList.contains(DRAWING_ZEN_MODE_CLASS)).toBe(true);
    expect(lastMount().options.initialScene.appState).toEqual({
      viewBackgroundColor: '#ffffff',
      ...deviceViewOn,
    });
    surface.display(host, null);
  });

  it('the vendor’s toggle writes the device setting, answers the shell, and saves nothing', async () => {
    const host = connectedHost();
    const inputs: string[] = [];
    host.addEventListener('input', () => inputs.push('input'));
    surface.display(host, { content: sceneWithElements, noteType: 'drawing' });
    await canvasReady();
    const { options } = lastMount();

    // The vendor reports the WHOLE appState every time — the fed content
    // keys ride along, only the view preference moves.
    const fedElements = [{ id: 'a', type: 'rectangle' }];
    const reported = (view: Record<string, unknown>): Record<string, unknown> => ({
      viewBackgroundColor: '#ffffff',
      ...view,
    });
    options.onChange({ elements: fedElements, appState: reported({ zenModeEnabled: true }) });
    expect(host.classList.contains(DRAWING_ZEN_MODE_CLASS)).toBe(true);
    expect(settingsMock.__store.get('userChosenDrawingZenMode')).toBe('true');
    expect(settingsMock.__store.has('userChosenDrawingSnapToObjects')).toBe(false); // unchanged keys are not written

    options.onChange({ elements: fedElements, appState: reported({ zenModeEnabled: false }) });
    expect(host.classList.contains(DRAWING_ZEN_MODE_CLASS)).toBe(false);
    expect(settingsMock.__store.get('userChosenDrawingZenMode')).toBe('false');

    // Snap-to-objects rides the same seam, without a shell answer.
    options.onChange({
      elements: fedElements,
      appState: reported({ objectsSnapModeEnabled: true }),
    });
    expect(settingsMock.__store.get('userChosenDrawingSnapToObjects')).toBe('true');

    // A view toggle is not an edit: nothing announces, the bytes are the fed bytes.
    await vi.advanceTimersByTimeAsync(DRAWING_ANNOUNCE_DEBOUNCE_MS + 5);
    expect(inputs).toEqual([]);
    expect(surface.capture(host)).toBe(sceneWithElements);
    surface.display(host, null);
  });

  it('a remote scene never flips the device’s zen — the apply overlays the device’s choice', async () => {
    seedZen(true);
    const host = connectedHost();
    surface.display(host, { content: sceneWithElements, noteType: 'drawing' });
    await canvasReady();
    const { handle } = lastMount();

    const incoming = serializeDrawingScene({
      version: 1,
      savedAt: 1700000000001,
      elements: [
        { id: 'a', type: 'rectangle' },
        { id: 'b', type: 'ellipse' },
      ],
      appState: { viewBackgroundColor: '#000000' },
    });
    expect(surface.applyRemote(host, { content: incoming, noteType: 'drawing' })).toBe(true);
    expect(handle.applyRemoteScene).toHaveBeenCalledWith(
      expect.objectContaining({ appState: { viewBackgroundColor: '#000000', ...deviceViewOn } }),
    );
    expect(host.classList.contains(DRAWING_ZEN_MODE_CLASS)).toBe(true);
    expect(settingsMock.__store.get('userChosenDrawingZenMode')).toBe('true');
    surface.display(host, null);
  });

  it('the settings follow: a choice changed underneath the canvas reaches the vendor live', async () => {
    seedZen(true);
    const host = connectedHost();
    surface.display(host, { content: sceneWithElements, noteType: 'drawing' });
    await canvasReady();
    const { handle } = lastMount();
    expect(host.classList.contains(DRAWING_ZEN_MODE_CLASS)).toBe(true);

    // Another writer flips the device's choice while the canvas is live.
    settingsMock.setSetting('userChosenDrawingZenMode', 'false');
    expect(host.classList.contains(DRAWING_ZEN_MODE_CLASS)).toBe(false);
    expect(handle.setViewPrefs).toHaveBeenCalledWith(deviceViewOff);
    // And back.
    settingsMock.setSetting('userChosenDrawingZenMode', 'true');
    expect(host.classList.contains(DRAWING_ZEN_MODE_CLASS)).toBe(true);
    expect(handle.setViewPrefs).toHaveBeenLastCalledWith(deviceViewOn);

    // Standing down detaches the follow — a later change touches nothing.
    surface.dismiss(host);
    vi.mocked(handle.setViewPrefs).mockClear();
    settingsMock.setSetting('userChosenDrawingZenMode', 'false');
    expect(handle.setViewPrefs).not.toHaveBeenCalled();
    expect(host.classList.contains(DRAWING_ZEN_MODE_CLASS)).toBe(false);
  });

  it('a drawing → drawing switch keeps the device’s view — the new note’s bytes have no say', async () => {
    seedZen(true);
    const host = connectedHost();
    surface.display(host, { content: sceneWithElements, noteType: 'drawing', id: 'n1' });
    await canvasReady();
    const { handle } = lastMount();

    surface.display(host, { content: legacyZenScene, noteType: 'drawing', id: 'n2' });
    expect(host.classList.contains(DRAWING_ZEN_MODE_CLASS)).toBe(true);
    expect(handle.updateScene).toHaveBeenCalledWith(
      expect.objectContaining({ appState: deviceViewOn }),
    );
    surface.display(host, null);
  });

  it('clear empties the scene and keeps the device’s view — a view is not the drawing', async () => {
    seedZen(true);
    const host = connectedHost();
    surface.display(host, { content: sceneWithElements, noteType: 'drawing' });
    await canvasReady();

    surface.clear(host);
    expect(lastMount().handle.updateScene).toHaveBeenLastCalledWith({
      elements: [],
      appState: deviceViewOn,
    });
    expect(host.classList.contains(DRAWING_ZEN_MODE_CLASS)).toBe(true);
  });
});

describe('the announce contract — debounce + equality guard', () => {
  it('a real edit announces one input event, 300 ms after the last change', async () => {
    const host = connectedHost();
    const inputs: string[] = [];
    host.addEventListener('input', () => inputs.push('input'));

    surface.display(host, { content: '', noteType: 'drawing' });
    await canvasReady();
    const { options } = lastMount();

    // The vendor fires onChange for every pointer twitch; two rapid ones
    // coalesce into the one trailing announce.
    options.onChange({ elements: [{ id: 'a', type: 'rectangle' }], appState: {} });
    options.onChange({
      elements: [
        { id: 'a', type: 'rectangle' },
        { id: 'b', type: 'ellipse' },
      ],
      appState: {},
    });
    await vi.advanceTimersByTimeAsync(DRAWING_ANNOUNCE_DEBOUNCE_MS - 1);
    expect(inputs).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(inputs).toEqual(['input']);
  });

  it('pan/zoom/selection never write — byte-identical scenes stay quiet', async () => {
    const host = connectedHost();
    const inputs: string[] = [];
    host.addEventListener('input', () => inputs.push('input'));

    surface.display(host, { content: sceneWithElements, noteType: 'drawing' });
    await canvasReady();
    const { options } = lastMount();

    // The same scene, re-reported with view-state noise the whitelist
    // drops at serialization: serialize(feed) === fed bytes → no announce.
    options.onChange({
      elements: [{ id: 'a', type: 'rectangle' }],
      appState: { viewBackgroundColor: '#ffffff', scrollX: 999, selectedElementIds: {} },
    });
    await vi.advanceTimersByTimeAsync(DRAWING_ANNOUNCE_DEBOUNCE_MS + 5);
    expect(inputs).toEqual([]);
  });

  it('a pending announce dies with the surface — no event reaches the next painter', async () => {
    const host = connectedHost();
    const inputs: string[] = [];
    host.addEventListener('input', () => inputs.push('input'));

    surface.display(host, { content: '', noteType: 'drawing' });
    await canvasReady();
    lastMount().options.onChange({
      elements: [{ id: 'a', type: 'rectangle' }],
      appState: {},
    });

    surface.dismiss(host); // the painter changes mid-debounce
    await vi.advanceTimersByTimeAsync(DRAWING_ANNOUNCE_DEBOUNCE_MS + 5);
    expect(inputs).toEqual([]);
    expect(lastMount().handle.unmount).toHaveBeenCalled();
  });

  it('the guard reads content, not bytes — volatile-field churn stays silent', async () => {
    // The vendor mutates elements in place (fractional-index repair bumps
    // version and versionNonce; WebKit reports the scene again at mount).
    // Nobody edited anything; a byte comparison would file a save, the
    // save would push, and the push would read as a divergence on every
    // other device.
    const host = connectedHost();
    const inputs: string[] = [];
    host.addEventListener('input', () => inputs.push('input'));
    const fed = serializeDrawingScene({
      version: 1,
      savedAt: 1_700_000_000_000,
      elements: [{ id: 'a', type: 'rectangle', version: 2, versionNonce: 7, index: 'a0' }],
      appState: {},
    });
    surface.display(host, { content: fed, noteType: 'drawing' });
    await canvasReady();
    const { options } = lastMount();

    options.onChange({
      elements: [
        { id: 'a', type: 'rectangle', version: 3, versionNonce: 99, updated: 5, index: 'a0' },
      ],
      appState: {},
    });
    await vi.advanceTimersByTimeAsync(DRAWING_ANNOUNCE_DEBOUNCE_MS + 5);
    expect(inputs).toEqual([]);
    // A capture agrees: the fed bytes, not the churned ones.
    expect(surface.capture(host)).toBe(fed);
  });

  it('a z-order change is an edit — the index is content, it announces', async () => {
    const host = connectedHost();
    const inputs: string[] = [];
    host.addEventListener('input', () => inputs.push('input'));
    surface.display(host, {
      content: serializeDrawingScene({
        version: 1,
        savedAt: 1_700_000_000_000,
        elements: [{ id: 'a', type: 'rectangle', version: 2, index: 'a0' }],
        appState: {},
      }),
      noteType: 'drawing',
    });
    await canvasReady();
    lastMount().options.onChange({
      elements: [{ id: 'a', type: 'rectangle', version: 3, index: 'a1' }],
      appState: {},
    });
    await vi.advanceTimersByTimeAsync(DRAWING_ANNOUNCE_DEBOUNCE_MS + 1);
    expect(inputs).toEqual(['input']);
  });

  it('after a silent normalization, a real edit announces and carries the normalized bytes', async () => {
    const host = connectedHost();
    surface.display(host, { content: sceneWithElements, noteType: 'drawing' });
    await canvasReady();
    const { options } = lastMount();
    // Normalization first (quiet)…
    options.onChange({
      elements: [{ id: 'a', type: 'rectangle', version: 9, versionNonce: 9 }],
      appState: { viewBackgroundColor: '#ffffff' },
    });
    // …then the user's stroke.
    options.onChange({
      elements: [
        { id: 'a', type: 'rectangle', version: 9, versionNonce: 9 },
        { id: 'b', type: 'ellipse', version: 1 },
      ],
      appState: { viewBackgroundColor: '#ffffff' },
    });
    await vi.advanceTimersByTimeAsync(DRAWING_ANNOUNCE_DEBOUNCE_MS + 1);
    const captured = JSON.parse(surface.capture(host)!) as { elements: { id: string }[] };
    expect(captured.elements.map((element) => element.id)).toEqual(['a', 'b']);
  });
});

describe('applyRemote — a change from elsewhere lands quietly', () => {
  const sceneWith = (ids: string[]): string =>
    serializeDrawingScene({
      version: 1,
      savedAt: 1_700_000_000_000,
      elements: ids.map((id) => ({
        id,
        type: 'rectangle',
        version: 1,
        versionNonce: 1,
        index: `a${id}`,
      })),
      appState: { viewBackgroundColor: '#ffffff' },
    });

  it('lands through the vendor remote path — no history wipe, no re-feed, baseline moved', async () => {
    const host = connectedHost();
    const inputs: string[] = [];
    host.addEventListener('input', () => inputs.push('input'));

    surface.display(host, { content: sceneWith(['a']), noteType: 'drawing' });
    await canvasReady();
    const { handle } = lastMount();

    expect(surface.applyRemote(host, { content: sceneWith(['a', 'b']), noteType: 'drawing' })).toBe(
      true,
    );
    expect(handle.applyRemoteScene).toHaveBeenCalledTimes(1);
    expect(handle.applyRemoteScene).toHaveBeenCalledWith(
      expect.objectContaining({
        elements: expect.arrayContaining([
          expect.objectContaining({ id: 'a' }),
          expect.objectContaining({ id: 'b' }),
        ]),
      }),
    );
    // The note-switch repaint is what these two calls mean — a remote
    // change is not a note switch.
    expect(handle.clearHistory).not.toHaveBeenCalled();
    expect(handle.updateScene).not.toHaveBeenCalled();

    // The baseline moved with the applied scene: a capture right after
    // answers the model's own bytes — nothing to save, nothing announced.
    const incoming = sceneWith(['a', 'b']);
    expect(surface.capture(host)).toBe(incoming);
    vi.mocked(handle.getScene).mockReturnValue({ elements: [], appState: {} });
    await vi.advanceTimersByTimeAsync(DRAWING_ANNOUNCE_DEBOUNCE_MS + 5);
    expect(inputs).toEqual([]);
  });

  it('keeps a stroke still in flight — the live scene is reconciled, never replaced', async () => {
    const host = connectedHost();
    surface.display(host, { content: sceneWith(['a']), noteType: 'drawing' });
    await canvasReady();
    const { options, handle } = lastMount();

    // The user is mid-stroke: the vendor reported a new element the
    // announce debounce has not captured into the model yet.
    options.onChange({
      elements: [
        { id: 'a', type: 'rectangle', version: 1 },
        { id: 'mine', type: 'freedraw', version: 1 },
      ],
      appState: {},
    });

    expect(
      surface.applyRemote(host, { content: sceneWith(['a', 'theirs']), noteType: 'drawing' }),
    ).toBe(true);
    const applied = vi.mocked(handle.applyRemoteScene).mock.calls[0]![0] as {
      elements: { id: string }[];
    };
    expect(applied.elements.map((element) => element.id).sort()).toEqual(['a', 'mine', 'theirs']);
    // The capture carries every side's work — the in-flight stroke rides
    // the next push beside the remote one.
    expect(
      JSON.parse(surface.capture(host)!)
        .elements.map((e: { id: string }) => e.id)
        .sort(),
    ).toEqual(['a', 'mine', 'theirs']);
  });

  it('a colliding index is re-keyed before the vendor sees it — nothing to repair, nothing to announce', async () => {
    // Both devices drew after the same tail, so the in-flight stroke here
    // and the remote stroke carry ONE index. The vendor repairs a
    // duplicate in place at every scene replacement, and the moved index
    // is content — the guard would file a save nobody made. The apply
    // hands the vendor a scene it keeps as-is instead.
    const host = connectedHost();
    const inputs: string[] = [];
    host.addEventListener('input', () => inputs.push('input'));
    const fed = serializeDrawingScene({
      version: 1,
      savedAt: 1_700_000_000_000,
      elements: [{ id: 'a', type: 'rectangle', version: 1, versionNonce: 1, index: 'a0' }],
      appState: {},
    });
    surface.display(host, { content: fed, noteType: 'drawing' });
    await canvasReady();
    const { options, handle } = lastMount();
    // The in-flight stroke — reported by the vendor, not yet captured.
    options.onChange({
      elements: [
        { id: 'a', type: 'rectangle', version: 1, versionNonce: 1, index: 'a0' },
        { id: 'mine', type: 'freedraw', version: 1, versionNonce: 2, index: 'a1' },
      ],
      appState: {},
    });

    expect(
      surface.applyRemote(host, {
        content: serializeDrawingScene({
          version: 1,
          savedAt: 1_700_000_000_001,
          elements: [
            { id: 'a', type: 'rectangle', version: 1, versionNonce: 1, index: 'a0' },
            { id: 'theirs', type: 'freedraw', version: 1, versionNonce: 3, index: 'a1' },
          ],
          appState: {},
        }),
        noteType: 'drawing',
      }),
    ).toBe(true);
    const applied = vi.mocked(handle.applyRemoteScene).mock.calls[0]![0] as {
      elements: { id: string; index: string }[];
    };
    const keys = applied.elements.map((element) => element.index);
    expect(applied.elements.map((element) => element.id)).toEqual(['a', 'mine', 'theirs']);
    expect(keys.every((key, i) => i === 0 || keys[i - 1]! < key)).toBe(true);

    // The vendor reports the scene back with its volatile fields moved —
    // no repair happened, so the content is what was applied: silence.
    options.onChange({
      elements: applied.elements.map((element) => ({ ...element, version: 2, versionNonce: 9 })),
      appState: {},
    });
    await vi.advanceTimersByTimeAsync(DRAWING_ANNOUNCE_DEBOUNCE_MS + 5);
    expect(inputs).toEqual([]);
  });

  it('a remote scene arriving mid-gesture waits for pointer-up', async () => {
    const host = connectedHost();
    surface.display(host, { content: sceneWith(['a']), noteType: 'drawing' });
    await canvasReady();
    const { mount, handle } = lastMount();

    mount.dispatchEvent(new Event('pointerdown'));
    expect(surface.applyRemote(host, { content: sceneWith(['a', 'b']), noteType: 'drawing' })).toBe(
      true,
    );
    expect(handle.applyRemoteScene).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('pointerup'));
    expect(handle.applyRemoteScene).toHaveBeenCalledTimes(1);
    expect(handle.applyRemoteScene).toHaveBeenCalledWith(
      expect.objectContaining({
        elements: expect.arrayContaining([expect.objectContaining({ id: 'b' })]),
      }),
    );
  });

  it('declines when there is no live canvas or the bytes are not a scene', async () => {
    const stranger = connectedHost();
    expect(surface.applyRemote(stranger, { content: sceneWith(['a']), noteType: 'drawing' })).toBe(
      false,
    );

    const host = connectedHost();
    surface.display(host, { content: sceneWith(['a']), noteType: 'drawing' });
    await canvasReady();
    expect(surface.applyRemote(host, { content: 'not a scene', noteType: 'drawing' })).toBe(false);
    expect(surface.applyRemote(host, { content: sceneWith(['a']), noteType: 'tasks' })).toBe(false);
    expect(lastMount().handle.applyRemoteScene).not.toHaveBeenCalled();
  });

  it('the vendor onChange for the apply itself never announces', async () => {
    const host = connectedHost();
    const inputs: string[] = [];
    host.addEventListener('input', () => inputs.push('input'));
    surface.display(host, { content: sceneWith(['a']), noteType: 'drawing' });
    await canvasReady();
    const { options } = lastMount();

    const incoming = sceneWith(['a', 'b']);
    surface.applyRemote(host, { content: incoming, noteType: 'drawing' });
    // The vendor reports the scene it just applied (syncInvalidIndices
    // and friends) — identical content, nothing to announce.
    options.onChange({
      elements: [
        { id: 'a', type: 'rectangle', version: 1, index: 'aa' },
        { id: 'b', type: 'rectangle', version: 1, index: 'ab' },
      ],
      appState: { viewBackgroundColor: '#ffffff' },
    });
    await vi.advanceTimersByTimeAsync(DRAWING_ANNOUNCE_DEBOUNCE_MS + 5);
    expect(inputs).toEqual([]);
  });

  it('a remote scene that waited through a gesture dies with the note it belonged to', async () => {
    // The stale-scene leak: a scene parks in pendingRemote mid-gesture, and
    // the stage then moves to ANOTHER drawing (a keyboard switch, the open
    // note deleted elsewhere) before the pointer comes up. The pending
    // scene is note one's — applied on pointer-up it would union note one's
    // strokes onto note two's canvas, and the next capture would persist
    // them into note two.
    const host = connectedHost();
    surface.display(host, { content: sceneWith(['a']), noteType: 'drawing', id: 'n1' });
    await canvasReady();
    const { mount, handle } = lastMount();

    mount.dispatchEvent(new Event('pointerdown'));
    expect(surface.applyRemote(host, { content: sceneWith(['a', 'b']), noteType: 'drawing' })).toBe(
      true,
    );
    expect(handle.applyRemoteScene).not.toHaveBeenCalled();

    // Mid-gesture, the stage moves to note two (the reuse path — the same
    // mounted canvas, a fresh scene).
    surface.display(host, { content: sceneWith(['z']), noteType: 'drawing', id: 'n2' });
    vi.mocked(handle.applyRemoteScene).mockClear();

    // The gesture ends — on another note's canvas now.
    window.dispatchEvent(new Event('pointerup'));
    expect(handle.applyRemoteScene).not.toHaveBeenCalled();
    expect(
      JSON.parse(surface.capture(host)!)
        .elements.map((e: { id: string }) => e.id)
        .sort(),
    ).toEqual(['z']);
  });

  it('standing the canvas down detaches the gesture listeners', async () => {
    const host = connectedHost();
    surface.display(host, { content: sceneWith(['a']), noteType: 'drawing' });
    await canvasReady();
    const { mount, handle } = lastMount();

    surface.dismiss(host);
    // A late pointer-up from the dead instance must not touch anything.
    mount.dispatchEvent(new Event('pointerdown'));
    window.dispatchEvent(new Event('pointerup'));
    expect(handle.applyRemoteScene).not.toHaveBeenCalled();
    expect(surface.applyRemote(host, { content: sceneWith(['a', 'b']), noteType: 'drawing' })).toBe(
      false,
    );
  });
});

describe('capture — the savedAt discipline', () => {
  it('answers null before any canvas belongs to this host', () => {
    expect(surface.capture(document.createElement('div'))).toBeNull();
  });

  it('a clean note answers its own fed bytes — opening never writes', async () => {
    const host = connectedHost();
    surface.display(host, { content: sceneWithElements, noteType: 'drawing' });
    await canvasReady();
    // Even after the vendor reports the same scene back (its mount-time
    // onChange), capture must reproduce the fed bytes exactly.
    lastMount().options.onChange({
      elements: [{ id: 'a', type: 'rectangle' }],
      appState: { viewBackgroundColor: '#ffffff' },
    });
    expect(surface.capture(host)).toBe(sceneWithElements);
  });

  it('a changed scene answers fresh bytes with a new savedAt stamp', async () => {
    vi.setSystemTime(new Date('2026-01-02T00:00:00Z'));
    const host = connectedHost();
    surface.display(host, { content: '', noteType: 'drawing' });
    await canvasReady();
    lastMount().options.onChange({
      elements: [{ id: 'a', type: 'rectangle', text: 'hi' }],
      appState: {},
    });

    const captured = surface.capture(host);
    expect(captured).not.toBeNull();
    const parsed = JSON.parse(captured!) as { savedAt: number; elements: unknown[] };
    expect(parsed.savedAt).toBe(Date.now());
    expect(parsed.elements).toEqual([{ id: 'a', type: 'rectangle', text: 'hi' }]);
  });

  it('a save after the announce carries the stamp of the edit, not of the last feed', async () => {
    // The common rhythm: the vendor reports the edit, the 300 ms announce
    // commits it, the app's persist captures ~700 ms later. The announce
    // used to re-serialize with the LAST FEED's stamp, so a note opened
    // weeks ago kept saving with the old savedAt — "stamp at save" only
    // held when a capture happened to beat the debounce.
    const fedAt = Date.parse('2026-01-01T00:00:00Z');
    vi.setSystemTime(new Date(fedAt));
    const host = connectedHost();
    surface.display(host, {
      content: serializeDrawingScene({
        version: 1,
        savedAt: fedAt,
        elements: [{ id: 'a', type: 'rectangle' }],
        appState: {},
      }),
      noteType: 'drawing',
    });
    await canvasReady();

    const editedAt = Date.parse('2026-02-15T12:00:00Z');
    vi.setSystemTime(new Date(editedAt));
    lastMount().options.onChange({
      elements: [
        { id: 'a', type: 'rectangle' },
        { id: 'b', type: 'ellipse' },
      ],
      appState: {},
    });
    await vi.advanceTimersByTimeAsync(DRAWING_ANNOUNCE_DEBOUNCE_MS + 1); // the announce lands

    vi.setSystemTime(new Date(Date.parse('2026-02-15T12:00:01Z')));
    const captured = surface.capture(host)!;
    const parsed = JSON.parse(captured) as { savedAt: number; elements: unknown[] };
    // Stamped when the edit landed (the announce fires one debounce after
    // the last change) — weeks after the feed, a second before this capture.
    expect(parsed.savedAt).toBeGreaterThanOrEqual(editedAt);
    expect(parsed.savedAt).toBeLessThan(Date.parse('2026-02-15T12:00:01Z'));
    // And the bytes are the announce's own — a second capture is byte-stable.
    expect(surface.capture(host)).toBe(captured);
    expect(parsed.elements).toEqual([
      { id: 'a', type: 'rectangle' },
      { id: 'b', type: 'ellipse' },
    ]);
  });

  it('deleted elements (the undo ghost trail) never persist', async () => {
    const host = connectedHost();
    surface.display(host, { content: '', noteType: 'drawing' });
    await canvasReady();
    lastMount().options.onChange({
      elements: [
        { id: 'a', type: 'rectangle' },
        { id: 'ghost', type: 'rectangle', isDeleted: true },
      ],
      appState: {},
    });
    const parsed = JSON.parse(surface.capture(host)!) as { elements: { id: string }[] };
    expect(parsed.elements.map((element) => element.id)).toEqual(['a']);
  });

  it('warns once when a scene passes the soft byte budget, then resets', async () => {
    const host = connectedHost();
    surface.display(host, { content: '', noteType: 'drawing' });
    await canvasReady();

    const oversizedElements = () => [
      { id: 'a', type: 'text', text: 'x'.repeat(DRAWING_SCENE_SOFT_BUDGET_BYTES) },
    ];
    lastMount().options.onChange({ elements: oversizedElements(), appState: {} });
    expect(surface.capture(host)!.length).toBeGreaterThan(DRAWING_SCENE_SOFT_BUDGET_BYTES);
    expect(showToast).toHaveBeenCalledTimes(1);

    // Back under budget the flag resets — a future trip warns again.
    lastMount().options.onChange({ elements: [{ id: 'a', type: 'rectangle' }], appState: {} });
    void surface.capture(host);
    lastMount().options.onChange({ elements: oversizedElements(), appState: {} });
    void surface.capture(host);
    expect(showToast).toHaveBeenCalledTimes(2);
  });
});

describe('commit / clear / focus — the note lifecycle', () => {
  it('commit repaints from fresh bytes through the mounted canvas', async () => {
    const host = connectedHost();
    surface.display(host, { content: '', noteType: 'drawing' });
    await canvasReady();

    const applied = surface.commit(host, sceneWithElements);
    expect(applied).toBe(false); // the caller owns the persist
    const { handle } = lastMount();
    expect(handle.updateScene).toHaveBeenCalledWith({
      elements: [{ id: 'a', type: 'rectangle' }],
      // The device's view preferences ride along (the device never chose:
      // both off, the vendor's defaults).
      appState: {
        viewBackgroundColor: '#ffffff',
        zenModeEnabled: false,
        objectsSnapModeEnabled: false,
      },
    });
    // The repaint is quiet: feeding fresh bytes never announces.
    const inputs: string[] = [];
    host.addEventListener('input', () => inputs.push('input'));
    await vi.advanceTimersByTimeAsync(DRAWING_ANNOUNCE_DEBOUNCE_MS + 5);
    expect(inputs).toEqual([]);
  });

  it('clear empties the scene without announcing — the confirmed flow owns the persist', async () => {
    const host = connectedHost();
    const inputs: string[] = [];
    host.addEventListener('input', () => inputs.push('input'));
    surface.display(host, { content: sceneWithElements, noteType: 'drawing' });
    await canvasReady();

    surface.clear(host);
    const { handle } = lastMount();
    expect(handle.updateScene).toHaveBeenCalledWith({
      elements: [],
      appState: { zenModeEnabled: false, objectsSnapModeEnabled: false },
    });
    expect(handle.clearHistory).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(DRAWING_ANNOUNCE_DEBOUNCE_MS + 5);
    expect(inputs).toEqual([]); // the manager wrote '' — the surface never double-writes
  });

  it('clear with no mounted canvas paints the empty state', () => {
    const host = connectedHost();
    surface.display(host, null);
    surface.clear(host);
    expect(host.querySelector('[data-drawing-canvas]')).not.toBeNull();
  });

  it('focusTarget answers the canvas wrapper (focusable while loading)', async () => {
    const host = connectedHost();
    surface.display(host, { content: '', noteType: 'drawing' });
    const wrapper = host.querySelector<HTMLElement>('[data-drawing-canvas]')!;
    expect(surface.focusTarget(host)).toBe(wrapper);
    await canvasReady();
    expect(surface.focusTarget(host)).toBe(wrapper);
  });

  it('reuse: drawing → drawing keeps the canvas, swaps the scene, clears the history', async () => {
    const host = connectedHost();
    surface.display(host, { content: '', noteType: 'drawing', id: 'n1', name: 'One' });
    await canvasReady();
    const mountCount = canvasMock.mounts.length;

    surface.display(host, {
      content: sceneWithElements,
      noteType: 'drawing',
      id: 'n2',
      name: 'Two',
    });
    expect(canvasMock.mounts.length).toBe(mountCount); // no remount
    const { handle } = lastMount();
    expect(handle.updateScene).toHaveBeenCalledWith({
      elements: [{ id: 'a', type: 'rectangle' }],
      // The device's view preferences ride along (the device never chose:
      // both off, the vendor's defaults).
      appState: {
        viewBackgroundColor: '#ffffff',
        zenModeEnabled: false,
        objectsSnapModeEnabled: false,
      },
    });
    expect(handle.clearHistory).toHaveBeenCalled();
    expect(handle.rename).toHaveBeenCalledWith('Two');
  });
});

describe('visibleText — the projection stays the model’s', () => {
  it('reads text elements as the note’s words', () => {
    const scene = serializeDrawingScene({
      version: 1,
      savedAt: 1,
      elements: [{ id: 't', type: 'text', text: 'sketch of the idea' }],
      appState: {},
    });
    expect(surface.visibleText(null, { content: scene, noteType: 'drawing' })).toBe(
      'sketch of the idea',
    );
  });

  it('reads empty drawings as empty', () => {
    expect(surface.visibleText(null, { content: '', noteType: 'drawing' })).toBe('');
    expect(
      surface.visibleText(null, {
        content: serializeDrawingScene(emptyDrawingScene()),
        noteType: 'drawing',
      }),
    ).toBe('');
  });

  it('reads unparseable bytes as their raw content — never the card’s copy', () => {
    expect(surface.visibleText(null, { content: 'raw bytes', noteType: 'drawing' })).toBe(
      'raw bytes',
    );
  });
});

describe('the image spine — hydration and flush (the export face itself is the vendor’s own dialog)', () => {
  it('hydrates the scene fileIds through the canvas handle', async () => {
    const host = connectedHost();
    const file = {
      id: 'file-aaaabbbbccccdddd',
      mimeType: 'image/webp',
      dataURL: 'data:image/webp;base64,aGVsbG8=',
      created: 1,
      lastRetrieved: 2,
    };
    vi.mocked(idsNeedingHydration).mockReturnValue(['file-aaaabbbbccccdddd']);
    vi.mocked(loadSceneFiles).mockResolvedValue([file]);

    surface.display(host, {
      content: serializeDrawingScene({
        version: 1,
        savedAt: 1700000000000,
        elements: [{ id: 'img', type: 'image', fileId: 'file-aaaabbbbccccdddd' }],
        appState: {},
      }),
      noteType: 'drawing',
    });
    await canvasReady();
    expect(loadSceneFiles).toHaveBeenCalledWith(['file-aaaabbbbccccdddd']);
    expect(lastMount().handle.addFiles).toHaveBeenCalledWith([file]);
  });

  it('flushes the vendor files map on every scene change', async () => {
    const host = connectedHost();
    surface.display(host, { content: '', noteType: 'drawing' });
    await canvasReady();
    const mounted = lastMount();
    const files = {
      'file-aaaabbbbccccdddd': {
        id: 'file-aaaabbbbccccdddd',
        mimeType: 'image/png',
        dataURL: 'data:image/png;base64,AAAA',
      },
    };
    mounted.handle.getFiles = () => files;

    mounted.options.onChange({ elements: [{ id: 'img', type: 'image' }], appState: {} });
    expect(flushSceneFiles).toHaveBeenCalledWith(files, expect.any(Set));
  });
});

describe('the unified export dialog’s drawing session — the vendor dialogs’ engine, delegated', () => {
  it('answers null when no drawing is live (the caller falls back to the envelope rows)', () => {
    expect(getDrawingExportSession()).toBe(null);
  });

  it('builds the session on the live handle: the snapshot, the selection gate, the seams', async () => {
    const host = connectedHost();
    surface.display(host, {
      content: sceneWithElements,
      noteType: 'drawing',
      name: 'Sketch',
    });
    await canvasReady();
    const mounted = lastMount();
    mounted.handle.getExportSnapshot = vi.fn(
      (): {
        appState: Record<string, unknown>;
        elements: Record<string, unknown>[];
        files: Record<string, unknown>;
        clipboardSupported: boolean;
      } => ({
        appState: { selectedElementIds: { a: true } },
        elements: [{ id: 'a', type: 'rectangle' }],
        files: {},
        clipboardSupported: true,
      }),
    );

    const session = getDrawingExportSession();
    expect(session).not.toBe(null);
    // The snapshot rides verbatim.
    expect(session!.elements).toEqual([{ id: 'a', type: 'rectangle' }]);
    // hasSelection — the native dialog’s own gate for the only-selected
    // row and its default.
    expect(session!.hasSelection).toBe(true);
    // The seams delegate to the live handle.
    session!.setPrefs({ background: false });
    expect(mounted.handle.setExportPrefs).toHaveBeenCalledWith({ background: false });
    await session!.exportImage('png', 'Sketch', session!.elements, null);
    expect(mounted.handle.exportImage).toHaveBeenCalledWith(
      'png',
      'Sketch',
      session!.elements,
      null,
    );
  });

  it('hasSelection reads the snapshot honestly: no ids in the elements, no selection', async () => {
    const host = connectedHost();
    surface.display(host, {
      content: sceneWithElements,
      noteType: 'drawing',
    });
    await canvasReady();
    lastMount().handle.getExportSnapshot = vi.fn(
      (): {
        appState: Record<string, unknown>;
        elements: Record<string, unknown>[];
        files: Record<string, unknown>;
        clipboardSupported: boolean;
      } => ({
        appState: { selectedElementIds: { ghost: true } },
        elements: [{ id: 'a', type: 'rectangle' }],
        files: {},
        clipboardSupported: false,
      }),
    );
    const session = getDrawingExportSession();
    expect(session!.hasSelection).toBe(false);
    expect(session!.clipboardSupported).toBe(false);
  });

  it('a stood-down canvas answers null again', async () => {
    const host = connectedHost();
    surface.display(host, { content: '', noteType: 'drawing' });
    await canvasReady();
    expect(getDrawingExportSession()).not.toBe(null);

    surface.dismiss(host);
    expect(getDrawingExportSession()).toBe(null);
  });

  it('answers the chord-scope question: only a mounted, connected canvas is live', async () => {
    expect(drawingCanvasIsLive()).toBe(false);

    const host = connectedHost();
    surface.display(host, { content: '', noteType: 'drawing' });
    await canvasReady();
    expect(drawingCanvasIsLive()).toBe(true);

    surface.dismiss(host);
    expect(drawingCanvasIsLive()).toBe(false);
  });
});
