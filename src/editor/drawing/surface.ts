/**
 * The drawing note surface — the Excalidraw canvas for noteType 'drawing'.
 *
 * WHAT THE USER SEES. A drawing note opens as a real canvas: the toolbar,
 * the shapes, the pan/zoom — the full Gen-2 chrome (see
 * docs/DRAWINGPAD_PLAN.md). The note's CONTENT is the scene envelope
 * (editor/drawing/scene.ts); the canvas that owns the elements lives in
 * canvas.ts, mounted behind a dynamic import so React + the vendor ride a
 * lazy chunk instead of the boot payload.
 *
 * HOW IT OWNS THE HOST (the tasks surface's discipline): the host is set
 * contenteditable=false and the canvas wrapper is mounted inside it; the
 * vendor's interactive canvas is the editable. The html engine stays
 * parked (ModelPort.setInert — app.ts wires it from isHtmlContent, which
 * is false for 'json' notes), so the contenteditable pipeline never sees
 * the canvas's events.
 *
 * THE ANNOUNCE CONTRACT: user edits surface as ONE bubbling `input` event
 * on the host, trailing-debounced 300 ms (the Gen-2 autosave rhythm) —
 * autosave, the word-count pill and the save indicator all follow it. The
 * debounce is not just thrift: an equality guard re-serializes the live
 * scene at announce time and stays SILENT when the bytes match what
 * display()/commit()/clear() fed in — so opening a note, panning, zooming
 * and selecting never write, and the vendor's onChange (which fires for
 * every pointer twitch) never dirties a clean note. savedAt is stamped
 * only on real saves, keeping the "open never writes" promise byte-exact.
 *
 * SURFACES ARE STATELESS SINGLETONS, so this module carries the one live
 * canvas (the app has one editor host) — the tasks surface's `live`
 * pattern. The canvas is reused across drawing→drawing switches
 * (updateScene + a cleared history — undo never crosses a note), stood
 * down when another surface paints the host (dismiss → the React root
 * unmounts, releasing every listener), and never mounted for a scene from
 * a NEWER format version (the read-only card — capture stays null so
 * unknown bytes are never rewritten; the envelope rule, not a choice).
 *
 * CLEARING keeps the Padify line: the vendor's built-in clear-canvas
 * action is off (canvas.ts), and the app's context-menu flow — with its
 * "cannot be reverted" confirm — empties the scene through clear(). The
 * caller owns that persist, exactly like the tasks surface's clear.
 */

import { registerNoteSurfaceForType, type NoteSurface, type SurfaceNote } from '../surface';
import { opaqueNoteSurface } from '../surface';
import { deriveTabTitle } from '../note-content';
import { showToast } from '../../ui/toast';
import {
  DRAWING_SCENE_SOFT_BUDGET_BYTES,
  DRAWING_SCENE_VERSION,
  drawingSceneByteSize,
  drawingSceneIdentity,
  drawingScenePlainText,
  emptyDrawingScene,
  parseDrawingScene,
  serializeDrawingScene,
  type DrawingPersistedAppState,
  type DrawingScene,
  type DrawingSceneElement,
} from './scene';
import type { DrawingCanvasHandle, DrawingCanvasScene, DrawingCanvasTheme } from './canvas';
// Type-only vendor import — erased at compile, no runtime cost to the
// boot payload (the vendor stays lazy behind import('./canvas')).
import type { BinaryFiles } from '@excalidraw/excalidraw/types';
// The drawing's merge strategy registers itself at evaluation — the same
// static-registration discipline as the surface registration at the bottom
// of this file. The sync layer's merge asks the registry
// (src/merge/strategy.ts), and the drawing must have answered before the
// first cycle runs; the surface itself reuses the same element-wise merge
// to land a remote scene on the live canvas (applyRemoteToLive).
import { mergeDrawingScenes } from './merge';
import {
  flushSceneFiles,
  idsNeedingHydration,
  blobToDataURL,
  loadSceneFiles,
  type CanvasImageFile,
} from './canvas-images';
// The DEVICE's view preferences (zen mode, snap-to-objects) — overlaid
// onto every scene the vendor is handed, never read from the scene (the
// 2026-12-31 reversal of R2; view-prefs.ts carries the why).
import {
  DRAWING_VIEW_PREF_SETTING_KEYS,
  drawingViewPrefsOf,
  readDrawingViewPrefs,
  sameDrawingViewPrefs,
  withDeviceViewPrefs,
  writeDrawingViewPrefs,
  type DrawingViewPrefs,
} from './view-prefs';
import { onChangeSetting } from '../../state/settings';

/** The Gen-2 autosave rhythm: announce 300 ms after the last change. */
export const DRAWING_ANNOUNCE_DEBOUNCE_MS = 300;

/**
 * The full-bleed state class the canvas paints on its host while a
 * drawing note owns the stage (vercel/16-editor-shell.css): the host
 * sheds the reading column's padding/border and the bottom strip steps
 * aside, so the canvas fills the editor edge to edge. Named in tests —
 * drawing-canvas.spec.ts pins the takeover and the stand-down.
 */
export const DRAWING_CANVAS_OPEN_CLASS = 'drawing-canvas-open';

/**
 * The zen-mode state class the canvas paints on its host while the open
 * drawing's zen mode is ON — the vendor's Preferences toggle (and its own
 * keyboard chord) flip `zenModeEnabled`. The choice is the DEVICE's (the
 * 2026-12-31 reversal: view-prefs.ts keeps it in the settings store, never
 * in the scene bytes), so only THIS device's toggle paints or lifts the
 * class; a scene arriving from another device carries no zen state at all.
 * The shell answers through CSS (16-editor-shell.css,
 * `body:has(#note.drawing-zen-mode)`): the navbar and the note rail step
 * aside so a zen drawing owns the whole window — the host's half of the
 * deal excalidraw.com's zen mode makes (the vendor hides its own chrome;
 * the navbar and the rail are OURS). The class rides the host exactly
 * like the takeover class above, so every stand-down path lifts it and
 * the shell always comes back. Named in tests — surface.test.ts pins the
 * paint/unpaint discipline, drawing-canvas.spec.ts pins the shell's answer.
 */
