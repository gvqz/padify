import { $ } from './lib/q';
import { selector } from './selector';
import { calculateNoteStatistics } from './lib/text-stats';
import { debounce } from './lib/debounce';
import { copyNotesToClipboard } from './note-actions';
import { pulseWordCountPill, updateWordCountPill } from './word-count-pill';
import { initUnicodePicker } from './unicode/picker';
import { TabManager, setTabManager, getEditorText, sanitizeNoteHtml } from './tabs';
import { setEditorPort, getEditorPort } from './editor/port';
import { initTypingSubstitutions, setSubstitutionEnabled } from './editor/typing-substitutions';
import { initAppShortcuts } from './app-shortcuts';
import { initDownloadMenu } from './download-menu';
import { initUnifiedSearch } from './search';
import { initFindBar } from './find/find-bar';
import { openTasksRailSearch } from './features/tasks/hub/rail';
import { initLibraryBrowser } from './editor/drawing/library-browser';
import { ModelPort } from './editor/model-port';
import {
  hasPendingNoteWrites,
  onKvDrained,
  onNotesDrained,
  registerPreFlushHook,
  storageReady,
} from './storage';
import { initCloudSync } from './cloud/sync';
import { bindCloudSettings, initCloudUI } from './cloud/ui';
import { bindStorageSettings, initStorageCard } from './cloud/usage';
import { initCloudShare } from './cloud/share';
import { bindShareSettings, initShareUI } from './cloud/share-ui';
import { initConflictReview } from './conflicts';
import { initUnseenChange } from './unseen';
import { initVoiceTyping, handleTabSwitchedWhileListening } from './voice';
import { handleTabSwitchedWhileVoiceActiveGate } from './editor/voice-notes-gate';
import { initVoiceTranscription } from './editor/voice-transcribe';
import { initTypingEffects } from './typing-effects';
import { bindTypingEffectPreferences } from './typing-effects';
import { initPipWindow } from './pip-window';
import { openModal } from './ui/behavior/modal';
import { setModalMountedHook } from './ui/modals';
import { initSettingsNav } from './ui/settings-nav';
import { initTranscribePreferences } from './ui/transcribe-prefs';
import { initLocalUsageCard, registerLocalUsageSource } from './ui/local-usage';
import { formatBytes } from './lib/bytes';
import { registerQuotaRelief } from './storage/persistence';
import { clearEngineModelCache } from './editor/transcribe-model-cache';
import { initSaveIndicator } from './save-indicator';
import { initOfflineIndicator } from './offline-indicator';
import { initUploadChip } from './upload-chip';
import { initTrashFlash } from './trash-flash';
import { initTabRailDrawer } from './tab-rail-drawer';
import { initRichToolbar } from './editor/rich-toolbar';
import { initMarkdownToolbar } from './editor/markdown/toolbar';
// The Markdown surface registers itself for the 'text' content kind at
// import time (editor/markdown/surface.ts) — one import, and every
// NoteSurface consumer (tabs, snapshots, share) can open markdown notes.
import './editor/markdown/surface';
// The tasks surface does the same for 'json'
// (features/tasks/note/surface.ts): task list notes restore at boot, so
// the surface must be registered before the first note paints.
import './features/tasks/note/surface';
// The drawing surface claims its TYPE (editor/drawing/surface.ts) —
// 'drawing' shares the 'json' kind with 'tasks', so it registers through
// the type-keyed layer. The canvas phase: display() mounts the
// Excalidraw island behind a lazy chunk (editor/drawing/canvas.ts); the
// image-export seam lives with the download menu now (download-menu.ts).
import { warmCanvasIsland } from './editor/drawing/surface';
import { warmMathRenderer } from './editor/math';
import { warmMarkdownRenderer } from './editor/markdown/render-lazy';
import { isHtmlContent, isRichNote } from './editor/note-types';
// The tasks feature composes statically now (rail + hub + sweep are
// small; the heavy markdown engine stays lazy but tasks pages ride the
// note surface, which is core). Imported by the composition root only —
// the architecture test's feature allowlist.
import { initTasks } from './features/tasks';
import { initThemeColors } from './editor/theme-colors';
import { initRichShortcuts } from './editor/rich-shortcuts';
import { initNoteTypeMenu } from './ui/note-type-menu';
import { initNoteContextMenu } from './ui/note-context-menu';
import { initThemeController } from './theme-controller';
import { initEditorPreferences } from './editor-preferences';
import { bindThemePreferences } from './theme-controller';
import { setBreakRemindersEnabled, trackWritingActivity } from './break-reminder';
import { registerServiceWorker, initInstallPrompt } from './install-pwa';
import { requestPersistentStorage, checkQuotaOnce } from './storage/persistence';
import { showToast } from './ui/toast';
import { getSetting, onChangeSetting, removeSetting } from './state/settings';

