/**
 * The Excalidraw island — the ONE module that knows the vendor exists.
 *
 * This file is loaded exclusively through `import('./canvas')` (the drawing
 * surface's lazy chunk), so React + the canvas (~1–2 MB) join the app only
 * when the first drawing note opens — the same lazy-chunk pattern as the
 * unicode table and the PDF/DOCX exporters. The chunk is runtime-cached by
 * the service worker on first use (never precached — see
 * scripts/build-sw.mjs's three-way classification), so offline works from
 * the second drawing on.
 *
 * THE 2026-11-24 RESTART (issue #172): the island ships the vendor's OWN
 * chrome — the same chrome excalidraw.com renders — not a re-themed copy
 * of it. The previous build wrapped the vendor in a 483-line skin
 * (canvas-skin.css) and a curated three-item menu; the owner called that
 * "wrapped a skin over it" and wanted it to "look exactly like the native
 * one looks in its own website". So: no skin (the vendor's glass islands
 * stand — their accents rode the brand purple until the de-purple pass
 * below), the menu is the vendor's own default
 * composition minus the white-label policy items (Socials, Excalidraw+
 * /Sign up, Live collaboration — no backend — and the theme toggle /
 * clear-canvas / JSON-export actions, whose doors stay app-owned), and
 * the AI/mermaid trigger is on (client-side, no keys). Padify keeps only
 * what integration demands: the asset path (CSP: no CDN), the image gates
 * (insert-time resize + the wire's byte ceiling), the theme follow (the
 * app's switch reaches the mounted canvas), and the attachment spine
 * around the vendor's files map (canvas-images.ts).
 *
 * THE 2026-11-30 ADAPTATION PASS (the owner's follow-up): the pad joins
 * the REST of the app. The one piece of the site's chrome that read as a
 * costume in reverse — the vendor's hand-drawn WelcomeScreen billboard
 * (the EXCALIDRAW wordmark, "Diagrams. Made. Simple.", arrows to its own
 * menu/tools, an Open row duplicating the app's own import door) — is
 * retired here: it was vendor branding on the app's stage. The follow-up
 * verdict removed the replacement hint line too: an empty scene is a
 * BARE STAGE — no billboard, no placeholder, the same quiet a text note
 * keeps before its first character.
 *
 * THE DE-PURPLE PASS (same day, the owner: "right now it's purple and
 * things"): the vendor stays native UNDERNEATH — its layout, islands and
 * interactions are untouched — but the purple family rides the app's own
 * monochrome now. 16-editor-shell.css maps the vendor's brand variables
 * (--color-primary*, --color-selection, --color-surface-*,
 * --color-on-primary-container, the link/focus/slider accents) onto the
 * app tokens (--vz-*) at the host seam, both themes; the canvas renderer
 * reads --color-selection from computed style, so the selection box
 * follows. Not a pixel-match of the app's own UI — the owner: "doesn't
 * have to look exactly like the actual app ui" — just the app's colors
 * in the vendor's own voice. Everything the vendor owns between the
 * islands (tools, hint banner, menus, zoom) stays native.
 *
 * WHAT THE HOST OWNS vs WHAT THE VENDOR OWNS: the surface (surface.ts)
 * owns the note lifecycle — what scene is fed, when saves are announced,
 * what happens on switch/commit/clear. This module only adapts the
 * Excalidraw component to that contract:
 *  - `mountDrawingCanvas()` renders the component with the native chrome
 *    and bridges the vendor's onChange into the surface's announce.
 *  - `renderDrawingImage()` is the render engine behind the share/snapshot
 *    seams (surface.ts) — the same engine the vendor's own dialogs call.
 *  - the export seams (getExportSnapshot / resolveExportElements /
 *    setExportPrefs / renderExportPreview / exportImage / exportSceneJSON)
 *    are the vendor dialogs' own engine, handed to the app's ONE unified
 *    export dialog: 100% of the built-in features (only-selected,
 *    background, dark mode, embed scene, the 1×/2×/3× scale, the live
 *    preview, the PNG/SVG/clipboard presses, the .excalidraw scene save),
 *    done in the exact built-in way — the same functions the vendor's own
 *    ImageExportDialog and JSONExportDialog call, through the fork's
 *    index.tsx re-export block.
 *
 * NO JSX BY DESIGN: the app is a vanilla-TS codebase with no JSX tooling;
 * `createElement` keeps this island a plain .ts file (no tsconfig/eslint
 * JSX setup, no prettier JSX surprises) — the mount reads as one prop bag.
 */

