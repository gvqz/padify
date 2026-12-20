/**
 * Trash FACTS — the graves' pure view-model: retention days, the
 * restore gate, the row's chip and model, the search text. The
 * manager owns the list; these answer what each grave LOOKS like.
 */

import { normalizeNoteType } from '../editor/note-types';
import { TRASH_RETENTION_MS } from '../../shared/wire';
import type { TrashedNote } from '../storage';
import type { SheetRowModel } from '../ui/sheet-kit';
import {
  deriveSnapshotPreview,
  deriveSnapshotTitle,
  formatSnapshotTimestamp,
  SNAPSHOT_SEARCH_CAP,
  snapshotReadableText,
  snapshotTypeBadgeLabel,
} from './facts';

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Days a grave still waits — trashRetentionChip and the footer's
 *  “next leaves in” share this clock so they can never disagree. */
export function trashDaysLeft(deletedAt: number, now: number = Date.now()): number {
  return Math.max(0, Math.ceil((deletedAt + TRASH_RETENTION_MS - now) / DAY_MS));
}

/**
 * A trash row worth showing: words or a name. Tombstone-shaped entries
 * (migrated pre-trash deletes with no content) are invisible: they have
 * nothing to restore and nothing to show, and delete-forever chores for
 * them would be exactly the clutter the trash exists to remove.
 */
export function isRestorableGrave(grave: TrashedNote): boolean {
  return (
    !!(grave.name && grave.name.trim()) ||
    snapshotReadableText(grave.content, grave.noteType).trim() !== ''
  );
}

/** The trash row's retention countdown — how long the note still waits. */
export function trashRetentionChip(
  deletedAt: number,
  now: number = Date.now(),
): { text: string; danger: boolean; title: string } {
  const daysLeft = trashDaysLeft(deletedAt, now);
  if (daysLeft <= 0) {
    return {
      text: 'last day',
      danger: true,
      title: 'In the trash — its last day before it goes for good',
    };
  }
  const unit = daysLeft === 1 ? 'day' : 'days';
  return {
    text: `${daysLeft} ${unit}`,
    danger: daysLeft <= 3,
    title: `In the trash — ${daysLeft} ${unit} before it goes for good`,
  };
}

/**
 * A trashed note mapped onto the shared row model. The title is the
 * note's NAME when it has one (the strip the note returns to speaks
 * name-first); the chip counts the retention; the detail card offers
 * Restore (same id, share links survive) and Delete forever (which
 * sweeps this note's snapshots too — forever means forever).
 */
export function trashRowModel(grave: TrashedNote, now: number = Date.now()): SheetRowModel {
  const derived = deriveSnapshotTitle(grave.content, grave.noteType);
  const title = grave.name?.trim() || derived;
  const retention = trashRetentionChip(grave.deletedAt, now);
  const typeLabel = snapshotTypeBadgeLabel(normalizeNoteType(grave.noteType) ?? 'standard');
  return {
    key: `t:${grave.id}`,
    timestamp: grave.deletedAt,
    title,
    noteChip: grave.name?.trim() && grave.name.trim() !== title ? grave.name.trim() : undefined,
    preview: deriveSnapshotPreview(grave.content, grave.noteType),
    chip: retention,
    trash: true,
    detailText: snapshotReadableText(grave.content, grave.noteType),
    detailMeta: [`Trashed ${formatSnapshotTimestamp(grave.deletedAt)}`, typeLabel],
    hint: `Restores \u201c${title}\u201d to the end of your notes — same note, share links keep working.`,
    actions: [
      { kind: 'restore', label: 'Restore' },
      { kind: 'delete', label: 'Delete forever', title: `Delete ${title} for good` },
    ],
  };
}

/** What a trash row is searched by — the same fields a version row is. */
export function trashRowSearchText(grave: TrashedNote): string {
  const model = trashRowModel(grave);
  const label = model.detailMeta?.[1] ?? '';
  const text = snapshotReadableText(grave.content, grave.noteType).slice(0, SNAPSHOT_SEARCH_CAP);
  return `${model.title}\n${grave.name ?? ''}\n${model.preview ?? ''}\n${label}\n${text}`.toLowerCase();
}
