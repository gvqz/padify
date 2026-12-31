/**
 * The picker's insertion ladder — every rung that puts one character at
 * the caret, extracted from picker.ts (VISUAL_REVIEW.md §33.2.7).
 *
 * This is deliberately the ONE place the picker touches editor internals;
 * the ladder is annotated with the reason each rung exists (see
 * picker-insert.test.ts, which pins the external contract):
 *
 *   1. the ACTIVE note's own surface answers first when it is not an html
 *      note (a task page, the drawing scaffold's card, a newer kind) —
 *      parking a caret on another kind's markup and splicing a text node
 *      into it would paint ghost words on a display the note never owned;
 *   2. for the html surface: focus + caret parking inside the note host;
 *   3. the active note's surface again (Markdown's ProseMirror path — a
 *      parked DOM range means nothing to the port ladder below);
 *   4. the EditorPort (the contract that keeps the picker engine-agnostic);
 *   5. execCommand — the legacy keyboard-UI path some browsers honor best;
 *   6. the raw DOM splice + synthesized `input` event, the floor.
 */
import type { NotepadUI } from '../selector';
import { getEditorPort } from '../editor/port';
import { isHtmlContent } from '../editor/note-types';
import { getTabManager, insertTextIntoActiveNote } from '../tabs';

export type InsertOutcome = 'inserted' | 'refused' | 'no-host';

/**
 * Inserts `text` (the symbol's char, with the emoji variation selector
 * already appended by the caller when the entry carries fe0f) at the
 * caret of the active note.
 */
export function insertSymbolText(notepad: NotepadUI, text: string): InsertOutcome {
  const editor = notepad.note.get(0) as HTMLElement | undefined;
  if (!editor) return 'no-host';

  const activeNote = getTabManager()?.getActive();
  if (activeNote && !isHtmlContent(activeNote.noteType)) {
    // The active note's OWN surface is the only insertion path for a
    // non-html host: it speaks — or refuses — for itself.
    return insertTextIntoActiveNote(text) ? 'inserted' : 'refused';
  }

  editor.focus();

  const selection = window.getSelection();
  const selectionLivesInEditor =
    !!selection &&
    selection.rangeCount > 0 &&
    editor.contains(selection.getRangeAt(0).commonAncestorContainer);

  if (!selectionLivesInEditor) {
    // Park the caret at the end so the symbol lands in the note.
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  // The ACTIVE note's surface gets the first shot (Markdown's own
  // ProseMirror path — the port ladder below serves the html surface, and
  // a parked DOM range means nothing to it).
  let inserted = insertTextIntoActiveNote(text);
  if (!inserted) {
    const port = getEditorPort();
    if (port) {
      inserted = port.insertText(text);
    } else if (typeof document.execCommand === 'function') {
      inserted = document.execCommand('insertText', false, text);
    }
  }
  if (!inserted && selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    range.deleteContents();
    range.insertNode(document.createTextNode(text));
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    inserted = true;
  }

  return inserted ? 'inserted' : 'refused';
}
