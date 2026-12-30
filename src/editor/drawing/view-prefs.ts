/**
 * The drawing canvas's VIEW preferences — zen mode and snap-to-objects —
 * are the DEVICE's, never the note's.
 *
 * THE 2026-12-31 REVERSAL. R2 (the preferences pass) persisted both as
 * note content through the scene whitelist so they would survive a
 * reload. Synced, that meant one device's toggle flipped the other's: zen
 * mode on the phone hid the desktop's navbar and note rail
 * (DRAWING_ZEN_MODE_CLASS), and every toggle was an "edit" the other
 * device had to save and merge. A view setting is not a drawing. The
 * vendor's own classification agrees — both keys are `browser: true,
 * server: false` in its APP_STATE_STORAGE_CONF (grid and the canvas
 * background are `server: true`, and stay content).
 *
 * THE HOME. The device's choices persist through the settings choke point
 * (src/state/settings.ts — two enumerated keys, 'true'/'false'), so a
 * reload on THIS device finds them and no other device ever sees them.
 * The surface reads them at mount and overlays them onto whatever appState
 * it hands the vendor (mount, note-switch feed, remote apply) — a remote
 * scene can never flip them. The vendor's own toggle (the Preferences
 * menu, Alt+Z) reaches the surface through onChange; a flip against the
 * device's last known choice is written back here. And because the scene
 * whitelist no longer carries the keys, the announce guard never sees a
 * toggle: flipping zen mode saves nothing.
 *
 * VENDOR-FREE BY DESIGN (canvas-images.ts's discipline): the vendor's
 * key NAMES are spoken here and pinned against the installed vendor by
 * scene-pin.test.ts; nothing imports the vendor.
 */

import { getSetting, setSetting, type SettingKey } from '../../state/settings';

/** The two view preferences, by the vendor's appState names. */
export interface DrawingViewPrefs {
  zenModeEnabled: boolean;
  objectsSnapModeEnabled: boolean;
}

/** The vendor's appState key → the device setting that remembers it. */
const SETTING_OF = {
  zenModeEnabled: 'userChosenDrawingZenMode',
  objectsSnapModeEnabled: 'userChosenDrawingSnapToObjects',
} as const satisfies Record<keyof DrawingViewPrefs, SettingKey>;

/** The device settings this module owns (tests and the live-follow subscribe). */
export const DRAWING_VIEW_PREF_SETTING_KEYS: readonly SettingKey[] = Object.values(SETTING_OF);

/** Both off — the vendor's own defaults — until the device chooses. */
export const DEFAULT_DRAWING_VIEW_PREFS: Readonly<DrawingViewPrefs> = {
  zenModeEnabled: false,
  objectsSnapModeEnabled: false,
};

function readFlag(key: SettingKey): boolean {
  return getSetting(key) === 'true';
}

/** The device's stored choices (the vendor's defaults when never chosen). */
export function readDrawingViewPrefs(): DrawingViewPrefs {
  return {
    zenModeEnabled: readFlag(SETTING_OF.zenModeEnabled),
    objectsSnapModeEnabled: readFlag(SETTING_OF.objectsSnapModeEnabled),
  };
}

/** Persists the device's choices — only the keys that changed, so a
 * re-report of the same appState writes nothing. */
export function writeDrawingViewPrefs(next: DrawingViewPrefs): void {
  const current = readDrawingViewPrefs();
  if (current.zenModeEnabled !== next.zenModeEnabled) {
    setSetting(SETTING_OF.zenModeEnabled, String(next.zenModeEnabled));
  }
  if (current.objectsSnapModeEnabled !== next.objectsSnapModeEnabled) {
    setSetting(SETTING_OF.objectsSnapModeEnabled, String(next.objectsSnapModeEnabled));
  }
}

/** The choices a vendor appState reports (the vendor spells both as booleans). */
export function drawingViewPrefsOf(appState: Record<string, unknown>): DrawingViewPrefs {
  return {
    zenModeEnabled: appState.zenModeEnabled === true,
    objectsSnapModeEnabled: appState.objectsSnapModeEnabled === true,
  };
}

export function sameDrawingViewPrefs(a: DrawingViewPrefs, b: DrawingViewPrefs): boolean {
  return (
    a.zenModeEnabled === b.zenModeEnabled && a.objectsSnapModeEnabled === b.objectsSnapModeEnabled
  );
}

/** The appState a scene hands the vendor with the DEVICE's choices on top:
 * the one overlay every door applies (mount, note-switch feed, remote apply). */
export function withDeviceViewPrefs(
  appState: Record<string, unknown>,
  prefs: DrawingViewPrefs,
): Record<string, unknown> {
  return {
    ...appState,
    zenModeEnabled: prefs.zenModeEnabled,
    objectsSnapModeEnabled: prefs.objectsSnapModeEnabled,
  };
}