export const DRAWING_ZEN_MODE_CLASS = 'drawing-zen-mode';

// ---------------------------------------------------------------------------
// The live canvas
// ---------------------------------------------------------------------------

interface LiveDrawingCanvas {
  /** The editor host this canvas is painted into. */
  host: HTMLElement;
  /** The wrapper div ([data-drawing-canvas]) the React root renders into. */
  mount: HTMLElement;
  /** The open note's id/name (file names for exports, null when unknown). */
  noteId: string | null;
  noteName: string;
  /** The model bytes as last FED (display/commit/clear) — the announce
   * guard's equality base. Never advanced without a user-visible change. */
  content: string;
  /** The savedAt the live scene serializes with: the last fed scene's
   * (kept so re-serializing the unchanged scene reproduces the fed bytes
   * exactly), restamped when an edit lands (the announce) or a capture
   * outruns the announce — a save carries the moment of its edit. */
  savedAt: number;
  /** The content identity of the last fed (or announced, or remotely
   * applied) scene — what "did the user change anything" is asked
   * against. Bytes are not that question: the vendor bumps `version` and
   * friends on pointer twitches and repairs indices in place, and a byte
   * comparison files a save for each. Identity (scene.ts) reads the
   * drawing the way a person sees it. */
  identity: string;
  /** The live scene as the canvas last reported it (fed values until the
   * first onChange — capture works even while the chunk is loading). */
  snapshot: DrawingCanvasScene;
  /** The theme the canvas must speak — updated live from the app's
   * `padify:theme` broadcast (theme-controller.ts), so a switch while the
   * chunk is still loading is never lost to the mount-time snapshot. */
  theme: DrawingCanvasTheme;
  /** The document-level theme listener this instance registered (removed
   * in standDownLive — never left parked after the stage moves on). */
  themeListener: (event: Event) => void;
  /** Set once the lazy chunk has mounted; null while loading. */
  handle: DrawingCanvasHandle | null;
  /** The pending announce timer — cancelled on every stand-down so a
   * quieted note can never fire an input event into another surface. */
  announceTimer: ReturnType<typeof setTimeout> | null;
  /** One over-budget warning per note session (resets when back under). */
  budgetWarned: boolean;
  /** True from the feed of a brand-new (element-less) scene until the
   * vendor's first onChange reports it: the vendor paints its OWN
   * defaults (viewBackgroundColor, currentItemStrokeColor, …) into a
   * fresh canvas the app fed an empty appState, and an engine that fires
   * onChange at mount (WebKit does; Chromium stays quiet until a real
   * edit) would otherwise dirty the pristine note with those defaults.
   * While this is set, the first onChange that still sees zero elements
   * is ADOPTED into the compare baseline — the guard keeps its
   * "open never writes" promise byte-exact on every engine. */
  adoptDefaultsPending: boolean;
  /** The attachment ids this device already holds for the open scene —
   * hydrated ids plus flushed ids. The flush's diff base and the
   * hydration's skip list (canvas-images.ts). */
  persistedFileIds: Set<string>;
  /** Hydration results that landed while the vendor chunk was still
   * loading — flushed into the handle the moment it mounts. */
  pendingFiles: CanvasImageFile[];
  /** True once dismiss()/standDown took this instance down. */
  disposed: boolean;
  /** The DEVICE's view preferences as the canvas last held them (zen mode,
   * snap-to-objects — view-prefs.ts). Read from the settings store at
   * mount, overlaid onto every scene handed to the vendor, written back
   * when the vendor's own toggle flips one, and followed live when the
   * setting changes underneath (onChangeSetting). Never the scene's. */
  viewPrefs: DrawingViewPrefs;
  /** The zen-mode state as last painted on the host — the flip tracker
   * that keeps the shell's classList work at toggle cadence (the vendor's
   * onChange fires for every pointer twitch; the shell must not follow
   * that, only the actual flips). Mirrors viewPrefs.zenModeEnabled. */
  zenMode: boolean;
  /** Unsubscribes the settings follow (view-prefs) — called in
   * standDownLive, never left parked after the stage moves on. */
  detachViewPrefsListener: () => void;
  /** A pointer gesture is in progress on the canvas (pointerdown → up).
   * A remote scene arriving mid-gesture waits in pendingRemote — the
   * vendor's own collab discipline: a drag holds element references, and
   * replacing the scene under it would strand them. */
  pointerActive: boolean;
  /** The reconciled remote scene that arrived mid-gesture, applied on
   * pointer-up (one slot: a second arrival replaces the first — each is
   * reconciled against the live scene, so nothing accumulates). Cleared
   * when the stage moves to another note (feedLiveScene, standDownLive):
   * a pending scene is the PREVIOUS note's, never the next one's. */
  pendingRemote: DrawingScene | null;
  /** The pointer listeners this instance registered (removed in
   * standDownLive) — the mount's pointerdown and the window's up/cancel
   * (a drag can end outside the canvas). */
  detachPointerListeners: () => void;
}

let live: LiveDrawingCanvas | null = null;

/** The live canvas when it belongs to this host and still paints it. */
function liveFor(host: HTMLElement | null): LiveDrawingCanvas | null {
  if (!live || !host || live.host !== host) return null;
  return live.disposed || !live.mount.isConnected ? null : live;
}

/** True when the note's content is a scene THIS build refuses to edit: a
 * newer format version (the envelope passes it through verbatim — the
 * canvas must never rewrite what it cannot interpret). */