// The asset path goes FIRST: the vendor's font registry is built during
// module evaluation, so window.EXCALIDRAW_ASSET_PATH must exist before
// this tree's imports run (see canvas-assets.ts — CSP blocks the vendor's
// CDN fallback, so the same-origin copy is the only live source).
import './canvas-assets';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  Excalidraw,
  MainMenu,
  exportScene,
  getCommonBounds,
  // The fork's export-pipeline re-exports (vendor/excalidraw/excalidraw/
  // index.tsx's PADIFY FORK block) — the vendor dialogs' own engine,
  // driven behind the app's ONE unified export dialog: exportCanvas is
  // App.onExportImage's body (the PNG/SVG/clipboard presses, the
  // .excalidraw.png double extension, the error classes),
  // prepareElementsForExport is the built-in selection/frame resolution
  // (the "only export selected items" feature), getExportConfigFromAppState
  // turns the same switches, canvasToBlob is the preview's viability
  // check, saveAsJSON is the JSON dialog's own .excalidraw save, and
  // probablySupportsClipboardBlob gates the clipboard press the same way.
  exportCanvas,
  prepareElementsForExport,
  getExportConfigFromAppState,
  canvasToBlob,
  saveAsJSON,
  probablySupportsClipboardBlob,
  isFirefox,
  cloneJSON,
  DEFAULT_EXPORT_PADDING,
  ExportImageIcon,
  // The vendor's own remote-update classification: an update flagged
  // NEVER never reaches the undo stack — the documented path for "a
  // collaborator's change landed" (see applyRemoteScene).
  CaptureUpdateAction,
} from '@excalidraw/excalidraw';
// The island's error boundary — a vendor render error (the stale-build
// menu-crash class, any edge case) becomes the app's error card with a
// Retry instead of the whole tree unmounting (a white screen). This is
// the module's ONLY other import beyond the vendor: react itself.
import { IslandErrorBoundary, type IslandErrorCardSpec } from './island-boundary';
// Types-only subpath (the package's exports map points "/types" at its
// d.ts tree) — no runtime cost, no phantom-module games.
import type {
  AppState,
  BinaryFileData,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from '@excalidraw/excalidraw/types';
// The vendor's styles ride the source import itself: the vendored
// index.tsx imports its own css (css/app.scss, css/styles.scss,
// fonts/fonts.css — plus every component's scss), so importing
// '@excalidraw/excalidraw' above injects the vendor css as part of the
// module graph — the dist era's separate index.css entry (the compiled
// flat file) does not exist in the source tree, and the app does not
// import it anymore. Import order below is still what matters:
import './island-shield.css';
import type { CanvasImageFile } from './canvas-images';
// The vendor's insert-time byte gate speaks the wire contract's number
// (shared/wire.ts) — the same 5 MB every capture path and the server's
// upload route enforce.
import { MAX_ATTACHMENT_BYTES } from '../../../shared/wire';

/** The canvas's theme — the vendor's Theme, spelled without a type import
 * so this module owns its own contract ('light' | 'dark'). */
export type DrawingCanvasTheme = 'light' | 'dark';

// The bare stage's one default (the pencil on an element-less scene) —
// a vendor-free rule every door below asks (fresh-scene.ts owns the why).
import { freshSceneAppState } from './fresh-scene';

/** One scene as the surface sees it: verbatim element records plus the
 * live appState (the whitelist is applied at serialization time, in
 * scene.ts — this module never curates what it does not own). */
export interface DrawingCanvasScene {
  elements: Record<string, unknown>[];
  appState: Record<string, unknown>;
}

/** The mounted canvas, from the surface's point of view. */
export interface DrawingCanvasHandle {
  /** Replaces the whole scene (a note switch or a fresh-bytes repaint). */
  updateScene(scene: DrawingCanvasScene): void;
  /**
   * A change from ELSEWHERE lands on the live canvas — the vendor's own
   * remote-update path. Unlike updateScene this is not a note switch: the
   * undo stack survives (CaptureUpdateAction.NEVER), the viewport holds
   * still (no re-center), and the surface has already reconciled the
   * bytes with the live scene, so nothing in flight is replaced away.
   */
  applyRemoteScene(scene: DrawingCanvasScene): void;
  /** Drops the undo history (it must never cross a note boundary). */
  clearHistory(): void;
  /** The DEVICE's view preferences (zen mode, snap-to-objects — the
   * surface's view-prefs.ts) land in the vendor's appState without a
   * scene replace: the choice changed underneath the canvas (the settings
   * store), and the vendor's chrome and the shell follow it live. */
  setViewPrefs(prefs: { zenModeEnabled: boolean; objectsSnapModeEnabled: boolean }): void;
  /** Re-renders with a new file name (exports and `.excalidraw` saves). */
  rename(name: string): void;
  /** Centers the viewport on the scene's content. */
  scrollToContent(): void;
  /** Follows the app's theme switch without a remount (the vendor's theme
   * prop is a controlled value — a stale one leaves vendor JS (popovers,
   * exports) branching on the wrong mode even while the CSS follows). */
  setTheme(theme: DrawingCanvasTheme): void;
  /** The live scene (non-deleted elements are the caller's business). */
  getScene(): DrawingCanvasScene;
  /** The unified export dialog's open-time snapshot — the native dialog's
   * own cloneJSON discipline (appState + elements + files cloned at open,
   * so the exported state cannot shift under the dialog). The clipboard
   * gate rides along (the vendor's own rule: probablySupportsClipboardBlob
   * || isFirefox). Null while the API is not ready. */
  getExportSnapshot(): {
    appState: Record<string, unknown>;
    elements: Record<string, unknown>[];
    files: Record<string, unknown>;
    clipboardSupported: boolean;
  } | null;
  /** The built-in selection/frame resolution for the current option values
   * — prepareElementsForExport itself, on the SNAPSHOT (the "only export
   * selected items" feature, the exact built-in semantics). */
  resolveExportElements(
    snapshot: { appState: Record<string, unknown>; elements: Record<string, unknown>[] },
    selectionOnly: boolean,
  ): { elements: Record<string, unknown>[]; exportingFrame: unknown };
  /** Writes the export preferences into the live appState — the native
   * dialog's own switch actions (actionChangeExportBackground/
   * EmbedScene/Scale/ProjectName, actionExportWithDarkMode with its
   * session override via the vendor-side fork edit). */
  setExportPrefs(prefs: {
    background?: boolean;
    embedScene?: boolean;
    scale?: 1 | 2 | 3;
    dark?: boolean;
    name?: string;
  }): void;
  /** The native preview's own render — exportScene('canvas') on the
   * snapshot elements with the live toggle values and scale 1 (the
   * preview fits the stage), the padding and the stage's own box as
   * maxWidthOrHeight; canvasToBlob's CANVAS_POSSIBLY_TOO_BIG check rides
   * along. Answers the canvas element (the caller centers it). */
  renderExportPreview(request: {
    elements: Record<string, unknown>[];
    appState: Record<string, unknown>;
    files: Record<string, unknown>;
    exportingFrame: unknown;
    background: boolean;
    dark: boolean;
    maxWidthOrHeight: number;
  }): Promise<HTMLCanvasElement>;
  /** The native presses — App.onExportImage's own body: exportCanvas over
   * the LIVE appState/files/name (so the option writes above are the
   * config), the PNG/SVG file saves (the .excalidraw.png/.excalidraw.svg
   * double extension when the scene is embedded) and the clipboard copy
   * (the built-in error classes ride along as the thrown message). */
  exportImage(
    kind: 'png' | 'svg' | 'clipboard',
    name: string,
    elements: Record<string, unknown>[],
    exportingFrame: unknown,
  ): Promise<void>;
  /** The JSON dialog's own save — saveAsJSON on the LIVE scene (elements
   * including the deleted undo trail, appState, files) out as a
   * .excalidraw file. */
  exportSceneJSON(name: string): Promise<void>;
  /** Feeds the vendor image bytes the scene's fileIds reference (the
   * hydration pass — canvas-images.ts loads them from the attachment
   * store). Calls that land before the vendor API is ready queue and
   * flush the moment it fires. The structural mirror (CanvasImageFile)
   * crosses into the vendor's BinaryFileData at this module's boundary. */
  addFiles(files: CanvasImageFile[]): void;
  /** The vendor's live files map — the flush's diff base (canvas-images.ts
   * persists the ids this device does not hold yet). */
  getFiles(): BinaryFiles;
  /** Stands the island down: unmounts React, releasing every listener. */
  unmount(): void;
}

export interface MountDrawingCanvasOptions {
  /** The scene to open with (elements + appState verbatim from the note). */
  initialScene: DrawingCanvasScene;
  /** The app's theme at mount time ('light' | 'dark'). */
  theme: DrawingCanvasTheme;
  /** The file name for exports/`.excalidraw` saves (the note's name). */
  name: string;
  /** Fires on every canvas mutation (elements, appState — and the files
   * map rides the vendor's third argument, kept for getFiles()). */
  onChange(scene: DrawingCanvasScene): void;
}

/**
 * The native chrome, as a prop bag for the component. The canvasActions
 * gates keep the app-owned doors shut (clear-canvas — the Padify-confirmed
 * flow owns it; the theme toggle — the app's theme switch is the one
 * authority), while the vendor's file machinery stays reachable where it
 * serves a door that is not the app's: Open (LoadScene) and the fileHandle-
 * gated Save row (dormant unless a scene was loaded from disk — the import
 * door's own round trip). The app's ONE export dialog owns every export —
 * the vendor's ImageExportDialog/JSONExportDialog never open anywhere (the
 * .excalidraw save itself retired from the UI, Stage 3). The main menu
 * children mirror the vendor's own fallback composition (Open, Save to…,
 * Export image…, Search, Help, canvas background) minus the white-label
 * policy items — see the module docstring.
 */
/** The island's error card — the same words the chunk-load failure's
 * card speaks, the same Retry (the deterministic fresh-shell reload;
 * see install-pwa.ts's reloadWithFreshShell for why an in-tab retry
 * cannot refetch a chunk name a deploy renamed).
 *
 * Loaded lazily inside the press so the boundary module stays free of
 * app-bundle edges — the click is the only moment it is needed. */
const islandErrorCard: IslandErrorCardSpec = {
  title: 'The canvas could not load',
  body: 'The drawing is safe and syncs like any other note. Retry reopens it with the latest version of the app.',
  retryLabel: 'Retry',
};

const reloadIsland = (): void => {
  void import('../../install-pwa').then(({ reloadWithFreshShell }) => reloadWithFreshShell());
};

function drawingCanvasElement(
  options: MountDrawingCanvasOptions,
  initialData: object,
  onApi: (api: ExcalidrawImperativeAPI | null) => void,
  onFiles: (files: BinaryFiles) => void,
  onLibraryChange: (items: readonly object[]) => void,
): ReturnType<typeof createElement> {
  return createElement(
    IslandErrorBoundary,
    { card: islandErrorCard, onRetry: reloadIsland },
    createElement(
      Excalidraw,
      {
        initialData,
        theme: options.theme,
        name: options.name,
        autoFocus: true,
        // Native keyboard parity (R2): the vendor binds at the document, so
        // the tool chords answer while a drawing note is active even before
        // the canvas takes focus — the same behavior the site has. The scope
        // IS the mount lifetime: a dismissed drawing unmounts the component
        // and the binding goes with it. The app's own chords still win: the
        // app's dispatcher registers on the same node (document, bubble)
        // at boot — before the canvas ever mounts — and answers its chords
        // with stopImmediatePropagation, so the vendor's handler (registered
        // later, same phase) never sees them (app-shortcuts.ts).
        handleKeyboardGlobally: true,
        onChange: (elements: readonly object[], appState: AppState, files: BinaryFiles) => {
          onFiles(files);
          options.onChange({
            elements: elements as Record<string, unknown>[],
            appState: appState as unknown as Record<string, unknown>,
          });
        },
        // THE LIBRARY PERSISTENCE (the owner: "currently it doesn't
        // work"): the vendor's Library persists ONLY when the host wires
        // this prop (or the useHandleLibrary hook) — without it, every
        // saved item died with the mount. The handler lives in the mount
        // closure below: it loads the stored library once the API arrives
        // and writes every change back under padify.excalidraw.library
        // (see library-browser.ts, which owns the same key).
        onLibraryChange: (items: readonly object[]) => {
          onLibraryChange(items);
        },
        UIOptions: {
          canvasActions: {
            loadScene: true,
            saveToActiveFile: true,
            saveAsImage: true,
            changeViewBackgroundColor: true,
            // The vendor's saveFileToDisk engine — no menu row of its own
            // anymore. It powers the session seam's exportSceneJSON (the
            // retained recovery hatch, surface.ts) and the fileHandle-gated
            // Save row's resave path; the .excalidraw SAVE has no UI door
            // since the Stage-3 retirement.
            export: { saveFileToDisk: true },
            // The app-owned doors (see the module docstring).
            clearCanvas: false,
            toggleTheme: false,
          },
          // The image tool is ON — images are the attachment store's real
          // tenant (canvas-images.ts owns the persistence spine around
          // whatever the vendor inserts). The gates ride the master-only
          // imageOptions prop: a 1920-px long edge and the wire contract's
          // byte ceiling (shared/wire.ts — the same 5 MB every capture path
          // and the server's upload route enforce). A file over either
          // fails at insert, never at sync; the ids the vendor mints are
          // content hashes, so one image pasted twice is one store row.
          tools: { image: true },
        },
        imageOptions: {
          maxWidthOrHeight: 1920,
          maxFileSizeBytes: MAX_ATTACHMENT_BYTES,
        },
        // Master's prop name for the imperative-API callback (stable renamed
        // it excalidrawAPI; the surface's queue-until-ready handle leans on
        // this firing the moment the component is mounted).
        onExcalidrawAPI: onApi,
      },
      // The empty scene's answer is the SHELL's now — the vendor's
      // hand-drawn welcome billboard died in the 2026-11-30 adaptation
      // pass (its wordmark, tagline, arrows and Open row were vendor
      // branding on the app's stage; see the module docstring). surface.ts
      // renders the app's one-line hint beside this mount and paints it
      // from the scene's emptiness — nothing mounts here for it.
      // The main menu, the vendor's way: the fallback composition minus the
      // policy items. SearchMenu (Find on canvas) rides in — native chrome
      // the curated build had off. The command palette does NOT: the vendor
      // exports the component for hosts to compose (excalidraw.com mounts it
      // at its app layer; the vendor's own chrome never mounts one) and this
      // file once did the same — the mount, its menu row and every chord it
      // bound died with that composition. Its doors stay open where they
      // already lived: Find is the row below, the export/background rows and
      // the Preferences submenu keep theirs, and the sheet owns the chords.
      //
      // THE EXPORT ROW (the unified export pass): the menu carries ONE
      // export row now — "Export image…" opens the app's ONE export dialog
      // (the same face every note type's export answers) on its PNG format,
      // the same destination the vendor's own ImageExportDialog was. Its
      // sibling — "Export…", the vendor's JSONExportDialog door, unified
      // onto the dialog's .excalidraw scene row — DIED with the
      // Excalidraw-export retirement (Stage 3): the scene save left the
      // dialog's face entirely, the .padify envelope leads it instead, and
      // the dialog this row opens carries the built-in feature set on the
      // built-in pipeline (the seams at the handle below). The row keeps
      // its identity (glyph, label, test id, the Ctrl+Shift+E hint).
      createElement(
        MainMenu,
        undefined,
        createElement(MainMenu.DefaultItems.LoadScene),
        createElement(MainMenu.DefaultItems.SaveToActiveFile),
        createElement(
          MainMenu.Item,
          {
            key: 'export-image',
            icon: ExportImageIcon,
            'data-testid': 'image-export-button',
            shortcut: 'Ctrl+Shift+E',
            onSelect: () => {
              document.dispatchEvent(
                new CustomEvent('padify:open-export', { detail: { initialTypeId: 'png' } }),
              );
            },
            // data-testid rides JSX's own data-* allowance in the
            // vendor's rows; createElement's object literal takes the one
            // boundary cast every vendor crossing in this module takes.
          } as never,
          'Export image…',
        ),
        createElement(MainMenu.Separator),
        createElement(MainMenu.DefaultItems.SearchMenu, {}),
        // The Help row is the app's unified shortcuts sheet — the ONE help
        // surface on the canvas: issue #179 folds the shortcut story into
        // the sheet (this pane opens on its Drawing tab). The vendor's own
        // dialog is deleted at the render tree (patches/): the footer's
        // "?" button, the "?" chord, the welcome screen's Help row and the
        // dialog component all went with it — nothing here or anywhere on
        // the canvas answers to the vendor's help anymore.
        createElement(
          MainMenu.Item,
          {
            key: 'keyboard-shortcuts',
            shortcut: 'Ctrl+K',
            children: null,
            onSelect: () => {
              // document, not window — window-dispatched events never reach
              // document-level listeners (the app's bridge lives there, the
              // same bus padify:open-link rides).
              document.dispatchEvent(
                new CustomEvent('padify:open-shortcuts', { detail: { pane: 'drawing' } }),
              );
            },
          },
          'Keyboard shortcuts',
        ),
        // The vendor’s OWN Preferences submenu — the same component the
        // site renders (MainMenu.DefaultItems.Preferences, exported by the
        // pin all along). The previous build hand-composed three inline rows
        // (snap, grid, zen) because the FALLBACK composition has no
        // Preferences section — true, but the submenu component ships with
        // the site’s full row set (tool lock, snap, grid, zen, view mode,
        // minimap, element properties, arrow binding, midpoint snapping,
        // hints). Persistence is unchanged: the toggles flip appState, the
        // change rides onChange into the surface, and the whitelist carries
        // zen + snap + grid exactly as before; the rest are session-only,
        // same as the site.
        createElement(MainMenu.DefaultItems.Preferences),
        createElement(MainMenu.Separator),
        createElement(MainMenu.DefaultItems.ChangeCanvasBackground),
      ),
    ),
  );
}

/** The vendor's updateScene payload shape — the verbatim scene records
 * cross this boundary with one cast (they ARE the vendor's elements;
 * this build just refuses to interpret them on the way). */
type UpdateScenePayload = Parameters<ExcalidrawImperativeAPI['updateScene']>[0];

/**
 * Mounts the canvas island into `mount` (the surface's wrapper). The
 * handle's methods are safe against a not-yet-ready API (calls before the
 * `excalidrawAPI` callback fires queue onto the freshly mounted instance).
 */
export function mountDrawingCanvas(
  mount: HTMLElement,
  options: MountDrawingCanvasOptions,
): DrawingCanvasHandle {
  let api: ExcalidrawImperativeAPI | null = null;
  let root: Root | null = createRoot(mount);
  let props = options;
  /** The vendor's live files map, kept from every onChange — getFiles()'s
   * answer and the flush's diff base (canvas-images.ts persists what this
   * device does not hold). */
  let latestFiles: BinaryFiles = {};
  /** Hydration calls that landed before the API callback fired — flushed
   * the moment it does (the queue is small: a scene's fileIds). */
  let pendingFiles: CanvasImageFile[] = [];
  /** The library's gate: false until the stored library has ridden into
   * the vendor (or the attempt failed) — persistence writes park behind
   * it so the init read can never be clobbered by the empty start. */
  let libraryReady = false;

  /** The master's setViewport(): navigate the viewport to the scene's
   * non-deleted bounds. The target goes in as BOUNDS (not element
   * records) so navigation works the same tick the elements are fed —
   * setViewport only resolves element records that are already on the
   * canvas, and updateScene applies on the next render. */
  const centerOnContent = (elements: readonly Record<string, unknown>[]): void => {
    if (!api) return;
    const visible = elements.filter((element) => element.isDeleted !== true);
    if (visible.length === 0) return;
    api.setViewport({
      target: getCommonBounds(visible as never),
      fit: 'none', // center on the content, keep the zoom
    });
  };

  const render = (): void => {
    if (!root) return;
    // initialData only takes effect on the FIRST render; the rename
    // re-render passes it unchanged (ignored) and swaps `name`. The font
    // default is the vendor's own: new text speaks the hand-drawn
    // Excalifont, exactly like excalidraw.com ("exactly like native"
    // includes the pen). A scene that carries its own pick — every
    // previously saved scene does, the whitelist persists the key —
    // wins through the verbatim appState spread.
    root.render(
      drawingCanvasElement(
        props,
        {
          elements: options.initialScene.elements,
          // No appState defaults here — deliberately. The vendor's own
          // defaults ARE excalidraw.com's defaults (the site renders this
          // exact component with none either): the minimap starts closed
          // (its toggle sits in the footer), the theme follows the props.
          // Anything forced here compounds: forcing the map open made the
          // vendor reserve its 138px column clearance and CLIP the styles
          // panel (Layers/Actions rows) — measured, not guessed. The ONE
          // deliberate default — the pen on a bare stage (the hands-on
          // review's friction find: selection on an EMPTY canvas answers
          // a drag with nothing, which reads as a broken canvas, "I drew
          // nothing") — is freshSceneAppState's, the same rule the
          // note-switch and remote-apply doors below apply.
          appState: freshSceneAppState(
            options.initialScene.appState,
            options.initialScene.elements.length,
          ),
        },
        (instance: ExcalidrawImperativeAPI | null) => {
          api = instance;
          // The library browser's install press rides the live api (the
          // island's own handle would be dead by the time the modal is
          // open). Null on teardown — the vendor nulls this callback on
          // unmount, exactly as the comment below describes.
          void import('./library-browser').then(({ setActiveLibraryApi }) =>
            setActiveLibraryApi(instance),
          );
          if (instance && pendingFiles.length > 0) {
            instance.addFiles(pendingFiles as unknown as BinaryFileData[]);
            pendingFiles = [];
          }
          // THE LIBRARY'S MEMORY (see the onLibraryChange prop): the
          // stored library rides in once the API is ready — before that,
          // the vendor's atom starts empty and the sidebar would show a
          // blank library on every fresh mount (the "doesn't work"
          // report's other half). Writes stay locked until this load
          // settles, so the init write can never race a user edit into
          // wiping the stored items.
          if (instance) {
            void import('./library-browser')
              .then(({ loadStoredLibrary }) => loadStoredLibrary(instance))
              .finally(() => {
                libraryReady = true;
              });
          }
          // No re-render here: every menu child is unconditional — the one
          // api-gated child (the command palette row) is gone, and the
          // re-render existed only for it (the instance changes nothing the
          // React tree can see). The null call is the vendor unmounting
          // (it nulls the callback from componentWillUnmount); the
          // assignment above is all the null call needs.
        },
        (files: BinaryFiles) => {
          latestFiles = files;
        },
        // The library's write path — parked until the stored load
        // settles (libraryReady), then every vendor change persists.
        (items: readonly object[]) => {
          if (!libraryReady) return;
          void import('./library-browser').then(({ saveLibrary }) => saveLibrary(items));
        },
      ),
    );
  };
  render();

  return {
    updateScene(scene: DrawingCanvasScene): void {
      api?.updateScene({
        elements: scene.elements,
        // The note-switch path (drawing→drawing reuse) never re-runs
        // initialData, so a fresh scene (appState {}) would otherwise
        // inherit the previous note's live tool state. A fresh empty
        // scene arms the pen the same way the mount does — the bare
        // stage's one default, honored at every door (fresh-scene.ts).
        appState: freshSceneAppState(scene.appState, scene.elements.length),
      } as unknown as UpdateScenePayload);
      if (scene.elements.length > 0) {
        centerOnContent(scene.elements);
      }
    },
    applyRemoteScene(scene: DrawingCanvasScene): void {
      // The vendor's collab discipline for a remote update: the scene is
      // replaced, flagged so the History store never records it. The undo
      // stack keeps every entry it had; the next LOCAL edit records a delta
      // against the post-update scene, so undoing it leaves the remote
      // change standing — exactly what a user expects from "someone else
      // drew while I was here". No viewport call: a remote stroke must
      // never move the view the user is working in.
      //
      // A scene the apply EMPTIES (the canvas cleared on another device)
      // is a bare stage again: the pen is armed here exactly as at the
      // other two doors — the tool is session-only vocabulary, so the
      // announce guard never sees it.
      api?.updateScene({
        elements: scene.elements,
        appState: freshSceneAppState(scene.appState, scene.elements.length),
        captureUpdate: CaptureUpdateAction.NEVER,
      } as unknown as UpdateScenePayload);
    },
    clearHistory(): void {
      api?.history.clear();
    },
    setViewPrefs(prefs: { zenModeEnabled: boolean; objectsSnapModeEnabled: boolean }): void {
      if (!api) return;
      // appState only, no captureUpdate: a view preference is not an edit —
      // nothing reaches the undo stack, and the whitelist never persists it.
      api.updateScene({ appState: prefs } as unknown as UpdateScenePayload);
    },
    rename(name: string): void {
      props = { ...props, name };
      render();
    },
    scrollToContent(): void {
      centerOnContent(api?.getSceneElements() ?? []);
    },
    setTheme(theme: DrawingCanvasTheme): void {
      if (props.theme === theme) return;
      props = { ...props, theme };
      render();
    },
    getScene(): DrawingCanvasScene {
      const elements = (api?.getSceneElements() ?? options.initialScene.elements) as Record<
        string,
        unknown
      >[];
      const appState = (api?.getAppState() ?? options.initialScene.appState) as Record<
        string,
        unknown
      >;
      return { elements, appState };
    },
    getExportSnapshot() {
      if (!api) return null;
      // The exported state cannot shift under the dialog:
      //  • appState and elements are deep-cloned (cloneJSON) — both are
      //    live structures the editing session keeps mutating.
      //  • files is captured BY REFERENCE, deliberately (slop ledger:
      //    the cloneJSON here deep-copied possibly MBs of base64 on
      //    every export-dialog open). The vendor's own discipline is
      //    replace-never-mutate: addMissingFiles spreads the current
      //    map into a fresh one, mutates only the fresh copy, then
      //    publishes it (App.tsx this.files = nextFiles), and published
      //    BinaryFileData entries are immutable — so the map this
      //    dialog captured is exactly the scene's files as of open,
      //    no matter what the canvas does afterwards. The exportImage
      //    press below already reads latestFiles live, so the two
      //    paths agreeing is not new behavior.
      return {
        appState: cloneJSON(api.getAppState()) as Record<string, unknown>,
        elements: cloneJSON(api.getSceneElements()) as unknown as Record<string, unknown>[],
        files: latestFiles as unknown as Record<string, unknown>,
        clipboardSupported: probablySupportsClipboardBlob || isFirefox,
      };
    },
    resolveExportElements(
      snapshot: { appState: Record<string, unknown>; elements: Record<string, unknown>[] },
      selectionOnly: boolean,
    ) {
      if (!api) return { elements: [], exportingFrame: null };
      // prepareElementsForExport itself — the built-in "only export
      // selected items" semantics (bound texts ride the selection, a lone
      // frame exports its contents, a multi-selection pulls whole frames
      // in). The snapshot's records cross with the one boundary cast.
      const answer = prepareElementsForExport(
        snapshot.elements as never,
        snapshot.appState as never,
        selectionOnly,
      );
      return {
        elements: answer.exportedElements as unknown as Record<string, unknown>[],
        exportingFrame: answer.exportingFrame as unknown,
      };
    },
    setExportPrefs(prefs: {
      background?: boolean;
      embedScene?: boolean;
      scale?: 1 | 2 | 3;
      dark?: boolean;
      name?: string;
    }): void {
      if (!api) return;
      // The native dialog's own switch actions, one updateScene — on
      // the appState keys the export pipeline actually reads (the seam's
      // field names map here: background → exportBackground, dark →
      // exportWithDarkMode (whose session override rides the vendor-side
      // fork edit — the auto-sync otherwise snaps an explicit choice back
      // to the canvas theme), embedScene → exportEmbedScene).
      const appState: Record<string, unknown> = {};
      if (prefs.background !== undefined) appState.exportBackground = prefs.background;
      if (prefs.embedScene !== undefined) appState.exportEmbedScene = prefs.embedScene;
      if (prefs.scale !== undefined) appState.exportScale = prefs.scale;
      if (prefs.dark !== undefined) appState.exportWithDarkMode = prefs.dark;
      if (prefs.name !== undefined) appState.name = prefs.name;
      api.updateScene({
        appState: appState as UpdateScenePayload['appState'],
      } as unknown as UpdateScenePayload);
    },
    async renderExportPreview(request: {
      elements: Record<string, unknown>[];
      appState: Record<string, unknown>;
      files: Record<string, unknown>;
      exportingFrame: unknown;
      background: boolean;
      dark: boolean;
      maxWidthOrHeight: number;
    }): Promise<HTMLCanvasElement> {
      // The native preview's own call, verbatim in shape: exportScene
      // 'canvas' on the SNAPSHOT elements with the live toggle values and
      // a fixed scale of 1 (the preview fits the stage), the vendor's
      // default padding, the stage's own box as maxWidthOrHeight. The
      // canvasToBlob check rides along — CANVAS_POSSIBLY_TOO_BIG answers
      // the same error the native preview shows its ErrorCanvasPreview
      // for, and the caller shows the honest note instead.
      const canvas = await exportScene({
        type: 'canvas',
        data: {
          elements: request.elements as never,
          appState: {
            ...request.appState,
            exportBackground: request.background,
            exportWithDarkMode: request.dark,
            exportScale: 1,
          } as never,
          files: request.files as never,
        },
        config: {
          ...getExportConfigFromAppState({
            ...request.appState,
            exportBackground: request.background,
            exportWithDarkMode: request.dark,
            exportScale: 1,
          } as never),
          padding: DEFAULT_EXPORT_PADDING,
          maxWidthOrHeight: request.maxWidthOrHeight,
          exportingFrame: request.exportingFrame as never,
        },
      } as Parameters<typeof exportScene>[0]);
      // The viability check — the native preview's own: a canvas too big
      // to blob is too big to trust, and the error propagates to the
      // caller's honest-note path.
      await canvasToBlob(canvas as HTMLCanvasElement);
      return canvas as unknown as HTMLCanvasElement;
    },
    async exportImage(
      kind: 'png' | 'svg' | 'clipboard',
      name: string,
      elements: Record<string, unknown>[],
      exportingFrame: unknown,
    ): Promise<void> {
      if (!api) return;
      // App.onExportImage's own body: exportCanvas over the LIVE appState
      // and files (so the option writes above ARE the config) with the
      // dialog's name — the same engine the native presses ride, the
      // same file names (the .excalidraw.png/.excalidraw.svg double
      // extension when the scene is embedded), the same error classes
      // (the empty canvas, the too-big canvas, the clipboard failures —
      // they throw here and the caller's toast explains them).
      await exportCanvas(kind, elements as never, api.getAppState() as never, latestFiles, {
        name,
        exportingFrame: exportingFrame as never,
      });
    },
    async exportSceneJSON(name: string): Promise<void> {
      if (!api) return;
      // The JSON dialog's own save: the LIVE scene — elements including
      // the deleted undo trail (the .excalidraw file restores the
      // history), the live appState, the live files — serialized and
      // saved as .excalidraw through saveAsJSON, exactly as
      // actionSaveFileToDisk does it.
      await saveAsJSON({
        data: {
          elements: api.getSceneElementsIncludingDeleted() as never,
          appState: api.getAppState() as never,
          files: latestFiles,
        },
        filename: name,
        fileHandle: null,
      });
    },
    addFiles(files: CanvasImageFile[]): void {
      if (files.length === 0) return;
      if (api) {
        // The structural mirror crosses into the vendor's type here —
        // the one cast at the vendor boundary (see canvas-images.ts's
        // docstring for why the mirror exists).
        api.addFiles(files as unknown as BinaryFileData[]);
      } else {
        pendingFiles.push(...files);
      }
    },
    getFiles(): BinaryFiles {
      return latestFiles;
    },
    unmount(): void {
      api = null;
      if (root) {
        root.unmount();
        root = null;
      }
    },
  };
}

/**
 * Renders the live scene to an image — the share/snapshot seams'
 * engine (the vendor's own dialogs call the same exporter). PNG answers
 * a Blob; SVG answers the serialized markup. Elements marked deleted
 * (the undo ghost trail) never reach an export. The scene's image bytes
 * ride along (`files`, from the live handle or a store hydration) —
 * without them an image element exports as the vendor's gray
 * placeholder, so the caller always passes what it holds.
 *
 * The native export options map onto the master exporter's own config
 * — the same knobs its dialogs turn: background (canvasBackgroundColor:
 * false = transparent), dark mode (theme), embed scene (the PNG/SVG
 * re-opens as an editable drawing on excalidraw.com), and the export
 * scale (1×/2×/3× — the vendor's EXPORT_SCALES verbatim).
 */
export interface DrawingImageExportOptions {
  /** Paint the scene's canvas background color. Off = transparent
   * backdrop. */
  background?: boolean;
  /** Render the export in the dark palette regardless of the live
   * theme. */
  dark?: boolean;
  /** Embed the scene in the file metadata — excalidraw.com re-opens it
   * as an editable drawing (PNG tEXt chunk / SVG metadata element). */
  embed?: boolean;
  /** The export scale: 1, 2 or 3. */
  scale?: 1 | 2 | 3;
}

/** The config the two export paths share — the same keys the vendor's
 * getExportConfigFromAppState turns from its dialog's switches. */
function exportConfigFrom(
  options?: DrawingImageExportOptions,
): Parameters<typeof exportScene>[0]['config'] {
  return {
    canvasBackgroundColor: options?.background === false ? (false as const) : undefined,
    theme: options?.dark === true ? ('dark' as const) : ('light' as const),
    scale: options?.scale ?? 1,
    embedScene: options?.embed ?? false,
  };
}

export async function renderDrawingImage(
  kind: 'png' | 'svg',
  scene: DrawingCanvasScene,
  files?: BinaryFiles | null,
  options?: DrawingImageExportOptions,
): Promise<Blob | string> {
  const elements = scene.elements.filter((element) => element.isDeleted !== true);
  const payload = {
    data: {
      elements: elements as never,
      appState: scene.appState as never,
      files: files ?? null,
    },
    type: kind,
    config: exportConfigFrom(options),
  };
  const output = await exportScene(payload as Parameters<typeof exportScene>[0]);
  if (kind === 'svg') {
    return new XMLSerializer().serializeToString(output as unknown as SVGSVGElement);
  }
  return output as unknown as Blob;
}
