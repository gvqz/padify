/**
 * Padify storage — transcripts: the voice-note transcription sidecar.
 *
 * A transcript is DERIVED data: the model re-derives it from the
 * recording's bytes any time, so it rides neither the cloud sync (the
 * bytes already sync — another device simply transcribes again, on its
 * own silicon) nor the share story (a public viewer never sees it). What
 * the cache buys is immediacy — a recording transcribed once on THIS
 * device shows its transcript instantly forever after — and it costs one
 * small text row keyed by the attachment id.
 *
 * The store degrades exactly like attachments.ts: without IndexedDB the
 * reads report nothing and the writes are no-ops — the feature answers
 * "no transcript" instead of crashing, and every transcription simply
 * starts from scratch.
 */

import {
  ATTACHMENTS_STORE,
  TRANSCRIPTS_STORE,
  readAll,
  readOne,
  storageBackend,
  writeAll,
} from './idb';

export interface TranscriptRecord {
  /** The attachment id this transcript belongs to (the store's key). */
  id: string;
  /** What the engine heard — may be '' (a take of pure silence). */
  text: string;
  /** The model that produced it (the engine pins its own id). */
  model: string;
  /** When the transcription landed (epoch ms). */
  createdAt: number;
}

/**
 * Stores (or replaces) the transcript for one attachment. Resolves false
 * when the storage layer is degraded — the transcript is not kept, the
 * in-session copy still stands.
 */
export async function putTranscript(record: TranscriptRecord): Promise<boolean> {
  if (storageBackend() !== 'indexeddb') {
    return false;
  }
  try {
    await writeAll(TRANSCRIPTS_STORE, [record], []);
    return true;
  } catch (error) {
    console.warn('[storage] transcript write failed', error);
    return false;
  }
}

/** The transcript for one attachment, or null (unknown / degraded). */
export async function getTranscript(id: string): Promise<TranscriptRecord | null> {
  return readOne<TranscriptRecord>(TRANSCRIPTS_STORE, id);
}

/** Removes the transcript for one attachment. */
export async function deleteTranscript(id: string): Promise<void> {
  await writeAll(TRANSCRIPTS_STORE, [], [id]);
}

/** Removes every stored transcript (wipe flows, tests). */
export async function clearTranscripts(): Promise<void> {
  const rows = await readAll<TranscriptRecord>(TRANSCRIPTS_STORE);
  await writeAll(
    TRANSCRIPTS_STORE,
    [],
    rows.map((row) => row.id),
  );
}

/** Every stored transcript, oldest first. */
export async function listTranscripts(): Promise<TranscriptRecord[]> {
  const rows = await readAll<TranscriptRecord>(TRANSCRIPTS_STORE);
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Drops every transcript whose attachment no longer exists locally. The
 * attachments store is the truth the sidecar hangs off: a recording the
 * user (or the trash sweep) removed has no business keeping its derived
 * text. Point lookups, not a scan — the blob store's records carry whole
 * byte arrays and readAll would deserialize every recording to answer.
 * Returns how many rows went away (0 when degraded — nothing is knowable).
 */
export async function sweepOrphanTranscripts(): Promise<number> {
  const rows = await listTranscripts();
  if (rows.length === 0) {
    return 0;
  }
  const orphans: string[] = [];
  for (const row of rows) {
    const attachment = await readOne(ATTACHMENTS_STORE, row.id);
    if (!attachment) {
      orphans.push(row.id);
    }
  }
  if (orphans.length === 0) {
    return 0;
  }
  try {
    await writeAll(TRANSCRIPTS_STORE, [], orphans);
    return orphans.length;
  } catch {
    return 0;
  }
}