function sceneIsFromNewerBuild(content: string): boolean {
  const scene = parseDrawingScene(content);
  return scene !== null && scene.version > DRAWING_SCENE_VERSION;
}

/** Serializes the live scene exactly as it was fed (the equality base). */
function serializeAsFed(current: LiveDrawingCanvas): string {
  return serializeDrawingScene({
    version: DRAWING_SCENE_VERSION,
    savedAt: current.savedAt,
    elements: visibleElements(current.snapshot.elements),
    appState: current.snapshot.appState as DrawingPersistedAppState,
  });
}

/** The live scene's content identity — the announce guard's reading. */
function liveIdentity(current: LiveDrawingCanvas): string {
  return drawingSceneIdentity(
    current.snapshot.elements,
    current.snapshot.appState as DrawingPersistedAppState,
  );
}

/** The undo ghost trail never persists: deleted elements drop here. */
function visibleElements(elements: DrawingSceneElement[]): DrawingSceneElement[] {
  return elements.filter((element) => (element as { isDeleted?: boolean }).isDeleted !== true);
}

/** The current live scene bytes — the changed-scene branch of capture(),
 * with a fresh savedAt stamp (the Gen-2 "stamp at save" rule) and the
 * one-per-session over-budget warning. */
function serializeStamped(current: LiveDrawingCanvas): string {
  const serialized = serializeDrawingScene({
    version: DRAWING_SCENE_VERSION,
    savedAt: Date.now(),
    elements: visibleElements(current.snapshot.elements),
    appState: current.snapshot.appState as DrawingPersistedAppState,
  });
  if (drawingSceneByteSize(serialized) > DRAWING_SCENE_SOFT_BUDGET_BYTES && !current.budgetWarned) {
    current.budgetWarned = true;
    showToast(
      'This drawing passed the 1 MB sync budget — it stays saved on this device, but it will not sync.',
    );
  } else if (
    drawingSceneByteSize(serialized) <= DRAWING_SCENE_SOFT_BUDGET_BYTES &&
    current.budgetWarned
  ) {
    current.budgetWarned = false;
  }
  return serialized;
}

function cancelAnnounce(current: LiveDrawingCanvas): void {
  if (current.announceTimer !== null) {
    clearTimeout(current.announceTimer);
    current.announceTimer = null;
  }
}

/** Stands the live canvas down: pending announce cancelled, React root
 * unmounted (every vendor listener goes with it), theme listener removed,
 * state dropped. */
function standDownLive(): void {
  const current = live;
  if (!current) return;
  cancelAnnounce(current);
  current.disposed = true;
  current.pendingRemote = null;
  document.removeEventListener('padify:theme', current.themeListener);
  current.detachViewPrefsListener();
  current.detachPointerListeners();
  current.host.classList.remove(DRAWING_CANVAS_OPEN_CLASS, DRAWING_ZEN_MODE_CLASS);
  current.handle?.unmount();
  live = null;
}

/**
 * A change from elsewhere lands on the live canvas — the quiet path a
 * sync merge takes instead of the note-switch repaint. The incoming scene
 * is RECONCILED with the live one over the fed baseline (the element-wise
 * merge, the same function the sync layer ran): a stroke still in flight
 * is in the live scene and not in the model's merged bytes yet, and a
 * wholesale replace would drop it. The reconciled scene then goes through
 * the vendor's remote-update path — undo survives, the viewport holds —
 * and the announce guard's baseline moves with it, so the vendor's own
 * onChange for the apply is never mistaken for a user edit.
 *
 * Mid-gesture, the scene waits for pointer-up (pointerActive). Returns
 * false only when there is no live canvas to apply to.
 */
function applyRemoteToLive(current: LiveDrawingCanvas, incoming: DrawingScene): void {
  const base = parseDrawingScene(current.content) ?? emptyDrawingScene();
  const liveScene: DrawingScene = {
    version: DRAWING_SCENE_VERSION,
    savedAt: current.savedAt,
    elements: visibleElements(current.snapshot.elements),
    appState: current.snapshot.appState as DrawingPersistedAppState,
  };
  const reconciled = mergeDrawingScenes(base, liveScene, incoming);
  if (current.pointerActive) {
    current.pendingRemote = reconciled;
    return;
  }
  current.pendingRemote = null;
  current.snapshot = { elements: reconciled.elements, appState: reconciled.appState };
  current.savedAt = reconciled.savedAt;
  current.content = serializeDrawingScene(reconciled);
  current.identity = drawingSceneIdentity(reconciled.elements, reconciled.appState);
  current.adoptDefaultsPending = false;
  // The device's view preferences ride on top: a scene from another device
  // carries no zen or snap state for THIS one (view-prefs.ts), and the
  // keys are outside the whitelist, so the overlay never moves the identity.
  current.handle?.applyRemoteScene({
    elements: reconciled.elements,
    appState: withDeviceViewPrefs(reconciled.appState, current.viewPrefs),
  });
  hydrateSceneImages(current);
}

/** Paints the zen-mode state on the host — the shell's navbar and note
 * rail answer through the `:has()` rules (16-editor-shell.css). Flips
 * only: the device's choice re-read without a change touches nothing. */
function applyZenMode(current: LiveDrawingCanvas, on: boolean): void {
  if (current.zenMode === on) return;
  current.zenMode = on;
  current.host.classList.toggle(DRAWING_ZEN_MODE_CLASS, on);
}

/**
 * The device's view preferences as the vendor just reported them: a flip
 * against what the canvas held is THIS device's toggle (the Preferences
 * menu, Alt+Z) — remembered in the settings store and, for zen mode,
 * answered by the shell. The scene whitelist no longer carries either key,
 * so the announce guard never sees a toggle: it saves nothing.
 */
