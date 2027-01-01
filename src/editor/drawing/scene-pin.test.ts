/**
 * The format pin — the scene contract against the PINNED vendor version.
 *
 * DRAWING_APP_STATE_KEYS (scene.ts) is the one list that decides which
 * parts of Excalidraw's appState persist into a note. Its key names are
 * the vendor's, so the pin is exactly one question: does the installed
 * @excalidraw/excalidraw still spell its appState the way the whitelist
 * expects? A vendor rename (the day `currentItemFontSize` becomes
 * `defaultFontSize`) must fail HERE — at the seam — instead of silently
 * dropping the user's tool defaults from every future save.
 *
 * WHY THE IMPORT IS DEFERRED AND SHIMMED: the vendor's module probes
 * `"filter" in canvas.getContext("2d")` at import time, and jsdom has no
 * 2D canvas — the probe must see a context before the module loads. The
 * shim answers a minimal stub (the vendor's own feature flag goes to
 * "not supported", which is exactly how the real canvas behaves without
 * CSS filters); `restoreAppState`/`serializeAsJSON` themselves are pure
 * data code and never touch it. Everything imports inside beforeAll, after
 * the shim; nothing else in the suite loads the real package (the
 * surface tests meet the vendor behind the './canvas' mock).
 */

import { beforeAll, describe, expect, it } from 'vitest';
import {
  DRAWING_APP_STATE_KEYS,
  DRAWING_SCENE_VERSION,
  drawingScenePlainText,
  parseDrawingScene,
  serializeDrawingScene,
} from './scene';

let restoreVendorDefaults: () => Record<string, unknown>;
let vendorSerialize: (elements: never[], appState: never, files: never, type: 'local') => string;
let vendorModule: typeof import('@excalidraw/excalidraw') | undefined;

beforeAll(async () => {
  const canvasProto = HTMLCanvasElement.prototype as unknown as {
    getContext: (type: string) => unknown;
  };
  const originalGetContext = canvasProto.getContext.bind(
    document.createElement('canvas'),
  ) as never as (type: string) => unknown;
  canvasProto.getContext = function patched(type: string): unknown {
    const context = originalGetContext.call(this, type);
    if (context) return context;
    return type === '2d' ? { filter: 'none', canvas: this } : null;
  };

  const vendor = await import('@excalidraw/excalidraw');
  vendorModule = vendor;
  // Master's restoreAppState IS the appState — the old consolidated
  // restore() wrapped it in { elements, appState, files }.
  restoreVendorDefaults = () =>
    vendor.restoreAppState(null, null) as unknown as Record<string, unknown>;
  vendorSerialize = vendor.serializeAsJSON;
});

