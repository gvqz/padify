/**
 * The collect-union pass: every attachment the given notes reference,
 * fetched from this device's store once.
 *
 * The union of the ids each note references — a markdown note's
 * `padify-att:` refs, a drawing's scene fileIds — each fetched from this
 * device's store exactly once (the id union dedupes, so two notes sharing
 * an image ride at one copy, the store's own discipline). A blob that is
 * not on this device (deleted, another device offline) is simply absent
 * from the result — the caller decides how to render that honesty (the
 * padify export ships the bare reference; the importing device renders
 * the missing placeholder, the same honesty the preview shows). Plain
 * notes are text-only and carry no attachments, so they contribute
 * nothing — an empty pool is the whole pass for a plain pad.
 *
 * Home history: born inside download-menu.ts (the padify export was its
 * only consumer); moved beside the store's other sweeps when the
 * attachment story grew a second consumer (share playback's retention
 * interplay), exactly as ARCHITECTURE-REVIEW's addendum #3 prescribed —
 * the pass was already pure of DOM. Returns RAW bundles (no base64, no
 * file-format shapes): the export maps to its wire format, other
 * consumers keep their own.
 */
import { collectNoteAttachmentIds } from '../../shared/att-refs';
import { getAttachmentBytes, getAttachmentMeta } from './attachments';

/** One device-held attachment, resolved from the notes' references. */
export interface ReferencedAttachment {
  id: string;
  /** The store's own name — an exported webp says webp. */
  name: string;
  /** The store's own mime, or the generic octet-stream stand-in. */
  mime: string;
  bytes: ArrayBuffer;
}

/**
 * Collects every attachment the given notes reference, each id fetched
 * once, ordered by first reference (the union's insertion order — the
 * export's manifest order is stable for identical input).
 */
export async function collectReferencedAttachments(
  notes: ReadonlyArray<{ noteType?: string | null; content: string }>,
): Promise<ReferencedAttachment[]> {
  const referencedIds = new Set<string>();
  for (const note of notes) {
    for (const id of collectNoteAttachmentIds(note)) {
      referencedIds.add(id);
    }
  }
  const attachments: ReferencedAttachment[] = [];
  for (const id of referencedIds) {
    // The meta rides along (the store's own name/mime — an exported webp
    // says webp); a missing meta falls back to the generic octet-stream
    // naming, which the padify importer still hydrates and renders.
    const [bytes, meta] = await Promise.all([getAttachmentBytes(id), getAttachmentMeta(id)]);
    if (bytes) {
      attachments.push({
        id,
        name: meta?.name || `${id}.img`,
        mime: meta?.mime || 'application/octet-stream',
        bytes,
      });
    }
  }
  return attachments;
}