function followViewPrefs(current: LiveDrawingCanvas, reported: DrawingViewPrefs): void {
  if (sameDrawingViewPrefs(reported, current.viewPrefs)) return;
  current.viewPrefs = reported;
  writeDrawingViewPrefs(reported);
  applyZenMode(current, reported.zenModeEnabled);
}

/**
 * The settings follow: the device's choice changed underneath the canvas
 * (another surface writing the same setting) — the vendor's appState takes
 * it without a scene replace, and the shell answers a zen flip.
 */
function followViewPrefsSetting(current: LiveDrawingCanvas): () => void {
  return onChangeSetting([...DRAWING_VIEW_PREF_SETTING_KEYS], () => {
    if (current.disposed) return;
    const stored = readDrawingViewPrefs();
    if (sameDrawingViewPrefs(stored, current.viewPrefs)) return;
    current.viewPrefs = stored;
    applyZenMode(current, stored.zenModeEnabled);
    current.handle?.setViewPrefs(stored);
  });
}

/**
 * The image spine, hydration side: the scene's fileIds this device does
 * not hold yet load from the attachment store (local first, the cloud's
 * lazy pull for another device's bytes) and feed the vendor. A result
 * that lands while the chunk is still loading waits in pendingFiles —
 * the mount callback flushes it the moment the handle exists.
 */
function hydrateSceneImages(current: LiveDrawingCanvas): void {
  const needed = idsNeedingHydration(current.snapshot.elements, current.persistedFileIds);
  if (needed.length === 0) return;
  void loadSceneFiles(needed)
    .then((files) => {
      if (current.disposed) return;
      for (const file of files) {
        current.persistedFileIds.add(file.id);
      }
      if (current.handle) {
        current.handle.addFiles(files);
      } else {
        current.pendingFiles.push(...files);
      }
    })
    .catch(() => {
      /* the vendor's loading placeholder stands in; the next open retries */
    });
}

/**
 * The image spine, flush side: whatever the vendor's files map now holds
 * that this device does not persist yet lands in the store offline-first
 * (the cloud flush uploads it after the next sync cycle — the same rhythm
 * the notes ride). Idempotent by id; a failed write retries on the next
 * onChange.
 */
function flushSceneImages(current: LiveDrawingCanvas): void {
  const handle = current.handle;
  if (!handle) return;
  void flushSceneFiles(handle.getFiles(), current.persistedFileIds).catch(() => {
    /* the next onChange retries — nothing user-visible to say yet */
  });
}

/** The trailing-debounce announce: quiet when the scene is byte-identical
 * to what was fed (pan/zoom/selection, or the paint itself), loud the
 * moment a real edit lands. */
function scheduleAnnounce(current: LiveDrawingCanvas): void {
  if (current.announceTimer !== null) {
    clearTimeout(current.announceTimer);
  }
  current.announceTimer = setTimeout(() => {
    current.announceTimer = null;
    if (current.disposed) return;
    // Identity, not bytes: the vendor's own normalization (an index
    // repaired in place, a default painted onto a fresh canvas) re-reports
    // the same drawing with moved volatile fields and must stay silent.
    if (liveIdentity(current) === current.identity) return;
    // The edit lands here, so it is stamped here: the bytes the announce
    // commits are the bytes the following capture answers, and a save
    // carries the moment of its edit — not the stamp of the note's last
    // feed (the "stamp at save" rule used to hold only when a capture
    // happened to beat this debounce).
    current.savedAt = Date.now();
    current.content = serializeAsFed(current);
    current.identity = liveIdentity(current);
    current.host.dispatchEvent(new InputEvent('input', { bubbles: true }));
  }, DRAWING_ANNOUNCE_DEBOUNCE_MS);
}

/** A new scene paints into the live canvas — the note-switch path. */
function feedLiveScene(current: LiveDrawingCanvas, scene: DrawingScene, name: string): void {
  current.noteName = name;
  current.content = serializeDrawingScene(scene);
  current.savedAt = scene.savedAt;
  current.snapshot = { elements: scene.elements, appState: scene.appState };
  current.identity = drawingSceneIdentity(scene.elements, scene.appState);
  current.budgetWarned = false;
  // A re-fed empty scene re-opens the defaults-adoption window: a
  // drawing → drawing switch into a fresh note must not dirty it either.
  current.adoptDefaultsPending = scene.elements.length === 0;
  // The device's view preferences do not change with the note (a zen-on
  // device stays zen across a drawing → drawing switch; the next note's
  // bytes carry no view state) — the vendor's appState takes them along.
  applyZenMode(current, current.viewPrefs.zenModeEnabled);
  cancelAnnounce(current);
  // A remote scene that parked mid-gesture belongs to the note being
  // left: applied on the pointer-up it would union THAT note's strokes
  // onto this one's canvas (and the next capture would persist them
  // here). The new note's bytes are the truth now — its own remote
  // changes arrive through applyRemote again.
  current.pendingRemote = null;
  current.handle?.updateScene({
    elements: scene.elements,
    appState: withDeviceViewPrefs(scene.appState, current.viewPrefs),
  });
  hydrateSceneImages(current);
  // Exports — and the scene-save seam — name files after the OPEN note;
  // the re-render swaps the prop without touching the mounted canvas.
  current.handle?.rename(name);
  current.handle?.clearHistory();
}

/** Mounts a fresh canvas island: wrapper + loading card + the lazy chunk.
 * The loading card is the honest paint while React travels; a chunk
 * failure swaps in an error card (the note's bytes are untouched). */