describe('the appState whitelist pins against the installed Excalidraw', () => {
  it('every whitelisted key exists in the vendor’s default appState', () => {
    // restoreAppState(null, …) is the vendor's "give me the defaults"
    // entry (master split the old consolidated restore()).
    const restored = restoreVendorDefaults();
    const keys = Object.keys(restored);
    const missing = DRAWING_APP_STATE_KEYS.filter((key) => !keys.includes(key));
    expect(missing, 'whitelist keys the installed Excalidraw no longer carries').toEqual([]);
  });

  it('the vendor’s default values survive the whitelist round trip verbatim', () => {
    const restored = restoreVendorDefaults();
    const whitelisted: Record<string, unknown> = {};
    for (const key of DRAWING_APP_STATE_KEYS) {
      whitelisted[key] = restored[key];
    }
    const content = serializeDrawingScene({
      version: DRAWING_SCENE_VERSION,
      savedAt: 123,
      elements: [],
      appState: whitelisted,
    });
    const parsed = parseDrawingScene(content);
    expect(parsed).not.toBeNull();
    for (const key of DRAWING_APP_STATE_KEYS) {
      expect(parsed!.appState[key], `key ${key}`).toStrictEqual(whitelisted[key]);
    }
  });

  it('the legacy numeric strokeWidth migrates to the same key the vendor computes', () => {
    // scene.ts carries its own LEGACY_STROKE_WIDTH_TO_KEY table for the
    // parse-time migration. This pin makes that table unable to drift
    // from the vendor's restore-time getStrokeWidthKey: if master ever
    // re-maps the numbers, this fails HERE, not in a user's drawing.
    for (const [numeric, expected] of [
      [1, 'thin'],
      [2, 'medium'],
      [4, 'bold'],
    ] as const) {
      const migrated = vendorModule!.restoreAppState(
        { currentItemStrokeWidth: numeric } as never,
        null,
      ) as unknown as Record<string, unknown>;
      expect(migrated.currentItemStrokeWidthKey, `legacy numeric ${numeric}`).toBe(expected);
    }
  });

  it('the view preferences the device keeps are the vendor’s own keys, kept OUT of the whitelist', () => {
    // The 2026-12-31 reversal of R2: zen mode and snap-to-objects are the
    // DEVICE's (view-prefs.ts overlays them from the settings store), never
    // the note's. The pin keeps two things from drifting: the names the
    // overlay speaks exist in the installed vendor's appState (so the
    // overlay is not writing a key the vendor renamed away), and the
    // whitelist — the note's content — does not carry them. Grid and the
    // canvas background stay content (the vendor classifies those
    // `server: true`); view mode stays out (session-only by the vendor).
    const restored = restoreVendorDefaults();
    expect(restored).toHaveProperty('zenModeEnabled', false);
    expect(restored).toHaveProperty('objectsSnapModeEnabled', false);
    expect(DRAWING_APP_STATE_KEYS).not.toContain('zenModeEnabled');
    expect(DRAWING_APP_STATE_KEYS).not.toContain('objectsSnapModeEnabled');
    expect(DRAWING_APP_STATE_KEYS).toContain('gridModeEnabled');
    expect(DRAWING_APP_STATE_KEYS).toContain('viewBackgroundColor');
    expect(DRAWING_APP_STATE_KEYS).not.toContain('viewModeEnabled');
  });

  it('the vendor’s own serializer agrees on every whitelisted key it keeps', () => {
    // The surface reads the LIVE appState at save time; this cross-check
    // pins that the vendor's export path and the whitelist name the same
    // keys — the shapes cannot drift apart without this failing.
    const restored = restoreVendorDefaults();
    const vendorJson = vendorSerialize([], restored as never, {} as never, 'local');
    const vendorPayload = JSON.parse(vendorJson) as {
      elements: unknown[];
      appState: Record<string, unknown>;
    };
    expect(Array.isArray(vendorPayload.elements)).toBe(true);
    const throughEnvelope = parseDrawingScene(
      serializeDrawingScene({
        version: DRAWING_SCENE_VERSION,
        savedAt: 1,
        elements: vendorPayload.elements as never,
        appState: vendorPayload.appState,
      }),
    );
    expect(throughEnvelope).not.toBeNull();
    for (const [key, value] of Object.entries(vendorPayload.appState)) {
      if (DRAWING_APP_STATE_KEYS.includes(key)) {
        expect(throughEnvelope!.appState[key]).toStrictEqual(value);
      }
    }
  });

  it('text elements the vendor spells keep projecting as the note’s words', () => {
    // The plain-text projection reads element.type === 'text' and .text —
    // the projection and the vendor's element schema must stay in step.
    const content = serializeDrawingScene({
      version: DRAWING_SCENE_VERSION,
      savedAt: 1,
      elements: [
        {
          id: 't1',
          type: 'text',
          text: 'grocery list',
          x: 0,
          y: 0,
        },
      ],
      appState: {},
    });
    expect(drawingScenePlainText(content)).toBe('grocery list');
  });
});

