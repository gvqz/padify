/**
 * The compare CARD — the A→B payload builder, pure over its
 * subjects. The manager owns WHICH pair is compared (the pick flow);
 * this builds what the card shows once the pair is known.
 */
import { normalizeNoteType } from '../editor/note-types';
import {
  formatSnapshotTimestamp,
  snapshotChangeBadge,
  snapshotReadableText,
  snapshotTypeBadgeLabel,
} from './facts';
import {
  sheetDiff,
  type SheetCompareSide,
  type SheetRowCompare,
  type SheetThumb,
} from '../ui/sheet-kit';

/** The shape compared for a compare card — a stored snapshot or the
 *  synthetic “note as it is now”. */
export interface CompareSubject {
  title: string;
  timestamp: number;
  content: string;
  noteType?: string;
  /** The thumb memo key (a stored version's v:<id>, or 'current'). */
  thumbKey: string;
}

/**
 * One side of a compare card, from a stored-or-synthetic subject. The
 * scene thumb comes from the manager's memo (the caller's), so this
 * stays pure over its arguments.
 */
export function compareSideOf(
  subject: CompareSubject,
  sceneThumb: (key: string, content: string) => SheetThumb | null,
): SheetCompareSide {
  const isDrawing = normalizeNoteType(subject.noteType) === 'drawing';
  return {
    label: subject.title,
    kindLabel: `${snapshotTypeBadgeLabel(subject.noteType ?? 'standard')} \u00b7 ${formatSnapshotTimestamp(subject.timestamp)}`,
    text: snapshotReadableText(subject.content, subject.noteType),
    thumb: isDrawing
      ? (sceneThumb(`c:${subject.thumbKey}`, subject.content) ?? undefined)
      : undefined,
  };
}

/**
 * The A→B compare card's payload: both sides, the line diff of their
 * readable texts, and the commit-log delta (words/tasks/shapes).
 */
export function buildComparePayload(
  a: CompareSubject,
  b: CompareSubject,
  sceneThumb: (key: string, content: string) => SheetThumb | null,
): SheetRowCompare {
  const sideA = compareSideOf(a, sceneThumb);
  const sideB = compareSideOf(b, sceneThumb);
  const diff = sideA.text === '' && sideB.text === '' ? null : sheetDiff(sideA.text, sideB.text);
  const badge = snapshotChangeBadge(
    { content: b.content, noteType: b.noteType },
    { content: a.content, noteType: a.noteType },
  );
  return {
    a: sideA,
    b: sideB,
    diff,
    delta: badge ? { delta: badge.delta, unit: badge.unit } : undefined,
  };
}