function mountLiveCanvas(
  host: HTMLElement,
  scene: DrawingScene,
  noteId: string | null,
  name: string,
): void {
  standDownLive();
  host.replaceChildren();
  // The full-bleed takeover starts with the wrapper (not the canvas's
  // mount — the loading card paints full-bleed too, so the stage never
  // reflows when the vendor chunk lands).
  host.classList.add(DRAWING_CANVAS_OPEN_CLASS);

  const mount = document.createElement('div');
  mount.dataset.drawingCanvas = '';
  mount.tabIndex = -1;
  mount.setAttribute('aria-label', 'Drawing canvas');
  mount.style.height = '100%';
  host.append(mount);

  const loading = buildCard(
    'Opening the canvas…',
    'The drawing tools load with the first drawing note, then stay cached for every one after it.',
  );
  mount.append(loading);

  const viewPrefs = readDrawingViewPrefs();
  const current: LiveDrawingCanvas = {
    host,
    mount,
    noteId,
    noteName: name,
    content: serializeDrawingScene(scene),
    savedAt: scene.savedAt,
    identity: drawingSceneIdentity(scene.elements, scene.appState),
    snapshot: { elements: scene.elements, appState: scene.appState },
    theme: document.body.classList.contains('dark') ? 'dark' : 'light',
    themeListener: () => {},
    handle: null,
    announceTimer: null,
    budgetWarned: false,
    // A brand-new (element-less) scene awaits its vendor-defaults
    // adoption — see the field comment above.
    adoptDefaultsPending: scene.elements.length === 0,
    persistedFileIds: new Set<string>(),
    pendingFiles: [],
    disposed: false,
    // The DEVICE's view preferences, read at mount (the store's answer,
    // the vendor's defaults when this device never chose), then painted —
    // the shell's chrome answers while the vendor chunk is still loading
    // (a zen device never flashes the full shell first).
    viewPrefs,
    zenMode: viewPrefs.zenModeEnabled,
    pointerActive: false,
    pendingRemote: null,
    detachPointerListeners: () => {},
    detachViewPrefsListener: () => {},
  };
  if (current.zenMode) {
    host.classList.add(DRAWING_ZEN_MODE_CLASS);
  }
  // The settings follow (see followViewPrefsSetting): a choice changed
  // underneath the canvas reaches the vendor without a scene replace.
  current.detachViewPrefsListener = followViewPrefsSetting(current);

  // The gesture tracker (see pointerActive): a press on the canvas marks
  // a gesture; the release — anywhere, a drag can end off-canvas — clears
  // it and lands whatever remote scene waited through it.
  const onPointerDown = (): void => {
    current.pointerActive = true;
  };
  const onGestureEnd = (): void => {
    if (!current.pointerActive) return;
    current.pointerActive = false;
    const pending = current.pendingRemote;
    if (pending && !current.disposed) {
      current.pendingRemote = null;
      // Reconciled against the live scene when it arrived; the gesture's
      // final onChange has landed by now (the vendor flushes its batched
      // update inside its own pointer-up), so a fresh reconcile over the
      // finished stroke keeps every side's work.
      applyRemoteToLive(current, {
        version: DRAWING_SCENE_VERSION,
        savedAt: pending.savedAt,
        elements: pending.elements,
        appState: pending.appState,
      });
    }
  };
  mount.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointerup', onGestureEnd);
  window.addEventListener('pointercancel', onGestureEnd);
  current.detachPointerListeners = () => {
    mount.removeEventListener('pointerdown', onPointerDown);
    window.removeEventListener('pointerup', onGestureEnd);
    window.removeEventListener('pointercancel', onGestureEnd);
  };

  // The app's one theme seam (theme-controller.ts broadcasts on every
  // switch, device mode included). The vendor's theme prop is a mount-
  // time snapshot: without this, toggling dark/light while a drawing is
  // open leaves the vendor's JS (popovers, exports) on the stale mode
  // even though the skin's tokens rescue the CSS. The listener rides the
  // instance and dies with standDownLive.
  current.themeListener = (event: Event): void => {
    const mode = (event as CustomEvent<{ mode?: string }>).detail?.mode;
    if (mode !== 'light' && mode !== 'dark') return;
    current.theme = mode;
    current.handle?.setTheme(mode);
  };
  document.addEventListener('padify:theme', current.themeListener);

  live = current;

  // The mount path, as a promise: one import attempt, then the paint.
  // Both the retry (below) and the callback re-entrancy guard read the
  // same disposal checks the original .then body carried.
  const importAndMount = async (): Promise<void> => {
    const canvas = await import('./canvas');
    if (current.disposed || !current.mount.isConnected || live !== current) {
      return; // the stage moved on mid-download — this mount is dead
    }
    loading.remove();
    current.handle = canvas.mountDrawingCanvas(mount, {
      initialScene: {
        elements: current.snapshot.elements,
        // The device's view preferences ride on top of the scene's appState
        // at this door too — the vendor starts on THIS device's zen and
        // snap, whatever the bytes once carried.
        appState: withDeviceViewPrefs(current.snapshot.appState, current.viewPrefs),
      },
      theme: current.theme,
      name: current.noteName,
      onChange: (next) => {
        current.snapshot = next;
        // The live toggle: the vendor's Preferences row and its keyboard
        // chord both surface here — a flip is remembered for this device
        // and the shell follows it (the tracker keeps quiet flips free).
        followViewPrefs(current, drawingViewPrefsOf(next.appState));
        flushSceneImages(current);
        // Mount-time defaults on an empty canvas: adopt, never announce
        // (see adoptDefaultsPending). The moment elements exist, the
        // window closes — a real edit announces with the adopted baseline.
        if (current.adoptDefaultsPending) {
          if (visibleElements(next.elements).length === 0) {
            current.adoptDefaultsPending = false;
            current.content = serializeAsFed(current);
            current.identity = liveIdentity(current);
            cancelAnnounce(current);
            return;
          }
          current.adoptDefaultsPending = false;
        }
        scheduleAnnounce(current);
      },
    });
    // Hydration results that queued while the chunk traveled, then
    // the open scene's own shopping list (hydrateSceneImages marks
    // the ids it answers, so this never double-loads).
    if (current.pendingFiles.length > 0) {
      current.handle.addFiles(current.pendingFiles);
      current.pendingFiles = [];
    }
    hydrateSceneImages(current);
  };

  /** The honest failure card — the drawing is safe, and the Retry action
   * is the deterministic hard refresh: the service worker re-fetches the
   * whole precache network-first, then the page reloads into the NEW
   * build (a deploy had renamed every chunk the running tab holds — no
   * in-tab retry can ever fetch a name that no longer exists). */
  const showCanvasErrorCard = (): void => {
    host.classList.remove(DRAWING_CANVAS_OPEN_CLASS, DRAWING_ZEN_MODE_CLASS);
    try {
      mount.replaceChildren(
        buildCard(
          'The canvas could not load',
          'The drawing is safe and syncs like any other note. Retry reopens it with the latest version of the app.',
          {
            label: 'Retry',
            onClick: () => {
              void import('../../install-pwa').then(({ reloadWithFreshShell }) =>
                reloadWithFreshShell(),
              );
            },
          },
        ),
      );
    } catch {
      /* the environment beneath the mount is gone — nothing to paint */
    }
  };

  void importAndMount().catch(() => {
    // A dead mount (dismissed, or the stage moved on) stays down; the
    // isConnected check also covers a torn-down test environment — the
    // island may take longer to REJECT than its suite takes to finish.
    if (current.disposed || live !== current || !current.mount.isConnected) return;
    // The one-shot retry (R3's open-glitch work): a transient failure —
    // a racing service-worker update, one flaky fetch — recovers in
    // place after a beat. Browsers do not memoize FAILED module fetches,
    // so the second import() re-requests the chunk. A real miss (the
    // old-hash-after-a-deploy case, a corrupt install) fails again and
    // gets the card with the Retry action instead of a dead end.
    setTimeout(() => {
      if (current.disposed || live !== current || !current.mount.isConnected) return;
      void importAndMount().catch(showCanvasErrorCard);
    }, 400);
  });
}