describe('the merged scene needs no vendor repair (the index pin)', () => {
  // The merge's union can hand two elements one fractional index (two
  // devices appending after the same tail). The vendor repairs that
  // in place at every scene replacement — syncInvalidIndices mutates the
  // element, bumps its version, and the moved index is content the
  // announce guard files a save for. The merge re-keys the duplicates
  // itself, with the vendor's own generator, so there is nothing left
  // to repair: this pin runs the REAL repair over a merged scene and
  // asserts it touched nothing — and, as the control, that it DOES
  // touch the same collision handed to it raw.
  it('syncInvalidIndicesImmutable finds nothing to repair in a merged union', async () => {
    const { syncInvalidIndicesImmutable } = await import('@excalidraw/element');
    const { mergeDrawingScenes } = await import('./merge');
    const stroke = (id: string, index: string) => ({
      id,
      type: 'rectangle',
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      angle: 0,
      strokeColor: '#1e1e1e',
      backgroundColor: 'transparent',
      fillStyle: 'solid',
      strokeWidth: 1,
      strokeStyle: 'solid',
      roughness: 1,
      opacity: 100,
      groupIds: [],
      frameId: null,
      roundness: null,
      seed: 1,
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      boundElements: null,
      updated: 1,
      link: null,
      locked: false,
      index,
    });
    const base = { version: 1, savedAt: 1, elements: [stroke('a', 'a0')], appState: {} };
    const merged = mergeDrawingScenes(
      base,
      { ...base, elements: [stroke('a', 'a0'), stroke('b', 'a1')] },
      { ...base, elements: [stroke('a', 'a0'), stroke('c', 'a1')] },
    );

    const repaired = syncInvalidIndicesImmutable(merged.elements as never[])!;
    for (const element of merged.elements) {
      expect(repaired.get(element.id as never)).toBe(element);
    }

    // The control: the raw collision IS a collision for the vendor — one
    // of the two 'a1' elements gets a new instance (and a new key).
    const raw = [stroke('a', 'a0'), stroke('b', 'a1'), stroke('c', 'a1')];
    const rawRepaired = syncInvalidIndicesImmutable(raw as never[])!;
    const touched = raw.filter(
      (element) => rawRepaired.get(element.id as never) !== (element as unknown),
    );
    expect(touched.map((element) => element.id)).toEqual(['c']);
  });

  it('the vendor’s load-time binding repair leaves a merged scene as it is', async () => {
    // The same question for bindings: restoreElements (with repairBindings,
    // as the mount path runs it) must find nothing to clear in what the
    // merge produced — otherwise an OPENED merge would differ from an
    // APPLIED one. The fields the repair owns are compared before and
    // after the real restore.
    const { restoreElements } = await import('@excalidraw/excalidraw/data/restore');
    const { mergeDrawingScenes } = await import('./merge');
    // boundElements: the vendor paints its own `[]` default on every
    // element at restore — an absent list and an empty one are one value.
    const fields = (element: Record<string, unknown>) => ({
      containerId: element.containerId ?? null,
      boundElements:
        Array.isArray(element.boundElements) && element.boundElements.length > 0
          ? element.boundElements
          : null,
      frameId: element.frameId ?? null,
      angle: element.angle ?? 0,
    });
    const container = {
      id: 'box',
      type: 'rectangle',
      boundElements: [{ type: 'text', id: 'label' }],
      version: 1,
      index: 'a0',
    };
    const label = {
      id: 'label',
      type: 'text',
      text: 'hi',
      containerId: 'box',
      angle: 0,
      version: 1,
      index: 'a1',
    };
    const base = { version: 1, savedAt: 1, elements: [container, label], appState: {} };
    const merged = mergeDrawingScenes(
      base,
      { ...base, elements: [] },
      { ...base, elements: [{ ...label, text: 'edited', version: 2 }] },
    );
    expect(merged.elements.map((element) => element.id)).toEqual(['label']);

    const restored = restoreElements(merged.elements as never[], null, {
      repairBindings: true,
    }) as unknown as Record<string, unknown>[];
    expect(restored.map((element) => fields(element))).toEqual(
      merged.elements.map((element) => fields(element as unknown as Record<string, unknown>)),
    );
    expect(restored[0]!.containerId).toBeNull();

    // The control: handed the SAME orphan unrepaired, the vendor's load
    // repair clears the dangling containerId — the move the merge now
    // makes itself, so an open and an apply agree.
    const rawRestored = restoreElements([{ ...label, text: 'edited' }] as never[], null, {
      repairBindings: true,
    }) as unknown as Record<string, unknown>[];
    expect(rawRestored[0]!.containerId).toBeNull();
  });
});
