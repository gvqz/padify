/**
 * Version review — the conflict sheet.
 *
 * When a note changed on two devices at once and the three-way merge could
 * not reconcile the overlap, cloud/sync.ts parks the losing words on the
 * note itself (NoteTab.conflict) and badges it in the strip. This module
 * is the sheet that resolves it:
 *
 *  • THE VIEW is one document in tracked-changes style — the note's
 *    current (winning) version with the other side's words marked — not a
 *    two-column code diff. Prose reads as prose; the review asks one
 *    question ("which words survive?"), and marked-up text answers it at
 *    a glance.
 *  • THE MARKS are word-level (the same token diff the merge runs):
 *    struck-through and dimmed for this device's parked words that the
 *    current version does not carry, green-tinted for the other device's
 *    words this device never had. Formatting-only differences (tags that
 *    moved with no text change) get a note instead of markup soup.
 *  • THE RESOLUTIONS are three, one click each, no stacked dialog:
 *    restore my version (re-apply the parked words, re-push), keep the
 *    current version (clear the record — nothing moves), or keep both
 *    (restore mine AND keep theirs as an explicit copy, the old
 *    "conflicted copy" behavior as a decision instead of an accident).
 */

import { closeModal, openModalById } from './ui/behavior/modal';
import { getTabManager, type NoteConflict } from './tabs';
import { escapeHtml } from './editor/note-content';
import { contentKindFor, type NoteType } from './editor/note-types';
import { diffSequences } from './merge/myers';
import { tokenizeHtml, tokenizeText } from './merge/tokens';
import { sanitizeNoteHtml } from './editor/storage-subset';
// The kind's own plain-text reading — a drawing reads as its words or a
// shape count, a task list as its rows (never the raw JSON).
import { notePlainText } from './editor/note-projections';

/** The note under review — cleared when the sheet closes. */
let reviewingTabId: string | null = null;

// ---------------------------------------------------------------------------
// The tracked-changes rendering
// ---------------------------------------------------------------------------

/** Wraps a changed run, keeping its leading/trailing whitespace OUTSIDE
 *  the mark — a tinted box that swallows a trailing space renders
 *  lopsided, and the space belongs to the sentence, not the change. */
function markedRun(tag: 'del' | 'ins', cls: string, text: string): string {
  const lead = text.match(/^\s+/)?.[0] ?? '';
  const trail = text.match(/\s+$/)?.[0] ?? '';
  const core = text.slice(lead.length, text.length - trail.length);
  return `${lead}<${tag} class="${cls}">${escapeHtml(core)}</${tag}>${trail}`;
}

/** Word-diffs mine against theirs, rendering ONE marked-up document.
 *  Exported for the sheet's tests — pure markup from a record. */
export function renderTrackedDiff(conflict: NoteConflict, noteType?: NoteType): string {
  const kind = contentKindFor(noteType);

  // A kind without a text reading (a drawing's scene envelope, a task
  // list's JSON) is never word-diffed: the sheet used to show two walls of
  // JSON and ask the user to choose. The kind's own plain-text projection
  // stands in — a drawing reads as its text elements or a shape count —
  // one labeled paragraph per side. The kinds that CAN merge themselves
  // (the drawing, through the strategy seam) rarely park at all; when one
  // does, this is the honest face.
  if (kind !== 'html' && kind !== 'text') {
    return (
      previewParagraph('Your version', notePlainText(conflict.mine.content, noteType), 'text') +
      previewParagraph(
        'The current version',
        notePlainText(conflict.theirs.content, noteType),
        'text',
      ) +
      (conflict.mine.name !== conflict.theirs.name
        ? `<p class="conflict-note">${escapeHtml(nameDiffersNote(conflict))}</p>`
        : '')
    );
  }

  const tokenize = kind === 'html' ? tokenizeHtml : tokenizeText;

  // The view reads as "the current version, with my lost words marked":
  // diff mine→theirs and walk the ops over THEIRS, marking mine-only
  // words as struck-through and theirs-only words as underlined.
  const mine = sanitizeForPreview(conflict.mine.content, kind);
  const theirs = sanitizeForPreview(conflict.theirs.content, kind);
  const mineTokens = tokenize(mine);
  const theirTokens = tokenize(theirs);
  const ops = diffSequences(mineTokens, theirTokens, (a, b) => a.value === b.value);

  if (ops === null) {
    // Too far apart to diff — the two-paragraph summary instead of a wall.
    return (
      previewParagraph('Your version', mine, kind) +
      previewParagraph('The current version', theirs, kind)
    );
  }

  let sawDelete = false;
  let sawInsert = false;
  let sawTagChange = false;
  let html = '';

  for (const op of ops) {
    if (op.op === 'equal') {
      html += op.items
        .map((token) => (token.kind === 'tag' ? '' : escapeHtml(token.value)))
        .join('');
    } else if (op.op === 'delete') {
      // In mine, not in theirs — the parked words the current version lost.
      sawDelete = true;
      const text = op.items
        .filter((token) => token.kind !== 'tag')
        .map((token) => token.value)
        .join('');
      if (text.trim()) {
        html += markedRun('del', 'conflict-del', text);
      } else {
        sawTagChange = true;
      }
    } else {
      // In theirs, not in mine — the words this device never had.
      sawInsert = true;
      const text = op.items
        .filter((token) => token.kind !== 'tag')
        .map((token) => token.value)
        .join('');
      if (text.trim()) {
        html += markedRun('ins', 'conflict-ins', text);
      } else {
        sawTagChange = true;
      }
    }
  }

  const notes: string[] = [];
  if (!sawDelete && !sawInsert) {
    notes.push('The two versions carry the same words — only the formatting differs.');
  } else if (sawTagChange) {
    notes.push('Formatting also differs between the versions.');
  }
  if (conflict.mine.name !== conflict.theirs.name) {
    notes.push(nameDiffersNote(conflict));
  }

  const body = html.trim() || '<span class="conflict-empty">(no text)</span>';
  return (
    `<p class="conflict-text">${body}</p>` +
    notes.map((note) => `<p class="conflict-note">${escapeHtml(note)}</p>`).join('')
  );
}