/**
 * Warms the vendor island while the app idles — the first canvas open
 * stops paying the chunk download on the spot. The mount path (below)
 * keeps its loading card; a warmed chunk just makes the card a cameo
 * instead of a wait. One-shot by nature: module evaluation caches the
 * island for the session, and the service worker keeps the chunk
 * runtime-cached beyond it.
 */
export function warmCanvasIsland(shouldWarm: () => boolean = () => true): void {
  const warm = (): void => {
    if (!shouldWarm()) {
      return;
    }
    void import('./canvas').catch(() => {
      /* offline or a corrupted chunk — the mount path owns the honest card */
    });
  };
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(() => warm(), { timeout: 4_000 });
  } else {
    window.setTimeout(warm, 2_500);
  }
}

/** The load/error/read-only card — the unsupported-note look, reused.
 * An optional action row (the error card's Retry) lands below the body. */
function buildCard(
  title: string,
  body: string,
  action?: { label: string; onClick: () => void },
): HTMLElement {
  const card = document.createElement('div');
  card.className = 'unsupported-note';
  card.dataset.noteType = 'drawing';

  const titleEl = document.createElement('p');
  titleEl.className = 'unsupported-note-title';
  titleEl.textContent = title;

  const bodyEl = document.createElement('p');
  bodyEl.className = 'unsupported-note-body';
  const text = document.createElement('span');
  text.textContent = body;
  bodyEl.append(text);

  card.append(titleEl, bodyEl);

  if (action) {
    const row = document.createElement('div');
    row.className = 'unsupported-note-actions';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'unsupported-note-action';
    button.textContent = action.label;
    button.addEventListener('click', action.onClick);
    row.append(button);
    card.append(row);
  }
  return card;
}

// ---------------------------------------------------------------------------
// The surface
// ---------------------------------------------------------------------------

export class DrawingNoteSurface implements NoteSurface {
  readonly kind = 'json' as const;
  /** The canvas IS the editable — this surface writes the note. */
  readonly editable = true;

  display(host: HTMLElement, note: SurfaceNote | null): void {
    host.setAttribute('contenteditable', 'false');

    if (!note) {
      standDownLive();
      host.replaceChildren();
      host.scrollTop = 0;
      return;
    }

    // This surface claims the TYPE; a json note of any other type takes
    // the opaque card (defensive — noteSurfaceFor already routes by
    // type, but commit()/clear() feed this surface directly).
    if (note.noteType !== 'drawing') {
      standDownLive();
      opaqueNoteSurface.display(host, note);
      return;
    }

    // A newer build's format: the card, never the canvas — editing it
    // would rewrite bytes this build cannot interpret (the envelope
    // rule; capture() stays null through the read-only path below).
    if (sceneIsFromNewerBuild(note.content)) {
      standDownLive();
      host.replaceChildren(
        buildCard(
          'Drawing — a newer Padify wrote this scene',
          'The note is stored safely and syncs untouched. Open it on a device with a newer Padify to edit it.',
        ),
      );
      host.scrollTop = 0;
      return;
    }

    // Junk bytes — a truncated IndexedDB write, a damaged sync row, any
    // non-empty content this build cannot parse: the read-only card,
    // never the canvas. scene.ts's contract is explicit ("parse failures
    // never rewrite the note... the placeholder surface's capture answers
    // null, so unknown can never mean damaged"): mounting an empty scene
    // here would let the next tab-switch capture overwrite the original
    // bytes with an empty canvas, with no user edit and no warning. The
    // newer-format branch above is the same discipline — this closes the
    // one path that skipped it.
    if (parseDrawingScene(note.content) === null && note.content.trim() !== '') {
      standDownLive();
      host.replaceChildren(
        buildCard(
          'Drawing — the scene could not be read',
          'The note is stored safely, syncs untouched, and nothing was overwritten. Open it on the device it was drawn on to recover it.',
        ),
      );
      host.scrollTop = 0;
      return;
    }

    const scene = parseDrawingScene(note.content) ?? emptyDrawingScene();
    // The name the VENDOR's own faces speak (its export dialogs' file
    // names, its ProjectName field) is the note as the rail calls it —
    // the display title, so a fresh drawing's exports answer
    // "Drawing.excalidraw", the same name every Padify export surface
    // has always spoken.
    const name = deriveTabTitle({ ...note, name: note.name ?? null });
    const noteId = typeof note.id === 'string' ? note.id : null;

    const current = liveFor(host);
    if (current) {
      // drawing → drawing: reuse the mounted canvas.
      current.noteId = noteId;
      feedLiveScene(current, scene, name);
    } else {
      mountLiveCanvas(host, scene, noteId, name);
    }
    host.scrollTop = 0;
  }