// The editor is a contenteditable <div id="note"> — see tabs.ts for the tab
// model and the storage format. Text readers go through getEditorText().
//
// app.ts is the boot orchestrator: it wires the shell (tabs, cloud, voice,
// music) and keeps the toolbar + keyboard shortcuts. Focused behaviour
// lives in its own modules — typing-effects, break-reminder, pip-window,
// save-indicator, tab-rail-drawer, theme-controller, editor-preferences
// and install-pwa.

/**
 * Boots the app shell. Called by boot.ts (the composition root) once the
 * DOM is ready — this used to be a $(document).ready callback before the
 * boot sequence became explicit.
 */
export async function initApp(): Promise<void> {
  // Storage hydrates from IndexedDB before any state is read (hydration is
  // kicked at module evaluation in main.ts — this await is usually instant).
  await storageReady();

  const darkMetaColor = '#0a0a0a';
  const lightMetaColor = '#ffffff';
  const metaThemeColor = document.querySelector('meta[name=theme-color]') as HTMLElement | null;
  const { notepad, setState } = selector();
  let editorPreferences: ReturnType<typeof initEditorPreferences> | null = null;

  const editorConfig = selector().defaultConfig;

  const themeConfig = {
    lightMetaColor,
    darkMetaColor,
    metaThemeColor,
  };

  // Theme (light / dark / follow device) — see theme-controller.ts.
  // Applied BEFORE the first note render: the html surface's ink transform
  // reads the body class, and notes used to render under the pre-paint
  // guess before the controller had its say — a device-theme user on a
  // dark OS got light ink, and any edit persisted it that way.
  const themeController = initThemeController(themeConfig);

  const unicodePicker = initUnicodePicker(notepad);

  // Note tabs — multiple notes inside the one editor, shown as a rail
  // on the left of the page (see tabs.ts).
  const tabManager = new TabManager(notepad.note);
  setTabManager(tabManager);
  // Register persist/drain observables BEFORE tabManager.init() and
  // initTasks() so boot-time note minting and legacy task migration are
  // tracked alongside interactive edits.
  let notesPersistGen = 0;
  tabManager.addPersistListener(() => {
    document.body.dataset.lastSavedAt = String(Date.now());
    notesPersistGen += 1;
    document.body.dataset.notesPending = String(notesPersistGen);
    if (!hasPendingNoteWrites()) {
      document.body.dataset.notesSettled = String(notesPersistGen);
    }
  });
  onNotesDrained(() => {
    document.body.dataset.notesSettled = String(notesPersistGen);
  });
  // The version-review sheet wires onto the manager's badge hook (the
  // strip's delegated conflict-badge click opens it).
  initConflictReview();
  // The "changed while you were away" peek wires onto its own hook (a
  // note whose words arrived while it sat unopened shows the delta on
  // its next open).
  initUnseenChange();

  // The editor seam — every reader/writer of the note surface goes through
  // this port (see editor/port.ts). The document-model engine is installed
  // here: typing flows natively through the contenteditable surface, every
  // structured change flows through the canonical model (see
  // editor/model-port.ts and editor/model/).
  const noteElement = document.getElementById('note');
  if (noteElement) {
    setEditorPort(
      new ModelPort(noteElement, {
        sanitize: sanitizeNoteHtml,
        onDocumentReplaced: () => tabManager.syncAfterExternalEdit(),
      }),
    );
  }

  // The html engine parks while ANOTHER surface owns the host: a Markdown
  // note mounts its own editor inside #note, and the port's listeners must
  // never see that editor's events (editor/model-port.ts setInert). The
  // host comes home through renderHtml/setHtml, which stay live.
  const syncPortInert = (): void => {
    getEditorPort()?.setInert(!isHtmlContent(tabManager.getActive()?.noteType));
  };
  tabManager.addActiveListener(syncPortInert);

  tabManager.onActiveChanged = () => {
    updateWordCountPill(tabManager.getActiveText());
    handleTabSwitchedWhileListening();
    handleTabSwitchedWhileVoiceActiveGate();
  };
  await tabManager.init();

  // Share links stay fresh through the persist hook (no-op without a
  // configured cloud project).
  initCloudShare(tabManager);

  // Voice typing (Web Speech API) — hides its own UI when unsupported.
  initVoiceTyping();

  // Voice recording (the rich note's mic) + the transcription card UI:
  // the whole engine (~2.6k lines) rides its lazy chunk now (see
  // editor/voice-notes-gate.ts) — the record-bar wiring and the phase
  // ticker run from the load itself, and a session can never be open
  // before the engine exists, so the gate's tab-switch no-op is the
  // truth. The transcription ENGINE (the Whisper worker) stays dormant
  // until the first Transcribe click.
  initVoiceTranscription();

  // Music + ambience — the app's heaviest subsystem (~5k lines) loads on
  // demand now. The modal markup is in the DOM from boot (features/
  // music-player/markup.ts); the engines arrive on the first attempt to
  // open the player — see initMusicSubsystem below.
  initMusicSubsystem();

  // Reminders: task lists are notes now. initTasks migrates the modal-era
  // data, wires the rail + hub + sweep, and the topbar button opens
  // Today. Everything rides the notes layer — sync, snapshots, share
  // come along for free.
  initTasks();

  // Cloud sync boots only when a sync project is configured; the UI
  // (navbar icon, modal, settings section) stays hidden otherwise.
  // The catch is the degrade contract, not decoration (C3): an init
  // failure that surfaced as an unhandled rejection left the cloud UI
  // unwired with nothing in the log — the operator saw a silent missing
  // feature and post-mortems had nothing to read.
  void initCloudSync(tabManager)
    .then(() => {
      initCloudUI();
      initShareUI();
      initStorageCard();
    })
    .catch((err) => {
      console.warn(
        '[padify] cloud sync failed to initialize — sync stays offline this session:',
        err,
      );
    });
  // Typing explosion effects (see typing-effects.ts).
  const typingEffects = initTypingEffects(notepad, editorConfig);

  // Handle editor auto-scroll for long notes
  let pendingAutoScrollRaf: number | null = null;

  notepad.note.on('input', () => {
    if (pendingAutoScrollRaf) return;

    pendingAutoScrollRaf = requestAnimationFrame(() => {
      pendingAutoScrollRaf = null;

      const editor = notepad.note.get(0) as HTMLElement | undefined;
      if (!editor) return;

      // Only follow the caret when it sits at the very end
      // of the note (same rule the textarea used). While the
      // note floats in a Picture-in-Picture window, read the
      // selection from the document that owns the editor.
      const selection = editor.ownerDocument.getSelection();
      if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return;

      const range = selection.getRangeAt(0);
      if (!editor.contains(range.startContainer)) return;

      const tail = editor.ownerDocument.createRange();
      tail.selectNodeContents(editor);
      tail.setStart(range.endContainer, range.endOffset);

      if (tail.toString().length === 0) {
        editor.scrollTop = editor.scrollHeight;
      }
    });
  });

  notepad.note.on('input', () => {
    trackWritingActivity();
  });

  // The live typing-speed segment rides the same input stream — one
  // pulse per event, rendered straight into the pill (no debounce: a
  // speed read that lags half a second reads as broken).
  notepad.note.on('input', () => {
    pulseWordCountPill();
  });

  // Boot the pill from the restored note — the structured renderer fills
  // the two segments, the empty state and the aria-label in one pass.
  updateWordCountPill(tabManager.getActiveText());

  // Paste keeps the note's own formatting subset: a styled clipboard
  // (text/html — copied from this note, another note, or any web page)
  // goes in through the port's sanitize-then-insert path, so bold/italic/
  // lists survive and external fonts, colors and scripts never do. Clips
  // with no usable html flavor land as plain text — the honest reading of
  // what was copied. (Markdown notes own their paste path via
  // ProseMirror; the html-engine handling below must not steal it.)
  notepad.note.on('paste', (e) => {
    if (!isHtmlContent(tabManager.getActive()?.noteType)) {
      return;
    }
    const event = e.originalEvent as ClipboardEvent | undefined;
    const text = event?.clipboardData?.getData('text/plain');
    if (text === null || text === undefined) {
      return; // no plain text available — let the browser decide
    }

    e.preventDefault();
    if (text.length === 0) {
      return;
    }

    const port = getEditorPort();
    // Styled clip first: sanitize-then-insert keeps the subset's markup.
    const html = event?.clipboardData?.getData('text/html');
    if (port && html && html.trim() !== '' && port.insertHtml(html)) {
      notepad.note.trigger('input');
      return;
    }
    if (!(port ? port.insertText(text) : document.execCommand('insertText', false, text))) {
      // Fallback: splice a text node into the current range.
      const selection = window.getSelection();
      if (selection && selection.rangeCount > 0) {
        const range = selection.getRangeAt(0);
        range.deleteContents();
        range.insertNode(document.createTextNode(text));
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
        notepad.note.trigger('input');
      }
    }
  });

  // File-drop guard: nothing in the app accepts files, but the browser's
  // default for a file dropped on the page is to NAVIGATE to it — killing
  // the app (and the in-flight autosave window) mid-gesture. A file
  // dropped onto the editor itself inserts a blob-URL <img> the sanitizer
  // strips at the next save (a silent vanish). Swallow both: the drag is
  // cancelled, and a toast says why, so neither feels like a glitch.
  window.addEventListener('dragover', (event) => {
    event.preventDefault();
  });
  window.addEventListener('drop', (event) => {
    if (event.dataTransfer?.types.includes('Files')) {
      event.preventDefault();
      showToast('Files cannot be dropped here — text only.');
    }
  });

  // Editor appearance preferences (font, texture, pill, …).
  // Apply the stored appearance to the editor at boot. The dialog itself is
  // lazy, so the control writes are no-ops until initPreferencesSurface runs
  // after the mount; the editor writes (font, texture, pill, spell-check)
  // are the point here and must not wait for Settings to be opened.
  editorPreferences = initEditorPreferences({
    notepad,
    setState,
    editorConfig,
  });

  // Break reminders react to the setting itself, not to whoever wrote it:
  // the checkbox, the boot restore and "Reset to defaults" all flow through
  // one subscription instead of three copies of the same apply logic.
  const applyBreakReminders = (value: string | null): void => {
    const isEnabled = value === null ? editorConfig.defaultBreakReminders : value === 'Yes';
    const checkbox = document.getElementById('breakReminders') as HTMLInputElement | null;
    if (checkbox) checkbox.checked = isEnabled;
    setBreakRemindersEnabled(isEnabled);
  };
  applyBreakReminders(getSetting('userChosenBreakReminders'));
  onChangeSetting('userChosenBreakReminders', ({ value }) => {
    applyBreakReminders(value);
  });

  // Typing substitutions (see typing-substitutions.ts) listen on the
  // editor host and react to their settings the way the break reminders
  // do: each checkbox, the boot restore and "Reset to defaults" all flow
  // through one subscription per family instead of copies of the same
  // apply logic. The ids are the catalog's own (one per settings row —
  // the arrows row arms all three arrow pairs at once).
  const SUBSTITUTION_SETTINGS = [
    {
      id: 'em-dash',
      key: 'userChosenEmDashSubstitution',
      fallback: editorConfig.defaultEmDashSubstitution,
    },
    {
      id: 'ellipsis',
      key: 'userChosenEllipsisSubstitution',
      fallback: editorConfig.defaultEllipsisSubstitution,
    },
    {
      id: 'arrow',
      key: 'userChosenArrowSubstitution',
      fallback: editorConfig.defaultArrowSubstitution,
    },
    {
      id: 'symbol',
      key: 'userChosenSymbolSubstitution',
      fallback: editorConfig.defaultSymbolSubstitution,
    },
  ] as const;
  if (noteElement) {
    initTypingSubstitutions({ host: noteElement });
  }
  for (const substitution of SUBSTITUTION_SETTINGS) {
    const applySubstitution = (value: string | null): void => {
      setSubstitutionEnabled(
        substitution.id,
        value === null ? substitution.fallback : value === 'Yes',
      );
    };
    applySubstitution(getSetting(substitution.key));
    onChangeSetting(substitution.key, ({ value }) => {
      applySubstitution(value);
    });
  }

  notepad.note.on(
    'input',
    debounce(function () {
      tabManager.saveActiveFromEditor();
      updateWordCountPill(tabManager.getActiveText());
    }, 500),
  );

  // Unload capture: the debounce above means up to ~900ms of typing can sit
  // in the DOM (500ms input debounce + 400ms persist debounce) when the page
  // dies. The storage layer drains its queues on pagehide/hidden — this
  // pre-flush hook captures the live editor into the model FIRST, so the
  // kv write and the synchronous localStorage mirror that follow carry the
  // user's last words instead of a stale model. flushPendingPersist then
  // runs the debounced saveNotes immediately — without it, the capture
  // lands in the model but its IDB write dies in the dead timer.
  registerPreFlushHook(() => {
    tabManager.saveActiveFromEditor();
    tabManager.flushPendingPersist();
  });

  // ---- save-state indicator (see save-indicator.ts) -----------------
  initSaveIndicator(notepad, tabManager);

  // ---- the offline chip (see offline-indicator.ts) ------------------
  initOfflineIndicator();

  // ---- the upload-pending chip (see upload-chip.ts) -----------------
  initUploadChip();

  // ---- the drawing island warms while the app idles (see
  // editor/drawing/surface.ts) — the first canvas open stops paying the
  // chunk download on the spot.
  // Only warm the vendor island when this device actually has a drawing —
  // otherwise every visitor downloads the Excalidraw chunk on idle for a
  // feature they may never open. The first drawing still gets the loading
  // card; that cost belongs to the drawing user, not the notepad.
  warmCanvasIsland(() => tabManager.allTabs.some((tab) => tab.noteType === 'drawing'));

  // ---- KaTeX warms the same way (see editor/math.ts) — only when this
  // device actually holds math: a shell in any open note's stored HTML
  // means the surface will want the renderer the moment the note shows.
  // Notes without math never download KaTeX at all; the first math
  // popover opens load it on the spot instead.
  warmMathRenderer(() => tabManager.allTabs.some((tab) => tab.content.includes('padify-math')));

  // ---- The markdown renderer warms the same way (see
  // editor/markdown/render-lazy.ts) — a device holding markdown notes
  // will want the engine for the next preview, pill count or export;
  // devices without any text note never download it.
  warmMarkdownRenderer(() => tabManager.allTabs.some((tab) => tab.noteType === 'markdown'));

  // ---- the delete receipt on the History button (see trash-flash.ts) ----
  initTrashFlash(tabManager);
  // The flash's second half: a delete also promises the NEXT History
  // open lands on the trash (snapshots.ts owns the window and the
  // one-shot). Wired here because the snapshots manager constructs
  // before the tab model exists.
  tabManager.addTrashListener(() => window.snapshotsManager?.noteTrashed());

  // ---- left note rail (mobile drawer) — see tab-rail-drawer.ts ------
  initTabRailDrawer(tabManager);

  // ---- rich text toolbar — visible only for rich notes, see
  // editor/rich-toolbar.ts ----
  // captureTransformedInk: a theme flip re-inks the editor's DOM and
  // stamps the tab — the tab's stored bytes must be re-captured in the
  // same breath, or a pre-flip capture still in the debounce pipeline
  // persists the OLD colors under the NEW stamp (the WebKit theme-ink
  // failure: light ink shown on the dark surface after reload).
  // The save becomes OBSERVABLE (the determinism-debt item): the last
  // persist's commit time rides the body's dataset, so a test polls "did
  // MY edit land" instead of sleeping past the debounces — the save-
  // indicator consumer this listener slot's contract names.
  // The kv coalescer's drain rides the body (the settle signal the e2e
  // seed helper polls instead of its retired 700ms guess): the boot's
  // write burst lands through this flush, and the stamp names the moment
  // it committed. Storage stays DOM-free — the wiring is the shell's.
  onKvDrained(() => {
    document.body.dataset.kvSettledAt = String(Date.now());
  });
  initThemeColors(tabManager, {
    captureTransformedInk: () => tabManager.saveActiveFromEditor(),
  });
  initRichToolbar(tabManager);

  // ---- markdown toolbar — visible only for Markdown notes, see
  // editor/markdown/toolbar.ts ----
  initMarkdownToolbar(tabManager);

  // Docs-style shortcuts for rich notes — registered BEFORE the legacy Tab
  // handler below so lists can claim Tab/Shift+Tab first.
  initRichShortcuts(tabManager);

  // ---- note-type menu — the chevron beside "New note", see
  // ui/note-type-menu.ts ----
  initNoteTypeMenu((type) => tabManager.addTab(true, type));

  // ---- the note rail's right-click menu, see ui/note-context-menu.ts
  // ----
  initNoteContextMenu();

  notepad.note.keydown(function (e) {
    // Docs parity for the Backspace gesture: at the start of a
    // margin-indented block the first press unwinds the indent and the
    // merge waits for the next one. The native delete did both at once —
    // and its absorb pass littered the merged line with span wrappers.
    if (e.key === 'Backspace' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Markdown notes own their Backspace (the surface's keymap).
      if (!isHtmlContent(tabManager.getActive()?.noteType)) {
        return;
      }
      // Plain notes carry the indent as text: a leading tab unwinds
      // first (Docs/VS Code parity), the merge waits for the next press.
      if (!isRichNote(tabManager.getActive()) && getEditorPort()?.unindentTabAtBlockStart?.()) {
        e.preventDefault();
        return;
      }
      if (getEditorPort()?.unindentAtBlockStart?.()) {
        e.preventDefault();
      }
      return;
    }

    if (e.key === 'Tab') {
      // Markdown notes own their Tab handling (the surface's indent
      // keymap: lists sink/lift, code blocks take two spaces, tables
      // walk cells); the html-engine indent below must not claim the
      // key from them.
      if (!isHtmlContent(tabManager.getActive()?.noteType)) {
        return;
      }
      e.preventDefault();

      const port = getEditorPort();
      if (!port) {
        return;
      }

      // Code blocks keep literal tabs — their whitespace is content, and
      // a pre block is a single text run, so the \n-splice over a code
      // selection is correct there (and stays repeatable to boot).
      if (port.queryBlockFormat() === 'pre') {
        const selection = window.getSelection();
        const selectedText = selection && selection.rangeCount > 0 ? selection.toString() : '';
        if (selectedText.indexOf('\n') !== -1) {
          const lines = selectedText.split('\n');
          const replacement = (
            e.shiftKey
              ? lines.map((line) => (line.startsWith('\t') ? line.substring(1) : line))
              : lines.map((line) => '\t' + line)
          ).join('\n');
          port.insertText(replacement, { selectInserted: true });
          return;
        }
        if (!e.shiftKey) {
          port.insertText('\t');
        }
        return;
      }

      // Everywhere else the port decides, by what the caret sits in:
      // an element block steps its margin (Docs parity), a list nests,
      // and a bare text stream — a note that never grew element blocks,
      // where "the block" is the whole document — takes the line-oriented
      // literal tab, Shift+Tab reversing. The old handler spliced a
      // \n-joined tab-prefixed string over every selection instead —
      // which through the model pipeline merged selected paragraphs into
      // one <p> littered with tab characters and soft breaks (the worst
      // of the tab bugs), and undo could not bring the structure back.
      //
      // PLAIN notes take the text gesture at every level (tabPlainText):
      // the indent is a literal tab character, one per covered line —
      // because the selection highlight paints text runs only, a margin
      // indent never lights up and a selected range read as "not all
      // tabs are selected". A tab character selects, copies and pastes
      // as the text it is. Rich notes keep the Docs-style margin step:
      // their toolbar indent/outdent buttons format blocks, and the two
      // gestures must not disagree.
      if (!isRichNote(tabManager.getActive())) {
        const plainTab = port.tabPlainText?.(e.shiftKey);
        if (plainTab !== null && plainTab !== undefined) {
          return;
        }
        // null — lists and cells own the key, or there was nothing to
        // strip: the margin fallback below keeps those paths alive.
      } else {
        const streamTab = port.tabStream?.(e.shiftKey);
        if (streamTab !== null && streamTab !== undefined) {
          return;
        }
      }
      if (e.shiftKey) {
        port.outdent();
      } else {
        port.indent();
      }
    }
  });

  notepad.copyToClipboard.click(function () {
    copyNotesToClipboard(getEditorText());
  });

  // The download menu — every save-as row, the drawing/markdown row
  // visibility and the .padify/.excalidraw doors. See download-menu.ts.
  initDownloadMenu(notepad, tabManager);

  // ---- the topbar preview eye is retired ----
  // Markdown view switching lives solely in #markdownToolbar's segmented
  // Source / Split / Preview control (the owner called the duplicate
  // eye stupid; the 2026-12-19 turn hid it, this turn removed it). The
  // eye's "return to the last working mode" behavior survives in the
  // segmented control's own logic — see editor/markdown/surface.ts.

  // Dropdown dismissal (outside clicks, other menus, Escape) is the
  // dismissable-layer registry's job — see ui/behavior/layers.ts. The old
  // document-level click closer here was defeated by every opener's
  // stopPropagation, which is how two menus ended up open at once.

  // Fullscreen is shell chrome with one behavior and two doors (the
  // topbar chip and the brand menu's mobile row). The arrows are the
  // fullscreen toggle icon in the topbar.
  function toggleFullScreen(): void {
    if (!document.fullscreenElement) {
      // The request rejects when the gesture is stale or the document
      // forbids it (C3) — an ignored rejection is a console storm on
      // every failed toggle; the arrows below still flip, and the next
      // press retries.
      document.documentElement.requestFullscreen().catch(() => {});
      $('#arrowPointsOut').hide();
      $('#arrowPointsIn').show();
    } else {
      if (document.exitFullscreen) {
        document.exitFullscreen();
        $('#arrowPointsIn').hide();
        $('#arrowPointsOut').show();
      }
    }
  }

  notepad.fullScreenButton.click(function () {
    toggleFullScreen();
  });

  // The brand menu's mobile-only Full screen row — the chip stands down
  // on phones, so the menu row carries the same toggle (one behavior,
  // two doors). See topbar.html for why the hamburger went away.
  $('#brandMenuFullScreen').on('click', function (event) {
    event.preventDefault();
    toggleFullScreen();
  });

  // The brand menu's mobile-only Insert symbol row — same story: the
  // unicode chip yields its phone-width slot to the brand menu.
  $('#brandMenuUnicode').on('click', function (event) {
    event.preventDefault();
    unicodePicker.open();
  });

  // The unified search — ONE palette over every note's words (the rail
  // filter answers "which note is called this"; this answers "which note
  // SAYS this"). Wired before the chord dispatcher so the Ctrl+Shift+F
  // handle exists the moment chords can fire. See search.ts.
  initUnifiedSearch({ tabManager });

  // The in-note find bar — Ctrl/Cmd+F's answer for every kind whose
  // surface does not own a search seam already (the drawing's vendor
  // Find and the task list's reminders rail filter keep theirs). Wired
  // before the chord dispatcher, same as the palette. See find/find-bar.ts.
  initFindBar({ tabManager });

  // The native libraries browser — libraries.excalidraw.com's catalog as
  // Padify UI, opened from the drawing's library sidebar (the vendor's
  // browse button dispatches padify:open-library-browser on the
  // document). The bus binds once here; the modal itself mounts lazily
  // on first open and rides the drawing island's api. See
  // editor/drawing/library-browser.ts.
  initLibraryBrowser();

  // The app's global keyboard surface — the shortcuts sheet's search and
  // the document-level chord dispatcher (see app-shortcuts.ts). The task
  // list's Ctrl+F door rides the deps: features are wired by composition
  // roots, never imported from the chord layer.
  initAppShortcuts({ notepad, tabManager, unicodePicker, openTasksSearch: openTasksRailSearch });

  // ---- statistics modal — the note report ----------------------------------
  // The board is static structure with data-stat keys on every value slot;
  // each show recomputes the numbers and fills the slots in one pass. The
  // old click-to-cycle card shuffle hid sixteen of seventeen stats behind
  // an undiscoverable rotation — everything is on the board now.
  // The dialog's markup arrives on first open (a lazy partial), so the
  // show wiring runs through its mounted hook — never at boot.
  setModalMountedHook('statisticsModal', () => {
    $('#statisticsModal').on('show.bs.modal', function () {
      const stats = calculateNoteStatistics(getEditorText());
      const statHint = document.querySelector<HTMLElement>('[data-stat-hint]');
      const statBoard = document.getElementById('statisticsBoard');
      // An empty note gets an honest empty state instead of a board of
      // zeros and N/A rows.
      const empty = stats.words === 0 && stats.characters === 0;
      if (statHint) {
        statHint.hidden = !empty;
      }
      if (statBoard) {
        statBoard.hidden = empty;
      }

      // Grouped digits ("2,055") match the pill; every other value arrives
      // pre-formatted from text-stats ("2 mins", "80.5", "3.9 pages").
      const grouped = new Intl.NumberFormat('en-US');
      const values: Record<string, string> = {
        words: grouped.format(stats.words),
        characters: grouped.format(stats.characters),
        charactersNoSpaces: `${grouped.format(stats.charactersNoSpaces)} without spaces`,
        sentences: grouped.format(stats.sentences),
        paragraphs: grouped.format(stats.paragraphs),
        uniqueWords: grouped.format(stats.uniqueWords),
        mostCommonWord: stats.mostCommonWord,
        averageWordLength: String(stats.averageWordLength),
        wordsPerSentence: String(stats.wordsPerSentence),
        readingTime: stats.readingTime,
        estimatedSpeakingTime: stats.estimatedSpeakingTime,
        writingTime: stats.writingTime,
        longestWord: stats.longestWord,
        longestSentence: stats.longestSentence,
        readabilityScore: String(stats.readabilityScore),
        lexicalDensity: stats.lexicalDensity,
        estimatedPages: stats.estimatedPages,
      };

      document.querySelectorAll<HTMLElement>('#statisticsBoard [data-stat]').forEach((el) => {
        const key = el.dataset.stat ?? '';
        if (key in values) {
          el.textContent = values[key];
        }
      });
    });
  });

  // The Preferences controls are wired in initPreferencesSurface, once the
  // lazy dialog has actually been mounted.

  // Floating window — see pip-window.ts. Standard notes only.
  initPipWindow(tabManager);

  // The shortcut dispatcher itself lives in app-shortcuts.ts (wired
  // above with the shortcuts sheet).

  document.addEventListener('fullscreenchange', function () {
    if (!document.fullscreenElement) {
      $('#arrowPointsIn').hide();
      $('#arrowPointsOut').show();
    }
  });

  // ---- the lazy Preferences surface ----------------------------------------
  // The dialog's 43 KB of controls are not in the boot DOM or the main chunk.
  // The first open (or an idle warm, so the first open is instant) awaits the
  // markup, then runs every preference wiring module exactly once. Keeping
  // this as one hook is why the boot path no longer binds controls that do
  // not exist yet.
  let preferencesInitialized = false;
  const initPreferencesSurface = async (): Promise<void> => {
    if (preferencesInitialized) return;
    preferencesInitialized = true;
    const prefNotepad = selector().notepad;
    editorPreferences = initEditorPreferences({
      notepad: prefNotepad,
      setState,
      editorConfig,
    });

    prefNotepad.breakReminders.on('change', function () {
      const isEnabled = $(this).is(':checked');
      setState('userChosenBreakReminders', isEnabled ? 'Yes' : 'No');
    });

    prefNotepad.markdownSyncScroll.on('change', function () {
      const isEnabled = $(this).is(':checked');
      setState('userChosenMarkdownSyncScroll', isEnabled ? 'Yes' : 'No');
    });

    prefNotepad.resetPreferences.click(function () {
      editorPreferences?.resetToDefaults();
      typingEffects.reset(editorConfig);
      removeSetting('userChosenBreakReminders');
      for (const substitution of SUBSTITUTION_SETTINGS) {
        removeSetting(substitution.key);
      }
      removeSetting('userChosenTranscribeModel');
      themeController.resetToDevice();
    });

    initSettingsNav();
    initTranscribePreferences();
    initLocalUsageCard();
    bindThemePreferences(themeConfig);
    bindTypingEffectPreferences();
    bindCloudSettings();
    bindShareSettings();
    bindStorageSettings();
  };
  setModalMountedHook('preferencesModal', initPreferencesSurface);

  registerServiceWorker();
  initInstallPrompt();
  initDurableStorage();

  if (!hasPendingNoteWrites()) {
    document.body.dataset.notesSettled = String(notesPersistGen);
  }
  document.body.dataset.padifyReady = '1';
}

/**
 * Music lazy seam.
 *
 * The player engine (features/music-player — player, queue, the free-song
 * resolver and the ambience tracks) used to ride the main bundle so every
 * visitor downloaded ~5k lines most never play. It now lives in a lazy
 * chunk: the modal markup mounts at boot (markup.ts is pure markup), and
 * the engine loads on the first attempt to open the player.
 *
 * The navbar click is intercepted in the CAPTURE phase — ahead of the
 * delegated modal opener in ui/behavior/modal.ts — so the modal opens
 * only after the engine wired its handlers. Opening it first would drop
 * any click that lands during the load window (nav, play, search: all
 * bound by the engine's init). After the engine is in, the interception
 * stands down and the normal delegated open flow takes over.
 */
function initMusicSubsystem(): void {
  const modal = document.getElementById('musicPlayerModal');
  if (!modal) return;

  let engines: Promise<void> | null = null;
  let engineReady = false;

  const loadEngines = (): Promise<void> => {
    engines ??= (async () => {
      const { initMusicPlayer } = await import('./features/music-player');
      initMusicPlayer();
    })();
    return engines;
  };

  document.addEventListener(
    'click',
    (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const trigger = target.closest<HTMLElement>('a[data-target="#musicPlayerModal"]');
      // Stand down once the engines are wired — the delegated opener in
      // ui/behavior/modal.ts owns every open from here on.
      if (!trigger || engineReady) return;

      event.preventDefault();
      event.stopPropagation();
      void loadEngines().then(() => {
        engineReady = true;
        openModal(modal, trigger);
      });
    },
    true,
  );

  // Belt and braces for opens that bypass the navbar trigger (programmatic
  // opens, tests): the modal's own show event loads the engines too, so a
  // visible-but-unwired player still finishes wiring itself.
  modal.addEventListener('show.bs.modal', () => {
    void loadEngines().then(() => {
      engineReady = true;
    });
  });
}

/**
 * Durable storage: ask for navigator.storage.persist() at boot and once
 * more after the first real interaction (the grant heuristics favour
 * engaged installs), and warn once when the quota estimate says the app
 * is nearly out of room. Silent when the browser cannot answer — the
 * fallback backend changes nothing about this wiring.
 */
function initDurableStorage(): void {
  wireLocalStorageSources();

  void requestPersistentStorage()
    .then(async () => {
      const message = await checkQuotaOnce();
      if (message) {
        showToast(message);
      }
    })
    .catch(() => {
      // "Silent when the browser cannot answer" — this function's own
      // contract; the rejection is the browser answering no (C3).
    });

  const reask = (): void => {
    // BOTH listeners must go, not just the pointer one: with only the
    // pointerdown removed, a click followed by any keypress fired the
    // armed-once keydown handler too and persistence was asked for a
    // THIRD time (the "once more" the comment promises became twice).
    window.removeEventListener('keydown', reask);
    window.removeEventListener('pointerdown', reask);
    void requestPersistentStorage();
  };
  window.addEventListener('keydown', reask, { once: true });
  window.addEventListener('pointerdown', reask, { once: true });
}

/**
 * The device's optional downloads, registered for the Settings card and
 * the quota-relief valve. The music bytes live inside the music feature,
 * so both the card's source and the relief action reach them through a
 * dynamic import — the same lazy seam initMusicSubsystem uses, keeping
 * the player's code off the boot path. The engine files are core
 * (src/editor/transcribe-model-cache.ts) and register themselves.
 *
 * The relief order is deliberate: music bytes yield first (a cleared
 * song streams again on the next play), the engine models last (they
 * are the expensive re-download, 42 MB–1.6 GB, and only exist because
 * the user picked a transcription engine).
 */
function wireLocalStorageSources(): void {
  registerLocalUsageSource({
    id: 'music-cache',
    label: 'Offline music',
    describe: async () => {
      const { audioCacheDiskFacts } = await import('./features/music-player/music/audio-cache');
      const facts = await audioCacheDiskFacts();
      if (!facts || facts.tracks === 0) return null;
      const unit = facts.tracks === 1 ? 'song' : 'songs';
      return `${formatBytes(facts.bytes)} · ${facts.tracks} ${unit}`;
    },
    clear: async () => {
      const { clearAudioCacheDiskTier } = await import('./features/music-player/music/audio-cache');
      await clearAudioCacheDiskTier();
    },
  });

  registerQuotaRelief(async () => {
    const { clearAudioCacheDiskTier } = await import('./features/music-player/music/audio-cache');
    await clearAudioCacheDiskTier();
    await clearEngineModelCache();
  });
}
