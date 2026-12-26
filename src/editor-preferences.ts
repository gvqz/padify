import { $ } from './lib/q';
import type { EditorConfig, NotepadUI, StateKey } from './selector';
import { stateGet } from './storage';
import { getSetting, removeSetting, setSetting } from './state/settings';
import { configureWordCountPill, type PillContent } from './word-count-pill';

// --- "Reset to defaults" primitives ---------------------------------
// Every editor preference has a reset that returns the surface AND its
// control to the shipped default. They live here — with the module that
// owns the preferences — instead of a shared utils file, because no one
// outside the editor-preferences flow ever calls them.

function resetFontSize(defaultFontSize: number): void {
  $('#note').css('font-size', defaultFontSize + 'px');
  $('#fontSize').val(defaultFontSize);
}

function resetLineHeight(defaultLineHeight: number): void {
  $('#note').css('line-height', defaultLineHeight + 'px');
  $('#lineHeight').val(defaultLineHeight);
}

function resetShowWordCountPill(defaultShowWordCountPill: string): void {
  if (defaultShowWordCountPill === 'Yes') {
    $('.word-count-container').show();
  } else {
    $('.word-count-container').hide();
  }
  $('#showWordCountPill').prop('checked', defaultShowWordCountPill === 'Yes');
  setPillSubrowsEnabled(defaultShowWordCountPill === 'Yes');
}

function resetShowNoteBadges(): void {
  $('#showNoteBadges').prop('checked', true);
  // The strip's own onChangeSetting listener does the re-render — this
  // reset only restores the control (and, via removeSetting's notify,
  // hands the strip its cue).
}

// The counter-pill card's two follow-ups (content mode, live typing
// speed) only mean something while the pill itself is shown — they
// stand down with the master switch: controls carry the native
// `disabled`, the rows get the dimming half from 13-settings.css.
function setPillSubrowsEnabled(enabled: boolean): void {
  $('#pillContent').prop('disabled', !enabled);
  $('#typingSpeed').prop('disabled', !enabled);
  $('#pillContent').closest('.pref-row').toggleClass('is-disabled', !enabled);
  $('#typingSpeed').closest('.pref-row').toggleClass('is-disabled', !enabled);
}

function resetPillContent(defaultPillContent: string): void {
  $('#pillContent').val(defaultPillContent);
  configureWordCountPill({ content: defaultPillContent as PillContent });
}

function resetTypingSpeed(defaultTypingSpeed: boolean): void {
  $('#typingSpeed').prop('checked', defaultTypingSpeed);
  configureWordCountPill({ typingSpeed: defaultTypingSpeed });
}

function resetWriteDirection(defaultWriteDirection: string): void {
  $('#note').css('direction', defaultWriteDirection);
  $('#writeDirection').val(defaultWriteDirection);
}

// The retired textures (chessboard/linen/marble/newspaper) stay in the
// cleanup lists so a body still carrying one of their classes from an old
// session lands back on a paper that exists. One spelling, two users.
const RETIRED_TEXTURE_CLASS_LIST =
  'dotted-paper graph-paper chessboard-paper starfield-paper grain-paper linen-paper recycled-paper newspaper-paper marble-paper';

function resetTexture(defaultTexture: string): void {
  $(document.body).removeClass(RETIRED_TEXTURE_CLASS_LIST);
  $('#texture').val(defaultTexture);
}

// The font classes the note body may carry — the cleanup list the apply
// and reset paths share ('dyslexic' is retired but stays so an old session
// lands back on a font that exists).
const FONT_CLASS_LIST = 'dyslexic monospaced serif handwritten humanist pixel typewriter crayon';

function resetFont(defaultFont: string): void {
  $('#note').removeClass(FONT_CLASS_LIST);
  $('#font').val(defaultFont);
}

// Easy Read — the centered reading measure. The old implementation wrote
// an inline padding ('15px 15vw 40px') straight onto #note, which is why
// the 2026-12-19 writing-surface work felt like it "undermined the
// existing settings": its hard-coded 740px measure and line-height
// bypassed this panel entirely. The setting now owns the measure for
// real — the apply path toggles ONE body class (body.easy-read) and the
// CSS in 02-base / 16-editor-shell / 18-markdown does the rest, for rich
// notes and markdown source/preview alike. No inline styles, so the
// Line height / Font size selects keep their say.
function applyEasyRead(enabled: boolean): void {
  document.body.classList.toggle('easy-read', enabled);
}

function resetEasyRead(defaultOption: boolean): void {
  applyEasyRead(defaultOption);
  $('#optimalLineLength').prop('checked', defaultOption);
}