  capture(host: HTMLElement | null): string | null {
    const current = liveFor(host);
    if (!current) return null;
    const asFed = serializeAsFed(current);
    // Unchanged scenes answer the fed bytes themselves — a pre-flush
    // capture on a clean note never rewrites a single byte. "Unchanged" is
    // the identity reading (see LiveDrawingCanvas.identity): the vendor's
    // volatile-field churn is not an edit, so it never rewrites a byte
    // either.
    if (asFed === current.content || liveIdentity(current) === current.identity) {
      return current.content;
    }
    return serializeStamped(current);
  }

  visibleText(_host: HTMLElement | null, note: SurfaceNote): string {
    return drawingScenePlainText(note.content);
  }

  commit(host: HTMLElement | null, content: string): boolean {
    if (host) {
      // Snapshot restores repaint from the fresh bytes; the caller owns
      // the persist (no port channel exists for this kind).
      this.display(host, { content, noteType: 'drawing' });
    }
    return false;
  }

  /**
   * The quiet path for a change from elsewhere (see applyRemoteToLive): a
   * drawing the user is looking at takes another device's strokes without
   * the note-switch repaint — no history wipe, no re-center, a stroke in
   * flight kept. False when no live canvas paints this host or the bytes
   * are not a scene this build reads (the caller's repaint then shows the
   * honest card).
   */
  applyRemote(host: HTMLElement, note: SurfaceNote): boolean {
    const current = liveFor(host);
    if (!current || note.noteType !== 'drawing') {
      return false;
    }
    if (parseDrawingScene(note.content) === null && note.content.trim() !== '') {
      return false;
    }
    applyRemoteToLive(current, parseDrawingScene(note.content) ?? emptyDrawingScene());
    return true;
  }

  focusTarget(host: HTMLElement): HTMLElement | null {
    const current = liveFor(host);
    // The wrapper is focusable (tabindex -1) even while the chunk loads,
    // so focusEditor's retry loop lands somewhere sane immediately.
    return current ? current.mount : null;
  }

  dismiss(_host: HTMLElement): void {
    // The stage changes hands: the React root unmounts with the wrapper,
    // and a pending announce dies here — never after another surface has
    // painted the host.
    standDownLive();
  }

  clear(host: HTMLElement): void {
    const current = liveFor(host);
    if (current) {
      // The app's confirmed destructive flow empties the scene; the
      // caller owns the persist (the model goes '' right after this).
      // The equality base follows so the vendor's onChange for the
      // repaint stays quiet — clearing must not schedule a write.
      const empty = emptyDrawingScene();
      feedLiveScene(current, empty, current.noteName);
      return;
    }
    this.display(host, { content: '', noteType: 'drawing' });
  }
}

registerNoteSurfaceForType('drawing', new DrawingNoteSurface());

// ---------------------------------------------------------------------------
// The unified export dialog's drawing seams — the vendor dialogs' own
// engine, delegated from the app's ONE export popup
// ---------------------------------------------------------------------------

/**
 * One drawing export session — what the unified export dialog's drawing
 * rows hold from open: the clone-at-open snapshot (the native dialog's
 * own discipline — the exported state cannot shift under the dialog) plus
 * the live seams that drive the built-in pipeline (resolve = the
 * only-selected semantics, prefs = the native switch actions' writes,
 * preview = the native preview's own render, image/sceneJSON = the native
 * presses). Every seam IS the function the vendor's own dialogs call —
 * canvas.ts hands them over from the fork's export block; nothing here is
 * re-implemented.
 */
export interface DrawingExportSession {
  /** The cloned-at-open appState (the option defaults ride in it). */
  appState: Record<string, unknown>;
  /** The cloned-at-open elements. */
  elements: Record<string, unknown>[];
  /** The cloned-at-open files map (image bytes — the preview and the
   * PNG/SVG presses need them for image elements). */
  files: Record<string, unknown>;
  /** Whether any element is selected in the snapshot — the native
   * dialog's own hasSelection (the only-selected row's gate and its
   * default: a selection present means only-selected STARTS checked). */
  hasSelection: boolean;
  /** The clipboard press's visibility rule, the vendor's own
   * (probablySupportsClipboardBlob || isFirefox). */
  clipboardSupported: boolean;
  /** The built-in selection/frame resolution for the current values. */
  resolveElements(selectionOnly: boolean): {
    elements: Record<string, unknown>[];
    exportingFrame: unknown;
  };
  /** The native switch actions' write-through (appState, live). */
  setPrefs(prefs: {
    background?: boolean;
    embedScene?: boolean;
    scale?: 1 | 2 | 3;
    dark?: boolean;
    name?: string;
  }): void;
  /** The native preview's own render — answers the canvas element. */
  renderPreview(request: {
    elements: Record<string, unknown>[];
    exportingFrame: unknown;
    background: boolean;
    dark: boolean;
    maxWidthOrHeight: number;
  }): Promise<HTMLCanvasElement>;
  /** The native press — App.onExportImage's own body (the live appState
   * and files are the config; the name is the dialog's stem). */
  exportImage(
    kind: 'png' | 'svg' | 'clipboard',
    name: string,
    elements: Record<string, unknown>[],
    exportingFrame: unknown,
  ): Promise<void>;
  /** The JSON dialog's own save — the live scene out as .excalidraw.
   * RETAINED SEAM: the UI row that called it died with the
   * Excalidraw-export retirement (Stage 3) — it survives as the code-level
   * recovery hatch (the vendor's saveAsJSON, one call away if the UI ever
   * needs the door back). */
  exportSceneJSON(name: string): Promise<void>;
}