/** The legend rows for a tracked diff — one row per mark the diff
 *  ACTUALLY shows (a sample word wearing the treatment, then what it
 *  means), so a diff with no removals never mentions strikes and a
 *  pure addition never mentions them either. Shared by the review
 *  sheet and the away-peek; the copy is each sheet's own. */
export function renderDiffLegend(diffHtml: string, copy: { del: string; ins: string }): string {
  const rows: string[] = [];
  if (diffHtml.includes('conflict-del')) {
    rows.push(
      `<span class="conflict-mark conflict-del">removed</span><span>${escapeHtml(copy.del)}</span>`,
    );
  }
  if (diffHtml.includes('conflict-ins')) {
    rows.push(
      `<span class="conflict-mark conflict-ins">added</span><span>${escapeHtml(copy.ins)}</span>`,
    );
  }
  return rows.join('');
}

/** The one-line name note, shared by every reading. */
function nameDiffersNote(conflict: NoteConflict): string {
  return `The name differs too: “${conflict.mine.name ?? 'untitled'}” here, “${conflict.theirs.name ?? 'untitled'}” there.`;
}

/** Html notes preview through the sanitizer; text kinds pass verbatim. */
function sanitizeForPreview(content: string, kind: string): string {
  return kind === 'html' ? sanitizeNoteHtml(content) : content;
}

/** The fallback for undiffable versions: both sides, labeled. */
function previewParagraph(label: string, content: string, kind: string): string {
  const text = kind === 'html' ? stripTags(content) : content;
  return `<p class="conflict-note">${escapeHtml(label)}</p><p class="conflict-text">${escapeHtml(
    text.slice(0, 2000),
  )}</p>`;
}

function stripTags(content: string): string {
  const scratch = document.createElement('div');
  scratch.innerHTML = content;
  return scratch.textContent ?? '';
}

// ---------------------------------------------------------------------------
// The sheet
// ---------------------------------------------------------------------------

function renderConflictSheet(tabId: string): void {
  const manager = getTabManager();
  const diffHost = document.getElementById('conflictDiff');
  const meta = document.getElementById('conflictMeta');
  const subtitle = document.getElementById('conflictSubtitle');
  if (!manager || !diffHost || !meta || !subtitle) {
    return;
  }
  // The record lives in the manager's sync ledger now (the note itself is
  // a pure domain record) — the sheet asks it directly.
  const tab = manager.getConflictedNote(tabId);
  const conflict = manager.syncLedger.conflictOf(tabId);
  if (!tab || !conflict) {
    return;
  }
  reviewingTabId = tabId;

  const when = new Date(conflict.theirs.updatedAt || conflict.detectedAt);
  subtitle.textContent = 'It changed on another device while this one had unsynced edits.';
  meta.textContent = `Their edit landed ${when.toLocaleString()}.`;
  const diffHtml = renderTrackedDiff(conflict, tab.noteType);
  diffHost.innerHTML = diffHtml;
  document.getElementById('conflictLegend')!.innerHTML = renderDiffLegend(diffHtml, {
    del: "this device's words — not kept in the current version",
    ins: "the other device's words — now in the note",
  });
}

/** Opens the sheet for a note (the strip badge and the note menu's path).
 *  The dialog's markup is a lazy partial — the mount is awaited, and a
 *  failed chunk load skips the review (never an unhandled rejection; the
 *  badge stays, the next click retries). */
export function openConflictReview(tabId: string): void {
  const manager = getTabManager();
  if (!manager || !manager.getConflictedNote(tabId)) {
    return;
  }
  void openModalById('conflictModal')
    .then(() => renderConflictSheet(tabId))
    .catch(() => undefined);
}

export function initConflictReview(): void {
  // The manager's hook — the strip's delegated badge click lands here.
  // Wired from app.ts (the manager exists by then); safe to call twice.
  const manager = getTabManager();
  if (manager) {
    manager.onConflictReview = openConflictReview;
  }

  // One delegated listener for all three resolutions — document-level
  // delegation (not a listener on the dialog element) because the
  // dialog's markup mounts lazily on first open; a boot-time
  // getElementById listener would bind to nothing until then.
  document.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    if (!target.closest('#conflictModal')) return;
    const button = target.closest<HTMLElement>('[data-conflict-resolution]');
    if (!button || !reviewingTabId) {
      return;
    }
    const currentManager = getTabManager();
    const resolution = button.dataset.conflictResolution as 'mine' | 'theirs' | 'both';
    if (currentManager?.resolveConflict(reviewingTabId, resolution)) {
      reviewingTabId = null;
      closeModal(document.getElementById('conflictModal'));
    }
  });
}