export interface EditorPreferencesContext {
  notepad: NotepadUI;
  setState: (key: StateKey, value: string) => void;
  editorConfig: EditorConfig;
}

/**
 * Editor appearance preferences — font family/size, line height, write
 * direction, paper texture, word-count pill, Easy Read and spell check.
 * Wires the preferences-modal controls, restores the stored choices on
 * boot and handles the font-selection migration.
 */
export function initEditorPreferences(ctx: EditorPreferencesContext): {
  resetToDefaults: () => void;
} {
  const { notepad, setState, editorConfig } = ctx;
  const removeState = removeSetting;

  // Retired textures (chessboard, linen, marble, newspaper) are
  // deliberately absent: a stored choice of one of them fails this check
  // and migrates to normal.
  const allowedTextures = ['normal', 'dotted', 'graph', 'starfield', 'grain', 'recycled'];

  function applyTexture(textureSelected: string): void {
    $(document.body).removeClass(RETIRED_TEXTURE_CLASS_LIST);

    if (textureSelected == 'dotted') {
      $(document.body).addClass('dotted-paper');
    } else if (textureSelected == 'graph') {
      $(document.body).addClass('graph-paper');
    } else if (textureSelected == 'starfield') {
      $(document.body).addClass('starfield-paper');
    } else if (textureSelected == 'grain') {
      $(document.body).addClass('grain-paper');
    } else if (textureSelected == 'recycled') {
      $(document.body).addClass('recycled-paper');
    }
  }

  // ---- restore stored preferences ---------------------------------

  const userChosenFontSize = getSetting('userChosenFontSize');
  if (userChosenFontSize) {
    notepad.note.css('font-size', userChosenFontSize + 'px');
    notepad.fontSize.val(userChosenFontSize);
  } else {
    resetFontSize(editorConfig.defaultFontSize);
  }

  const userChosenLineHeight = getSetting('userChosenLineHeight');
  if (userChosenLineHeight) {
    notepad.note.css('line-height', userChosenLineHeight + 'px');
    notepad.lineHeight.val(userChosenLineHeight);
  } else {
    resetLineHeight(editorConfig.defaultLineHeight);
  }

  const userChosenWordCountPillSelected = getSetting('userChosenWordCountPillSelected');

  if (userChosenWordCountPillSelected) {
    if (userChosenWordCountPillSelected === 'Yes') {
      notepad.wordCountContainer.show();
    } else {
      notepad.wordCountContainer.hide();
    }
    notepad.showWordCountPill.prop('checked', userChosenWordCountPillSelected === 'Yes');
  } else {
    notepad.wordCountContainer.show();
    notepad.showWordCountPill.prop('checked', true);
  }

  // The word count pill always uses the counter pill style.
  notepad.wordCountContainer.addClass('transparency');

  // The note badges (voice mic, type icons, list dot) beside each note's
  // name: on unless the user turned them off. Absent = the default =
  // shown, so nothing needs migrating — and the strip reads this setting
  // live at render time, so there is nothing to apply here beyond the
  // control's own state.
  notepad.showNoteBadges.prop('checked', getSetting('userChosenNoteBadges') !== 'No');

  // What the capsule carries: the content mode and the live typing
  // speed. Unknown stored modes (an old build, a hand-edited store)
  // land on the default instead of blanking the pill.
  const userChosenPillContent = getSetting('userChosenPillContent');
  const pillContent: PillContent =
    userChosenPillContent === 'words' || userChosenPillContent === 'characters'
      ? userChosenPillContent
      : (editorConfig.defaultPillContent as PillContent);
  notepad.pillContent.val(pillContent);

  const userChosenTypingSpeed = getSetting('userChosenTypingSpeed');
  const typingSpeedEnabled =
    userChosenTypingSpeed !== null
      ? userChosenTypingSpeed === 'Yes'
      : editorConfig.defaultTypingSpeed;
  notepad.typingSpeed.prop('checked', typingSpeedEnabled);

  configureWordCountPill({ content: pillContent, typingSpeed: typingSpeedEnabled });

  // The sub-settings inherit the master switch's restored state.
  setPillSubrowsEnabled(notepad.showWordCountPill.is(':checked'));

  const userChosenWriteDirection = getSetting('userChosenWriteDirection');
  if (userChosenWriteDirection) {
    notepad.note.css('direction', userChosenWriteDirection);
    notepad.writeDirection.val(userChosenWriteDirection);
  } else {
    resetWriteDirection(editorConfig.defaultWriteDirection);
  }

  const userChosenTexture = getSetting('userChosenTexture');
  if (userChosenTexture) {
    if (allowedTextures.includes(userChosenTexture)) {
      applyTexture(userChosenTexture);

      notepad.texture.val(userChosenTexture);
    } else {
      removeState('userChosenTexture');
      resetTexture(editorConfig.defaultTexture);
    }
  }

  // Easy Read: the stored choice wins; no stored choice means the
  // shipped default (ON — the centered measure is the app's look).
  const userChosenOptimalLineLengthSelected = getSetting('userChosenOptimalLineLengthSelected');
  if (userChosenOptimalLineLengthSelected) {
    applyEasyRead(userChosenOptimalLineLengthSelected === 'Yes');
    notepad.optimalLineLength.prop('checked', userChosenOptimalLineLengthSelected === 'Yes');
  } else {
    resetEasyRead(editorConfig.defaultOptimalLineLength);
  }

  const userChosenSpellCheck = getSetting('userChosenSpellCheck');
  if (userChosenSpellCheck) {
    if (userChosenSpellCheck === 'Yes') {
      notepad.note.attr('spellcheck', true as unknown as string);
    } else {
      notepad.note.attr('spellcheck', false as unknown as string);
    }

    notepad.spellCheck.prop('checked', userChosenSpellCheck === 'Yes');
  } else {
    notepad.spellCheck.prop('checked', true);
  }

  // The markdown split panes' scroll sync — default ON (issue #168): the
  // stored 'No' is the only way it reads off.
  notepad.markdownSyncScroll.prop('checked', getSetting('userChosenMarkdownSyncScroll') !== 'No');

  // The substitution family's switches (em dash, ellipsis, arrows,
  // symbols): each checkbox restores the stored choice; the LISTENER that
  // applies them (typing-substitutions.ts, wired in app.ts) subscribes to
  // each setting itself — the same manners the break reminders use.
  const userChosenEmDashSubstitution = getSetting('userChosenEmDashSubstitution');
  if (userChosenEmDashSubstitution) {
    notepad.emDashSubstitution.prop('checked', userChosenEmDashSubstitution === 'Yes');
  } else {
    notepad.emDashSubstitution.prop('checked', editorConfig.defaultEmDashSubstitution);
  }

  const userChosenEllipsisSubstitution = getSetting('userChosenEllipsisSubstitution');
  if (userChosenEllipsisSubstitution) {
    notepad.ellipsisSubstitution.prop('checked', userChosenEllipsisSubstitution === 'Yes');
  } else {
    notepad.ellipsisSubstitution.prop('checked', editorConfig.defaultEllipsisSubstitution);
  }

  const userChosenArrowSubstitution = getSetting('userChosenArrowSubstitution');
  if (userChosenArrowSubstitution) {
    notepad.arrowSubstitution.prop('checked', userChosenArrowSubstitution === 'Yes');
  } else {
    notepad.arrowSubstitution.prop('checked', editorConfig.defaultArrowSubstitution);
  }

  const userChosenSymbolSubstitution = getSetting('userChosenSymbolSubstitution');
  if (userChosenSymbolSubstitution) {
    notepad.symbolSubstitution.prop('checked', userChosenSymbolSubstitution === 'Yes');
  } else {
    notepad.symbolSubstitution.prop('checked', editorConfig.defaultSymbolSubstitution);
  }

  // ---- preferences-modal change handlers ---------------------------

  /** Applies spellcheck to the host AND any live WYSIWYG root — the
   *  mounted Markdown editor pins its own at mount (the ProseMirror root
   *  reads the host once, markdown/surface.ts), so the setting must be
   *  written there too or it takes effect only after the next note
   *  switch (issue #116). Both the change handler and the reset path go
   *  through here — the reset used to skip the live write. */
  function applySpellCheck(enabled: boolean): void {
    notepad.note.attr('spellcheck', enabled as unknown as string);
    const proseRoot = document.querySelector('#note .ProseMirror');
    if (proseRoot) {
      proseRoot.setAttribute('spellcheck', enabled ? 'true' : 'false');
    }
  }

  notepad.fontSize.on('change', function () {
    const fontSizeSelected = (this as HTMLSelectElement).value;

    notepad.note.css('font-size', fontSizeSelected + 'px');
    setState('userChosenFontSize', fontSizeSelected);
  });

  notepad.lineHeight.on('change', function () {
    const lineHeightSelected = (this as HTMLSelectElement).value;

    notepad.note.css('line-height', lineHeightSelected + 'px');
    setState('userChosenLineHeight', lineHeightSelected);
  });

  notepad.writeDirection.on('change', function () {
    const writeDirectionSelected = (this as HTMLSelectElement).value;

    notepad.note.css('direction', writeDirectionSelected);
    setState('userChosenWriteDirection', writeDirectionSelected);
  });

  notepad.texture.on('change', function () {
    const textureSelected = (this as HTMLSelectElement).value;

    applyTexture(textureSelected);
    setState('userChosenTexture', textureSelected);
  });

  notepad.showWordCountPill.on('change', function () {
    if ($(this).is(':checked')) {
      notepad.wordCountContainer.show();
      setState('userChosenWordCountPillSelected', 'Yes');
    } else {
      notepad.wordCountContainer.hide();
      setState('userChosenWordCountPillSelected', 'No');
    }
    setPillSubrowsEnabled($(this).is(':checked'));
  });

  notepad.showNoteBadges.on('change', function () {
    setState('userChosenNoteBadges', $(this).is(':checked') ? 'Yes' : 'No');
    // No direct DOM work — the strip subscribes to the setting itself and
    // re-renders on the notify this write fires.
  });

  notepad.pillContent.on('change', function () {
    const contentSelected = (this as HTMLSelectElement).value as PillContent;

    configureWordCountPill({ content: contentSelected });
    setState('userChosenPillContent', contentSelected);
  });

  notepad.typingSpeed.on('change', function () {
    const enabled = $(this).is(':checked');

    configureWordCountPill({ typingSpeed: enabled });
    setState('userChosenTypingSpeed', enabled ? 'Yes' : 'No');
  });

  notepad.optimalLineLength.on('change', function () {
    const enabled = $(this).is(':checked');

    applyEasyRead(enabled);
    setState('userChosenOptimalLineLengthSelected', enabled ? 'Yes' : 'No');
  });

  notepad.spellCheck.on('change', function () {
    const enabled = $(this).is(':checked');
    applySpellCheck(enabled);
    setState('userChosenSpellCheck', enabled ? 'Yes' : 'No');
  });

  notepad.emDashSubstitution.on('change', function () {
    const enabled = $(this).is(':checked');
    setState('userChosenEmDashSubstitution', enabled ? 'Yes' : 'No');
  });

  notepad.ellipsisSubstitution.on('change', function () {
    const enabled = $(this).is(':checked');
    setState('userChosenEllipsisSubstitution', enabled ? 'Yes' : 'No');
  });

  notepad.arrowSubstitution.on('change', function () {
    const enabled = $(this).is(':checked');
    setState('userChosenArrowSubstitution', enabled ? 'Yes' : 'No');
  });

  notepad.symbolSubstitution.on('change', function () {
    const enabled = $(this).is(':checked');
    setState('userChosenSymbolSubstitution', enabled ? 'Yes' : 'No');
  });

  // ---- font selection ----------------------------------------------

  const fontSelect = document.getElementById('font') as HTMLSelectElement | null;

  // Check for legacy font preferences and migrate them to the new system
  function migrateLegacyFontPrefs(): void {
    // 'dyslexic' is retired: a legacy dyslexic choice lands on 'default'
    // (the font's files and menu entry are gone), so only the surviving
    // choices are consulted here.
    const monospacedFont = stateGet('monospaced') === 'true';
    const serifFont = stateGet('serifFont') === 'true';

    if (monospacedFont) {
      setSetting('selectedFont', 'monospaced');
    } else if (serifFont) {
      setSetting('selectedFont', 'serif');
    } else {
      setSetting('selectedFont', 'default');
    }

    // Clear old preferences
    removeSetting('dyslexicFont');
    removeSetting('monospaced');
    removeSetting('serifFont');
  }

  // Apply font based on selection
  function applyFont(fontType: string): void {
    // Remove all font classes first.
    notepad.note.removeClass(FONT_CLASS_LIST);

    // Add the selected font class
    switch (fontType) {
      case 'monospaced':
        notepad.note.addClass('monospaced');
        break;
      case 'serif':
        notepad.note.addClass('serif');
        break;
      case 'handwritten':
        notepad.note.addClass('handwritten');
        break;
      case 'humanist':
        notepad.note.addClass('humanist');
        break;
      case 'pixel':
        notepad.note.addClass('pixel');
        break;
      case 'typewriter':
        notepad.note.addClass('typewriter');
        break;
      case 'crayon':
        notepad.note.addClass('crayon');
        break;
      // 'default' case doesn't need any class
    }
  }

  // Initialize font selection
  function initFontSelection(): void {
    // Migrate legacy preferences if needed
    if (
      stateGet('dyslexicFont') !== null ||
      stateGet('monospaced') !== null ||
      stateGet('serifFont') !== null
    ) {
      migrateLegacyFontPrefs();
    }

    // Get the selected font or default to 'default'
    const selectedFont = stateGet('selectedFont') || 'default';

    // Set the dropdown value
    if (fontSelect) fontSelect.value = selectedFont;

    // Apply the font
    applyFont(selectedFont);
  }

  // Handle font selection change
  if (fontSelect) {
    fontSelect.addEventListener('change', (e) => {
      const selectedFont = (e.target as HTMLSelectElement).value;
      setSetting('selectedFont', selectedFont);
      applyFont(selectedFont);
    });
  }

  // Initialize font selection on page load
  initFontSelection();

  return {
    /** Clears the persisted appearance preferences and restores defaults. */
    resetToDefaults(): void {
      // Fresh reads (getSetting) — the point of reset is to clear what is
      // set NOW, not what was set when the module booted.

      const userChosenFontSize = getSetting('userChosenFontSize');
      if (userChosenFontSize) {
        removeState('userChosenFontSize');
        resetFontSize(editorConfig.defaultFontSize);
      }

      const userChosenLineHeight = getSetting('userChosenLineHeight');
      if (userChosenLineHeight) {
        removeState('userChosenLineHeight');
        resetLineHeight(editorConfig.defaultLineHeight);
      }

      if (getSetting('userChosenWordCountPillSelected')) {
        removeState('userChosenWordCountPillSelected');
        resetShowWordCountPill(editorConfig.defaultShowWordCountPill);
      }

      if (getSetting('userChosenNoteBadges')) {
        removeState('userChosenNoteBadges');
        resetShowNoteBadges();
      }

      if (getSetting('userChosenPillContent')) {
        removeState('userChosenPillContent');
        resetPillContent(editorConfig.defaultPillContent);
      }

      if (getSetting('userChosenTypingSpeed')) {
        removeState('userChosenTypingSpeed');
        resetTypingSpeed(editorConfig.defaultTypingSpeed);
      }

      const userChosenWriteDirection = getSetting('userChosenWriteDirection');
      if (userChosenWriteDirection) {
        removeState('userChosenWriteDirection');
        resetWriteDirection(editorConfig.defaultWriteDirection);
      }

      if (getSetting('userChosenTexture')) {
        removeState('userChosenTexture');
        resetTexture(editorConfig.defaultTexture);
      }

      if (getSetting('userChosenOptimalLineLengthSelected')) {
        removeState('userChosenOptimalLineLengthSelected');
        resetEasyRead(editorConfig.defaultOptimalLineLength);
      }

      if (getSetting('selectedFont')) {
        removeState('selectedFont');
        resetFont(editorConfig.defaultFont);
      }

      if (getSetting('userChosenSpellCheck')) {
        removeState('userChosenSpellCheck');
        applySpellCheck(editorConfig.defaultSpellCheck);
        notepad.spellCheck.prop('checked', editorConfig.defaultSpellCheck);
      }

      // The scroll-sync setting gets its OWN branch (COR-11): it used to
      // ride the spell-check branch — reset only flipped the checkbox
      // when spell-check happened to be customized, and never removed
      // the stored value, so the next boot re-read 'No' and the reset
      // was a lie. Same manners as every other setting above.
      if (getSetting('userChosenMarkdownSyncScroll')) {
        removeState('userChosenMarkdownSyncScroll');
        notepad.markdownSyncScroll.prop('checked', true);
      }

      if (getSetting('userChosenEmDashSubstitution')) {
        removeState('userChosenEmDashSubstitution');
        notepad.emDashSubstitution.prop('checked', editorConfig.defaultEmDashSubstitution);
      }

      if (getSetting('userChosenEllipsisSubstitution')) {
        removeState('userChosenEllipsisSubstitution');
        notepad.ellipsisSubstitution.prop('checked', editorConfig.defaultEllipsisSubstitution);
      }

      if (getSetting('userChosenArrowSubstitution')) {
        removeState('userChosenArrowSubstitution');
        notepad.arrowSubstitution.prop('checked', editorConfig.defaultArrowSubstitution);
      }

      if (getSetting('userChosenSymbolSubstitution')) {
        removeState('userChosenSymbolSubstitution');
        notepad.symbolSubstitution.prop('checked', editorConfig.defaultSymbolSubstitution);
      }
    },
  };
}