/**
 * Opens a drawing export session on the live canvas — the unified export
 * dialog's drawing rows call this at open. Null when no live canvas
 * answers (the error card, the load card, another surface's stage): the
 * caller falls back to the envelope rows — the honest face when the
 * canvas itself cannot answer.
 */
export function getDrawingExportSession(): DrawingExportSession | null {
  const current = live;
  if (!current || !current.handle || current.disposed || !current.mount.isConnected) {
    return null;
  }
  const snapshot = current.handle.getExportSnapshot();
  if (!snapshot) return null;
  const handle = current.handle;
  // hasSelection, the vendor's own semantics spelled structurally: some
  // element in the snapshot carries a truthy selectedElementIds entry.
  const selectedIds = snapshot.appState.selectedElementIds;
  const hasSelection =
    !!selectedIds &&
    typeof selectedIds === 'object' &&
    snapshot.elements.some((element) => {
      const id = (element as { id?: unknown }).id;
      return typeof id === 'string' && Boolean((selectedIds as Record<string, unknown>)[id]);
    });
  return {
    appState: snapshot.appState,
    elements: snapshot.elements,
    files: snapshot.files,
    hasSelection,
    clipboardSupported: snapshot.clipboardSupported,
    resolveElements: (selectionOnly) => handle.resolveExportElements(snapshot, selectionOnly),
    setPrefs: (prefs) => handle.setExportPrefs(prefs),
    renderPreview: (request) =>
      handle.renderExportPreview({
        elements: request.elements,
        appState: snapshot.appState,
        files: snapshot.files,
        exportingFrame: request.exportingFrame,
        background: request.background,
        dark: request.dark,
        maxWidthOrHeight: request.maxWidthOrHeight,
      }),
    exportImage: (kind, name, elements, exportingFrame) =>
      handle.exportImage(kind, name, elements, exportingFrame),
    exportSceneJSON: (name) => handle.exportSceneJSON(name),
  };
}

/**
 * Whether a drawing canvas answers right now — the generic "is the
 * drawing live" answer (tests pin it; the unified export dialog asks the
 * sharper getDrawingExportSession() instead). The app-level export chord
 * (app-shortcuts.ts) now claims Ctrl+Shift+E on EVERY note kind — the
 * unified dialog answers everywhere, the drawing rows included.
 */
export function drawingCanvasIsLive(): boolean {
  const current = live;
  return Boolean(current && current.handle && !current.disposed && current.mount.isConnected);
}

/**
 * The share seam (R4, the plan's last unchecked phase-3 milestone): a
 * drawing shared as a link must not carry the raw scene JSON — the
 * viewer would show a wall of elements. This renders the scene to a PNG
 * data URL (scale 1, the scene's own background) and hands it to the
 * share pipeline as the link's content; the viewer's drawing branch
 * paints it as the image it is.
 *
 * The FRESH source wins: a mounted canvas for the same note answers its
 * live scene (the model lags the announce debounce); otherwise the
 * passed content parses and the scene's fileIds hydrate from the
 * attachment store (local first, the cloud's lazy pull), the same
 * shopping list an open runs. Refuses honestly (null) when nothing
 * renders: the caller keeps its previous behavior (the emptiness gate
 * never let an empty scene reach a link anyway).
 */
export async function snapshotDrawingContent(
  content: string,
  noteId: string | null,
): Promise<string | null> {
  let scene: DrawingCanvasScene;
  // Assigned on every path below (the live branch, the hydration try,
  // and its catch — a failed hydration exports with a null map, the
  // gray placeholder being the honest render).
  let files: BinaryFiles | null;
  const current = live;
  const liveMatches =
    current &&
    current.handle &&
    !current.disposed &&
    current.mount.isConnected &&
    (noteId === null || current.noteId === noteId);
  if (liveMatches && current) {
    scene = current.handle!.getScene();
    files = current.handle!.getFiles();
  } else {
    const parsed = parseDrawingScene(content);
    if (parsed === null || parsed.elements.length === 0) {
      return null;
    }
    scene = { elements: parsed.elements, appState: parsed.appState };
    try {
      const loaded = await loadSceneFiles(idsNeedingHydration(parsed.elements, new Set<string>()));
      // The structural mirror crosses into the vendor's files-map shape
      // here — the same one cast the handle's addFiles carries.
      files = Object.fromEntries(loaded.map((file) => [file.id, file])) as BinaryFiles;
    } catch {
      files = null; // an image element exports as the gray placeholder
    }
  }
  const visible = visibleElements(scene.elements as DrawingSceneElement[]);
  if (visible.length === 0) {
    return null;
  }
  try {
    const canvas = await import('./canvas');
    const blob = await canvas.renderDrawingImage('png', scene, files, {
      background: true,
      scale: 1,
    });
    if (!(blob instanceof Blob)) {
      return null;
    }
    return await blobToDataURL(blob);
  } catch {
    return null;
  }
}
