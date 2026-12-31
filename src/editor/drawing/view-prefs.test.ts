import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetStorageForTests, storageReady } from '../../storage';
import { getSetting, setSetting } from '../../state/settings';
import {
  DEFAULT_DRAWING_VIEW_PREFS,
  DRAWING_VIEW_PREF_SETTING_KEYS,
  drawingViewPrefsOf,
  readDrawingViewPrefs,
  sameDrawingViewPrefs,
  withDeviceViewPrefs,
  writeDrawingViewPrefs,
} from './view-prefs';

// The device's view preferences through the REAL settings choke point: the
// two enumerated keys, the 'true'/'false' spelling, and the overlay the
// canvas hands the vendor. The surface's own tests meet the choke point
// behind a mock (surface.test.ts); this pins the storage side.
describe('drawing view preferences — the device’s, through the settings choke point', () => {
  beforeEach(async () => {
    resetStorageForTests();
    await storageReady();
  });
  afterEach(() => {
    resetStorageForTests();
  });

  it('a device that never chose holds the vendor’s defaults', () => {
    expect(readDrawingViewPrefs()).toEqual(DEFAULT_DRAWING_VIEW_PREFS);
  });

  it('a choice persists under the two enumerated keys and survives a re-read', () => {
    writeDrawingViewPrefs({ zenModeEnabled: true, objectsSnapModeEnabled: true });
    expect(getSetting('userChosenDrawingZenMode')).toBe('true');
    expect(getSetting('userChosenDrawingSnapToObjects')).toBe('true');
    expect(readDrawingViewPrefs()).toEqual({ zenModeEnabled: true, objectsSnapModeEnabled: true });

    // Back off: the key is written 'false', not removed — the device chose.
    writeDrawingViewPrefs({ zenModeEnabled: false, objectsSnapModeEnabled: true });
    expect(getSetting('userChosenDrawingZenMode')).toBe('false');
    expect(readDrawingViewPrefs()).toEqual({ zenModeEnabled: false, objectsSnapModeEnabled: true });
  });

  it('both keys are enumerated settings — the choke-point pin holds', () => {
    // The positive round trip only: the previous test's coalesced write
    // can land after this file's per-test reset, so "never chosen" is
    // pinned by the first test alone, on the fresh store.
    for (const key of DRAWING_VIEW_PREF_SETTING_KEYS) {
      setSetting(key, 'true');
      expect(getSetting(key)).toBe('true');
    }
    expect(readDrawingViewPrefs()).toEqual({ zenModeEnabled: true, objectsSnapModeEnabled: true });
  });

  it('the overlay puts the device’s choice over any appState, and reads the vendor’s booleans strictly', () => {
    expect(
      withDeviceViewPrefs(
        { zenModeEnabled: true, viewBackgroundColor: '#fff' },
        DEFAULT_DRAWING_VIEW_PREFS,
      ),
    ).toEqual({
      zenModeEnabled: false,
      objectsSnapModeEnabled: false,
      viewBackgroundColor: '#fff',
    });
    expect(drawingViewPrefsOf({ zenModeEnabled: 'true', objectsSnapModeEnabled: 1 })).toEqual(
      DEFAULT_DRAWING_VIEW_PREFS,
    );
    expect(
      sameDrawingViewPrefs(DEFAULT_DRAWING_VIEW_PREFS, {
        zenModeEnabled: false,
        objectsSnapModeEnabled: true,
      }),
    ).toBe(false);
  });
});
