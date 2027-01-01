/**
 * Padify cloud sync — notes (tabs) mirrored to the padify API (Turso).
 *
 * Design rules:
 *  • Local-first. The on-device storage layer (IndexedDB — see
 *    src/storage/) stays the source of truth for the UI; the cloud is a
 *    durable backup + transport between devices. Every feature works
 *    exactly as before while signed out.
 *  • Conflicts never discard words. The merge is still last-write-wins
 *    per note, but a version that would be silently overwritten — a dirty
 *    local tab losing to a newer remote row, an unpushed edit losing to
 *    a delete — is first copied to a fresh "conflicted copy" tab that
 *    rides the next push, so the losing words survive on every device.
 *  • Deletions are TRASH, not tombstones: the deleted row keeps its
 *    content and a deleted_at stamp, restorable for TRASH_RETENTION_MS
 *    from any device (the same id, so share links survive the round
 *    trip). A "delete forever" pushes a sweeper row backdated past the
 *    window — the server's boot sweep and every client's hydrate sweep
 *    retire it on sight, so purges propagate without a second protocol.
 *  • Every cloud failure is non-fatal: the UI degrades to an error/offline
 *    state and retries on the next change, `online` event or 30s tick.
 *
 * The API is a tiny bun service (see server/) backed by a Turso database;
 * sessions are bearer tokens stored under the padifySession storage key.
 */

import { api as apiCall, ApiError } from './api';
// The stored session's shape, key and one reader — also api.ts's bearer
// source. Kept out of './api' on purpose: tests mock that module's
// network surface wholesale.
import { readStoredSession, SESSION_STORAGE_KEY, type StoredSession } from './session';
import { flushAttachmentUploads } from './attachments';
// The local attachment GC — fires after a clean cycle (see the hook in
// syncCycle below).
import { sweepLocalAttachmentGarbage } from './attachment-gc';
import { stateGet, stateSet, stateRemove, storageBackend } from '../storage';
import { DEFAULT_NOTE_TYPE, normalizeNoteType } from '../editor/note-types';
// The legacy welcome prose's exact bytes: the untouched-seed test in mergeRemote
// compares against them through the predicate (importing it — not a copy — so
// a future seed edit can never desync the check).
import { isLegacyWelcomeHtml } from '../editor/note-content';
import { mergeNoteVersions } from '../merge/notes';
import { createTabId } from '../notes/domain';
import type { TabManager, TabsSyncPayload } from '../tabs';
import type { StoredNoteTab, TrashedNote } from '../storage';
// The wire contract both sides of the HTTP boundary share — types below,
// and the one request-body ceiling the client batches under.
import {
  MAX_BODY_BYTES,
  MAX_NOTE_NAME_CHARS,
  shareContentIsEmpty,
  MAX_ROWS_PER_PUSH,
  TRASH_RETENTION_MS,
} from '../../shared/wire';
import type { IncomingNoteRow, NotesPutV2 } from '../../shared/wire';
import {
  emptyMusicSyncPayload,
  mergeMusicSyncPayloads,
  sanitizeMusicSyncPayload,
  type MusicSyncPayload,
} from '../../shared/music-sync';

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

export type CloudStatus =
  | { state: 'unconfigured' }
  | { state: 'signed-out' }
  | {
      state: 'signed-in';
      email: string;
      sync: SyncPhase;
      lastSyncAt: number | null;
      warning?: string;
    }
  | { state: 'error'; email: string; message: string; retryable: boolean };

export type SyncPhase = 'idle' | 'syncing' | 'pending';

export interface AuthResult {
  ok: boolean;
  message?: string;
}

export interface CloudSync {
  getStatus(): CloudStatus;
  subscribe(listener: (status: CloudStatus) => void): () => void;
  signIn(email: string, password: string): Promise<AuthResult>;
  signUp(email: string, password: string): Promise<AuthResult>;
  /**
   * Signs this device in with a device-pairing code ("Link another
   * device") instead of the password. Same session plumbing, same
   * account-switch guard, same result shape as signIn.
   */
  pairSignIn(code: string): Promise<AuthResult>;
  signOut(): Promise<void>;
  /** Pull + push right now (used by "Sync now" and the online listener). */
  syncNow(): void;
}

// ---------------------------------------------------------------------------
// Cloud row shape (server/notes — see server/schema.sql)
// ---------------------------------------------------------------------------

export interface NoteRow {
  id: string;
  /** v1-pull-only: the server's v2 pull never sends it (shared/wire.ts —
   * PullRowV2), and its PUT parser never reads it. Kept optional so the
   * lenient v1 parse keeps compiling. */
  user_id?: string;
  name: string | null;
  /**
   * The note's content. The rename transition's legacy twin is dead on
   * this wire: v2 clients emit `content` only, v2 servers answer with
   * `content` only. V1 participants (either side of a deploy gap) keep
   * speaking both keys with the same value — readers take either and
   * prefer `content`, so a gap never blanks a note's body in either
   * direction, and the twin rides v1 until every install crossed over.
   */
  content?: string;
  html?: string;
  position: number;
  created_at: number;
  updated_at: number;
  deleted: boolean;
  /** Trash: when the note was trashed (epoch ms) — present on deleted
   *  rows from trash-aware servers, absent on pre-trash tombstones. */
  deleted_at?: number | null;
  /** The note kind; null = the default (standard). Absent on old servers. */
  note_type: string | null;
  /**
   * Sync v2: the server's sequence for this version of the row. Ordering
   * across devices keys off it. Absent on v1 servers (and on rows a
   * stamping build never wrote) — those fall back to the client clock.
   */
  seq?: number;
  /** Sync v2 lineage: on a pushed row, the seq of the version it was built
   *  from (shared/wire.ts — the server's stale-overwrite refusal keys off
   *  it). Absent on pre-upgrade clients and on trash rows. */
  base_seq?: number;
}

/** A v2 pull's answer: the changed rows, the full order, the next cursor. */
export interface PullResult {
  v2: boolean;
  rows: NoteRow[];
  /** The full remote position order by id (v2 only; v1 sorts by row.position). */
  order?: string[];
  /** The client's next cursor (v2 only; never advanced on v1 answers). */
  cursor?: number;
}

/**
 * A PUT /api/notes answer: the wire type when the server stamps its
 * rows (NotesPutV2 — the one shape, defined where the contract lives),
 * or the pre-trash `{ ok: true }` whose readers fall back to the pull
 * echo. Which one arrived is told by the presence of `rows`.
 */
type NotesPutAnswer = NotesPutV2 | { ok?: boolean };

/**
 * A wire row's content, whichever key it arrived under. See NoteRow —
 * during the rename transition either key may be the only one present.
 */
function wireRowContent(row: { content?: string; html?: string }): string {
  return row.content ?? row.html ?? '';
}

/**
 * The account this device's notes were last synced under (kv, per
 * browser — never synced anywhere). Powers the account-switch guard
 * (accountSwitchDeclined): the notes store has no account scoping, so
 * without it a second account signing in here silently uploaded the
 * first account's notes in its very first cycle.
 */
const ACCOUNT_OWNER_KEY = 'padifySyncOwner';
const SYNC_INTERVAL_MS = 30_000;
const PUSH_DEBOUNCE_MS = 1_200;

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let manager: TabManager | null = null;
let session: StoredSession | null = null;

let status: CloudStatus = { state: 'unconfigured' };
const listeners = new Set<(status: CloudStatus) => void>();

let currentUserId: string | null = null;
let currentUserEmail: string | null = null;
let lastSyncAt: number | null = null;

let syncing = false;
let syncQueued = false;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let syncTimer: ReturnType<typeof setInterval> | null = null;

/** Optional bridge registered by the Music Player so library + taste sync rides the same session. */
export interface MusicSyncBridge {
  exportState(): MusicSyncPayload;
  applyState(merged: MusicSyncPayload): void;
}
let musicBridge: MusicSyncBridge | null = null;
let musicPushTimer: ReturnType<typeof setTimeout> | null = null;
let musicSyncing = false;
let musicSyncQueued = false;
const MUSIC_PUSH_DEBOUNCE_MS = 2_000;

export function registerMusicSyncBridge(bridge: MusicSyncBridge | null): void {
  musicBridge = bridge;
  if (bridge && currentUserId && session) {
    void runMusicSyncCycle();
  }
}

export function notifyMusicSyncDirty(): void {
  if (!musicBridge || !currentUserId || !session) return;
  if (musicPushTimer) clearTimeout(musicPushTimer);
  musicPushTimer = setTimeout(() => {
    musicPushTimer = null;
    void runMusicSyncCycle();
  }, MUSIC_PUSH_DEBOUNCE_MS);
}

let musicSyncBackoffUntil = 0;

async function runMusicSyncCycle(): Promise<void> {
  if (!musicBridge || !currentUserId || !session) return;
  if (Date.now() < musicSyncBackoffUntil) return;
  if (musicSyncing) {
    musicSyncQueued = true;
    return;
  }
  const activeUserId = currentUserId;
  musicSyncing = true;
  try {
    // Snapshots are taken at the moment of use, not of request. The local
    // state used to be exported BEFORE the GET and reused after it: a
    // heart or queue edit made while the GET was in flight was merged
    // against the pre-edit state, erased by applyState (which replaces
    // the whole library), and the follow-up PUT persisted the erasure.
    // Every await below re-exports.
    let local = musicBridge.exportState();
    const pulled = await apiCall<{ payload?: unknown }>('/api/music/sync');
    // Ignore stale response if the user signed out or switched accounts mid-flight.
    if (currentUserId !== activeUserId || !musicBridge) return;
    local = musicBridge.exportState();
    const remote = sanitizeMusicSyncPayload(pulled.payload) ?? emptyMusicSyncPayload();
    const merged = mergeMusicSyncPayloads(local, remote);
    const mergedJson = JSON.stringify(merged);
    if (mergedJson !== JSON.stringify(local)) {
      musicBridge.applyState(merged);
    }
    if (mergedJson !== JSON.stringify(remote)) {
      const pushed = await apiCall<{ payload?: unknown }>('/api/music/sync', {
        method: 'PUT',
        body: { v: 1, payload: merged },
      });
      if (currentUserId === activeUserId && musicBridge) {
        const serverMerged = sanitizeMusicSyncPayload(pushed.payload);
        if (serverMerged && JSON.stringify(serverMerged) !== mergedJson) {
          // The PUT took time too: an edit made during it is not in the
          // server's answer, and applying that wholesale erased it here
          // (the next cycle then pushed the erasure). Merge the answer
          // into what the library holds NOW — the edit's fresher stamp
          // wins — and let the next cycle ship it.
          const nowLocal = musicBridge.exportState();
          const toApply = mergeMusicSyncPayloads(nowLocal, serverMerged);
          if (JSON.stringify(toApply) !== JSON.stringify(nowLocal)) {
            musicBridge.applyState(toApply);
          }
        }
      }
    }
  } catch (error) {
    // Silent no-op on 404 (older server without /api/music/sync) or transient offline failures.
    if (error instanceof ApiError && error.statusCode >= 500) {
      musicSyncBackoffUntil = Date.now() + 60_000;
      return;
    }
    if (error instanceof ApiError && error.statusCode === 404) return;
  } finally {
    musicSyncing = false;
    if (musicSyncQueued && currentUserId && musicBridge) {
      musicSyncQueued = false;
      void runMusicSyncCycle();
    }
  }
}

/**
 * The stuck-note warning carried by every signed-in status — null when
 * every queued note fits what the server accepts. Set by the push step
 * when a note is too large to ever leave, cleared the moment the queue
 * holds no such note (it was shortened, or its tab left as a small
 * tombstone). See rowUnsyncable.
 */
let syncWarning: string | null = null;

/**
 * The push queue and the echo fingerprints live in the manager's sync
 * ledger now (src/sync/ledger.ts) — one structure the model marks and
 * this layer drains, so the queue can no longer disagree with the dirty
 * set it was fed from. What this device pushed and the server may echo
 * back rides the same entries: the next cycle's pull hands the rows
 * back with fresh seqs, and mergeRemote matches them against the
 * ledger's echo map so a device's own writes never outrank the typing
 * that followed them.
 */

/** Remembers the bytes a push carried so the echo can be recognized. */
function rememberEchoes(rows: NoteRow[]): void {
  if (!manager) {
    return;
  }
  for (const row of rows) {
    manager.syncLedger.setEcho(row.id, {
      content: wireRowContent(row),
      updatedAt: row.updated_at,
    });
  }
}

// ---------------------------------------------------------------------------
// API plumbing
// ---------------------------------------------------------------------------

function storeSession(next: StoredSession | null): void {
  session = next;
  try {
    if (next) {
      // NOT mirrored to localStorage. The 30-day sliding bearer token is
      // the one stored value an attacker could USE elsewhere verbatim, and
      // localStorage is the synchronous, world-readable API any XSS reach
      // touches first — kv's StateSetOptions.{ localStorage: false } exists
      // for exactly this value (see src/storage/kv.ts). It costs nothing:
      // the session is read back through the kv mirror, which hydrates
      // from IndexedDB at boot, and the fallback backend keeps writing
      // localStorage because there it is the only store.
      stateSet(SESSION_STORAGE_KEY, JSON.stringify(next), { localStorage: false });
    } else {
      stateRemove(SESSION_STORAGE_KEY);
    }
  } catch {
    /* storage unavailable — session lives for this page only */
  }
}

/**
 * One-time (per boot) removal of the world-readable localStorage copy of
 * the session that older builds mirrored there. Only runs when IndexedDB
 * is actually serving — in the fallback backend localStorage IS the store
 * and scrubbing it would sign the user out. The IndexedDB copy (the
 * incumbent, kept newer by every post-migration write) is untouched.
 */
function scrubLegacySessionMirror(): void {
  if (storageBackend() !== 'indexeddb') {
    return;
  }
  try {
    localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    /* storage unavailable — nothing to scrub */
  }
}

function authErrorMessage(message: string, mode: 'sign-in' | 'sign-up' = 'sign-in'): string {
  if (/failed to fetch|networkerror|load failed/i.test(message)) {
    return 'Could not reach the sync server. Check your connection and try again.';
  }
  if (/already exists/i.test(message)) {
    return 'An account with this email already exists — sign in instead.';
  }
  if (mode === 'sign-up' && /wrong email or password/i.test(message)) {
    // The server deliberately answers a duplicate-email signup with the
    // sign-in 401 (anti-enumeration): on a SIGN-UP form that same body
    // means the email is taken — the old copy told the user their
    // (never-set) password was wrong.
    return 'An account with this email already exists — sign in instead.';
  }
  if (/at least 8/i.test(message)) {
    return 'Password must be at least 8 characters.';
  }
  if (/200 characters or fewer/i.test(message)) {
    return 'Password must be 200 characters or fewer.';
  }
  if (/too many attempts|too many requests/i.test(message)) {
    return 'Too many attempts — wait a moment and try again.';
  }
  return message || 'Something went wrong. Try again.';
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

/**
 * Whether a status still represents a live session. A retryable error
 * carries its email precisely because the session survived — the network
 * dropped, not the token. Every surface that renders signed-in-ness
 * (the cloud modal's panes, the share inventory, the storage card) must
 * read that state as signed-in: offline is a state, not an exit.
 */
export function sessionAlive(
  status: CloudStatus,
): status is Extract<CloudStatus, { state: 'signed-in' | 'error' }> {
  return status.state === 'signed-in' || (status.state === 'error' && status.email !== '');
}

/** Guards restoreStoredSession — the online and visibility listeners can
 *  both fire for one recovery moment, and the online flip can land while
 *  init's first validation is still in flight. */
let sessionRestoreInFlight = false;

/**
 * Validates the stored session against the API and, when it holds, resumes
 * the sync engine. Extracted from initCloudSync so the recovery paths can
 * re-run it: an offline boot leaves a possibly-alive token unvalidated and
 * the status parked in a retryable error — without this retry, the app read
 * as signed-out until a manual reload. A 401 is the only answer that ends
 * the session; every other failure keeps the error state and waits for the
 * next recovery moment.
 */
async function restoreStoredSession(): Promise<void> {
  // Re-read the live store — a sign-out in another surface since boot
  // must win over the copy init captured.
  const stored = readStoredSession();
  if (!stored || sessionRestoreInFlight) {
    return;
  }
  sessionRestoreInFlight = true;
  try {
    setStatus(syncingStatus(stored.email));
    const me = await apiCall<{ user: { id: string; email: string } }>('/api/me');
    if (await accountSwitchDeclined(me.user.id, me.user.email)) {
      // The device's notes belong to another account and the user chose
      // to keep them local — this restored session does not run.
      storeSession(null);
      setStatus({ state: 'signed-out' });
      return;
    }
    currentUserId = me.user.id;
    currentUserEmail = me.user.email;
    if (me.user.email !== stored.email) {
      storeSession({ ...stored, email: me.user.email });
    }
    setStatus(signedInStatus('syncing'));
    startSyncTimer();
    armRecoveryForStrands();
    void syncCycle('session-restored');
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 401) {
      // Token expired or revoked — back to signed-out.
      storeSession(null);
      currentUserId = null;
      currentUserEmail = null;
      setStatus({ state: 'signed-out' });
    } else {
      setStatus({
        state: 'error',
        email: stored.email,
        message: offlineMessage(error),
        retryable: true,
      });
    }
  } finally {
    sessionRestoreInFlight = false;
  }
}

/**
 * Wires the sync layer to the tab manager. Always safe to call: without a
 * signed-in session the app behaves exactly like a local-only install.
 */
export async function initCloudSync(tabManager: TabManager): Promise<void> {
  manager = tabManager;
  manager.onPersist = (payload) => onLocalChange(payload);

  scrubLegacySessionMirror();
  session = readStoredSession();

  // Validate any stored session against the API (this also slides the
  // session's expiry forward on the server side).
  if (session) {
    await restoreStoredSession();
  } else {
    setStatus({ state: 'signed-out' });
  }

  window.addEventListener('online', () => {
    if (currentUserId) {
      void syncCycle('back-online');
    } else if (readStoredSession()) {
      // An offline (or unreachable-server) boot left the stored session
      // unvalidated — the token may be perfectly alive. The "online"
      // flip is the recovery moment; without it the app read as
      // signed-out until a manual reload.
      void restoreStoredSession();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !navigator.onLine) {
      return;
    }
    if (currentUserId) {
      void syncCycle('visible');
    } else if (readStoredSession()) {
      void restoreStoredSession();
    }
  });
}

function offlineMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const offline = !navigator.onLine || /failed to fetch|networkerror|load failed/i.test(message);
  return offline ? 'Offline — changes are safe on this device and will sync later.' : message;
}

// ---------------------------------------------------------------------------
// Status plumbing
// ---------------------------------------------------------------------------

function setStatus(next: CloudStatus): void {
  status = next;
  listeners.forEach((listener) => listener(next));
}

function syncingStatus(email: string = currentUserEmail ?? ''): CloudStatus {
  return {
    state: 'signed-in',
    email,
    sync: 'syncing',
    lastSyncAt,
    ...(syncWarning ? { warning: syncWarning } : {}),
  };
}

function signedInStatus(phase: SyncPhase): CloudStatus {
  return {
    state: 'signed-in',
    email: currentUserEmail ?? '',
    sync: phase,
    lastSyncAt,
    ...(syncWarning ? { warning: syncWarning } : {}),
  };
}

function handleSignedOut(): void {
  currentUserId = null;
  currentUserEmail = null;
  lastSyncAt = null;
  syncWarning = null;
  // The session's timers die here; the ledger's dirty state deliberately
  // does NOT — the bytes are still unconfirmed by the cloud, and the next
  // sign-in arms the recover-first cycle for them (armRecoveryForStrands)
  // instead of leaving them to be silently outranked by a newer remote row.
  // The old queue was cleared here and re-seeded from the model; with the
  // ledger those are the same structure, and clearing it would be the
  // data loss the durable flags exist to prevent.
  if (musicPushTimer) {
    clearTimeout(musicPushTimer);
    musicPushTimer = null;
  }
  stopSyncTimer();
  setStatus({ state: 'signed-out' });
}

// ---------------------------------------------------------------------------
// Auth actions (called from the cloud modal)
// ---------------------------------------------------------------------------

interface AuthResponse {
  token: string;
  user: { id: string; email: string };
}

async function signIn(email: string, password: string): Promise<AuthResult> {
  setStatus({ state: 'signed-out' });
  storeSession(null);

  try {
    const data = await apiCall<AuthResponse>('/api/auth/signin', {
      method: 'POST',
      body: { email: email.trim(), password },
    });
    if (await accountSwitchDeclined(data.user.id, data.user.email)) {
      return {
        ok: false,
        message: 'Sign-in cancelled — the notes on this device stay local and were not uploaded.',
      };
    }
    storeSession({ token: data.token, userId: data.user.id, email: data.user.email });
    currentUserId = data.user.id;
    currentUserEmail = data.user.email;
    setStatus(syncingStatus());
    startSyncTimer();
    armRecoveryForStrands();
    void syncCycle('sign-in');
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, message: authErrorMessage(message, 'sign-in') };
  }
}

async function signUp(email: string, password: string): Promise<AuthResult> {
  setStatus({ state: 'signed-out' });
  storeSession(null);

  try {
    const data = await apiCall<AuthResponse>('/api/auth/signup', {
      method: 'POST',
      body: { email: email.trim(), password },
    });
    if (await accountSwitchDeclined(data.user.id, data.user.email)) {
      return {
        ok: false,
        message: 'Sign-up cancelled — the notes on this device stay local and were not uploaded.',
      };
    }
    storeSession({ token: data.token, userId: data.user.id, email: data.user.email });
    currentUserId = data.user.id;
    currentUserEmail = data.user.email;
    setStatus(syncingStatus());
    startSyncTimer();
    armRecoveryForStrands();
    void syncCycle('sign-up');
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, message: authErrorMessage(message, 'sign-up') };
  }
}

/**
 * Signs this device in with a pairing code instead of the password. The
 * claim endpoint answers the same session shape as sign-in, so the storage,
 * the guard, the status flip and the first sync cycle are the signIn path
 * verbatim — the only difference is the wire call and the copy on failure.
 */
async function pairSignIn(code: string): Promise<AuthResult> {
  setStatus({ state: 'signed-out' });
  storeSession(null);

  try {
    const data = await apiCall<AuthResponse>('/api/auth/pair/claim', {
      method: 'POST',
      body: { code },
    });
    if (await accountSwitchDeclined(data.user.id, data.user.email)) {
      return {
        ok: false,
        message: 'Linking cancelled — the notes on this device stay local and were not uploaded.',
      };
    }
    storeSession({ token: data.token, userId: data.user.id, email: data.user.email });
    currentUserId = data.user.id;
    currentUserEmail = data.user.email;
    setStatus(syncingStatus());
    startSyncTimer();
    armRecoveryForStrands();
    void syncCycle('pair-sign-in');
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, message: authErrorMessage(message, 'sign-in') };
  }
}

async function signOut(): Promise<void> {
  // Best effort: even if the API is unreachable, drop the local session.
  try {
    await apiCall('/api/auth/signout', { method: 'POST' });
  } catch {
    /* server unreachable or already signed out */
  }
  storeSession(null);
  handleSignedOut();
}

/** Records whose notes the device now holds — only after a full cycle
 *  completed, so an account that never actually synced never claims the
 *  device. */
function markAccountOwner(): void {
  if (!currentUserId) {
    return;
  }
  try {
    stateSet(ACCOUNT_OWNER_KEY, currentUserId);
  } catch {
    /* storage unavailable — the switch guard degrades to not asking */
  }
}

/**
 * The account-switch guard. The notes database is per-browser, not
 * per-account: signing into a second account here used to upload the
 * first account's notes to it in the very first cycle (the pull delivers
 * none of them, so step 3 of runSyncOnce sees "local-only rows" and ships
 * them all). The owner marker makes the switch visible — with real notes
 * on the device, the user explicitly chooses to merge them into the new
 * account or to keep them local (the sign-in then aborts and nothing is
 * uploaded; declining leaves every note exactly where it is).
 *
 * Returns true only when the user DECLINED the switch.
 */
async function accountSwitchDeclined(userId: string, email: string): Promise<boolean> {
  if (!manager) {
    return false;
  }
  let previousOwner: string | null;
  try {
    previousOwner = stateGet(ACCOUNT_OWNER_KEY);
  } catch {
    return false;
  }
  if (!previousOwner || previousOwner === userId) {
    return false;
  }
  const payload = manager.exportForSync();
  const notes =
    payload.tabs.filter((tab) => !isUntouchedWelcomeSeed(tab)).length +
    payload.trashed.filter((grave) => !grave.purged).length;
  if (notes === 0) {
    return false;
  }
  // Lazy like the toast below it: this module stays import-clean for
  // its tests, and the dialog only loads when a switch actually stands.
  const { confirmDialog } = await import('../ui/dialog');
  const proceed = await confirmDialog({
    title: 'Notes from another account are on this device',
    text:
      `${notes} ${notes === 1 ? 'note is' : 'notes are'} on this device under a different account. ` +
      `Continuing as ${email} uploads ${notes === 1 ? 'it' : 'them'} there — they merge into ` +
      'that account and appear on its other devices.',
    confirm: 'Upload and continue',
    cancel: 'Keep them local',
  });
  return !proceed;
}

// ---------------------------------------------------------------------------
// Local change ingestion
// ---------------------------------------------------------------------------

/**
 * True when the next cycle must PULL AND MERGE BEFORE pushing — the recovery
 * order for edits that outlived their session (see armRecoveryForStrands).
 * Cleared only after a pull's merge actually ran; a cycle that fails earlier
 * (offline) retries in the same mode.
 */
let recoverOnNextCycle = false;

/**
 * Arms the recover-first cycle for strands at every session start (boot
 * with a restored session, sign-in, sign-up).
 *
 * The bug this closes: the push queue and the dirty set were memory-only,
 * while the pull cursor lives in sessionStorage and SURVIVES a reload. Edit a
 * note, reload before the 1.2s push debounce fires, and the post-reload cycle
 * had an empty queue, an empty dirty set and a cursor that delivered nothing
 * for the note — so the edit was never pushed (step 3 only re-pushes
 * undelivered rows on position drift) and, when another device later edited
 * the same note, the merge saw a "clean" local losing to a higher seq and
 * silently overwrote the stranded words: no three-way merge, no conflict
 * park, no trash copy. Last keystrokes before a reload simply vanished.
 *
 * The durable half lives on the note records themselves (NoteTab.unpushed,
 * stamped by TabManager.persist in the same write as the content), so the
 * dirty state is exactly as crash-safe as the bytes it describes. The
 * ledger re-seeds from those flags at TabManager.init, and this hook arms
 * recoverOnNextCycle so the strand is reconciled against the remote truth
 * BEFORE it is pushed
 * (the server's upsert is unconditional for live-vs-live rows, so pushing a
 * stale strand first would clobber another device's newer words instead).
 */
function armRecoveryForStrands(): void {
  // The ledger's dirty set IS the queue now — nothing to re-seed. What
  // survives here is the TIMING rule: bytes that were already dirty
  // when the session started are strands (they predate this session's
  // first pull), so the cycle must reconcile against the remote truth
  // BEFORE it ships them (see runSyncOnce's recover handling).
  if (manager?.syncLedger.hasDirty()) {
    recoverOnNextCycle = true;
  }
}

function onLocalChange(_payload: TabsSyncPayload): void {
  if (!currentUserId) {
    return;
  }

  // Trash rides the same queue as edits: a trashed, restored or purged
  // note marks itself dirty in the ledger, and the ledger's dirty set IS
  // the push queue now — there is nothing to feed. The gate stays: a
  // persist with nothing dirty (and nothing awaiting retry) must not
  // wake the debounce.
  if (!manager?.syncLedger.hasDirty()) {
    return;
  }

  setStatus(signedInStatus('pending'));

  if (pushTimer) {
    clearTimeout(pushTimer);
  }
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void syncCycle('local-change');
  }, PUSH_DEBOUNCE_MS);
}

// ---------------------------------------------------------------------------
// Sync cycle — push pending, pull remote, merge, push the diff
// ---------------------------------------------------------------------------

async function syncCycle(_reason: string): Promise<void> {
  if (!manager || !currentUserId || !session) {
    return;
  }
  // The cycle's async tail (flush → GC) outlives this guard's narrowing —
  // capture the manager once and let the tail ask `?.` instead of `!`.
  const tabManager = manager;
  if (syncing) {
    syncQueued = true;
    return;
  }

  syncing = true;
  setStatus(syncingStatus());

  try {
    await runSyncOnce();
    lastSyncAt = Date.now();
    markAccountOwner();
    setStatus(signedInStatus(manager.syncLedger.hasDirty() ? 'pending' : 'idle'));
    // Attachments ride along after the cycle — never inside it, so a
    // multi-megabyte upload can never delay note sync. Fire-and-forget:
    // the flush reports its own failures to the console. The GC sweeps
    // after the flush on a CLEAN ledger only — judging references
    // against content that is still moving would be judging a lie — and
    // reads the live model's projection, never the boot snapshot.
    void flushAttachmentUploads()
      .then(() => {
        if (!tabManager.syncLedger.hasDirty()) {
          return sweepLocalAttachmentGarbage(async () => {
            const payload = tabManager.exportForSync();
            return [...payload.tabs, ...payload.trashed];
          });
        }
        return 0;
      })
      .catch((error) => {
        console.warn('[cloud] attachment gc failed', error);
      });
    // Music library + taste sync rides along independently so it never delays notes.
    void runMusicSyncCycle();
  } catch (error) {
    console.warn('[cloud] sync failed', error);

    if (error instanceof ApiError && error.statusCode === 401) {
      // Session was revoked elsewhere — stop syncing, keep local notes.
      storeSession(null);
      handleSignedOut();
      return;
    }

    setStatus({
      state: 'error',
      email: currentUserEmail ?? '',
      message: offlineMessage(error),
      retryable: true,
    });
  } finally {
    syncing = false;
    if (syncQueued) {
      syncQueued = false;
      scheduleSync(1_000);
    }
  }
}

/**
 * Step 1 of the cycle: push whatever is pending (a no-op with an empty
 * queue). Rows go out in body-capped batches (see batchRowsForPush) so one
 * oversized note can never hold the rest of the queue hostage — it fails
 * alone.
 */
async function pushPendingQueue(): Promise<void> {
  if (!manager || !manager.syncLedger.hasDirty()) {
    return;
  }
  const payload = manager.exportForSync();
  const rows: NoteRow[] = [];
  const byId = new Map(payload.tabs.map((tab, index) => [tab.id, { tab, index }]));
  const trashById = new Map(payload.trashed.map((grave) => [grave.id, grave]));

  manager.syncLedger.dirtyIds().forEach((id) => {
    const live = byId.get(id);
    if (live) {
      rows.push(tabToRow(live.tab, live.index));
      return;
    }
    const grave = trashById.get(id);
    if (grave) {
      rows.push(trashToRow(grave));
    }
    // Neither: a purged placeholder already retired, or a merged-away
    // id — nothing to build, and the id leaves the queue below only if
    // the server ever saw it; otherwise it stays queued harmlessly.
  });
  // The generation of each row's bytes AT THE SNAPSHOT. The confirmation
  // below hands it back: an id typed on while the PUT was in flight is a
  // newer generation and stays queued (markDirty alone could not say so
  // — the id was already dirty, and confirming by id used to mark the
  // newer bytes clean).
  const snapshotLedger = manager.syncLedger;
  const shipped = new Map(rows.map((row) => [row.id, snapshotLedger.generationOf(row.id)]));

  const pushed: string[] = [];
  // Rows the push answers named with their stamped seq — the adoption
  // set for manager.adoptPushedRows (seq + merge base, no pull needed).
  const adopted: Array<{ id: string; seq: number; content: string; name: string | null }> = [];

  // Rows the server would refuse on size never leave the device — but
  // they stay queued (a stuck id costs one stringify per cycle and ships
  // the moment the note is trimmed under the cap), the rest of the queue
  // flows on without them, and the failure stops being silent: the
  // status carries the reason until the note shrinks or goes.
  const { shippable, stuckNames } = partitionRowsForPush(rows);
  syncWarning = sizeWarningFor(stuckNames);

  try {
    const batchById = new Map(shippable.map((row) => [row.id, row]));
    for (const batch of batchRowsForPush(shippable)) {
      const answer = await apiCall<NotesPutAnswer>('/api/notes', {
        method: 'PUT',
        body: { v: 2, rows: batch },
      });
      // The pre-trash shape answers no per-row truth: the batch left the
      // device, the pull echo settles the rest (the fingerprint
      // fallback). A stamping server names every row with what the
      // server now holds — and a write the server REFUSED (its recency
      // guard: stale live bytes, an over-tied resurrection) answers the
      // newer row that stayed, not the stamps we sent. Those rows are
      // NOT confirmed: they stay dirty, so this cycle's pull hands them
      // to the three-way merge instead of letting a stale echo silently
      // revert a confirmed newer version on its next arrival.
      const stamped = answer && 'rows' in answer ? answer.rows : null;
      if (stamped === null) {
        // The fingerprint fallback's only evidence is the batch itself.
        rememberEchoes(batch);
        batch.forEach((row) => pushed.push(row.id));
        continue;
      }
      for (const landed of stamped) {
        const sent = batchById.get(landed.id);
        if (sent === undefined) {
          continue;
        }
        // The refusal tell: a write that landed answers the stamps it
        // sent — they became the row; anything else is the row that
        // stayed (refused, or raced past by a newer writer between the
        // write and the read-back — both mean "not ours anymore").
        const landedHere =
          landed.updated_at === sent.updated_at && landed.deleted === !!sent.deleted;
        if (!landedHere) {
          // A REFUSED write's fingerprint must not enter the echo map:
          // the server does not hold those bytes, and the next pull of
          // the row that stayed used to miss the echo match, fall into
          // arbitration, and adopt stale bytes over typing that followed
          // the refused push — the words then existed nowhere.
          continue;
        }
        rememberEchoes([sent]);
        pushed.push(landed.id);
        // The stamped answer: each pushed note learns its seq AND pins
        // its merge base without waiting for the pull echo. The answer
        // carries no bytes — the base is what WE sent, read the same
        // way the server read it (either key).
        if (landed.seq > 0) {
          adopted.push({
            id: landed.id,
            seq: landed.seq,
            content: wireRowContent(sent),
            name: sent.name ?? null,
          });
        }
      }
    }
  } finally {
    // Whatever reached the server is no longer pending: on the happy
    // path the whole queue drains; when one batch fails, the notes that
    // made it out still count as pushed and stop re-announcing on every
    // future persist. The ids the server never saw stay queued for the
    // next cycle — nothing is dropped.
    // One call cleans the ledger (the queue and the dirty set are the
    // same structure now) and retires the durable unpushed flags in the
    // same persist.
    manager.confirmPushed(pushed, shipped);
    if (adopted.length > 0) {
      manager.adoptPushedRows(adopted);
    }
  }
}

async function runSyncOnce(): Promise<void> {
  if (!manager || !currentUserId || !session) {
    return;
  }

  const userId = currentUserId;

  // An empty queue means nothing is stuck: clear any size warning that
  // no longer has a note behind it (the oversized note was shortened, or
  // its tab — now a small tombstone — finally left the device).
  if (!manager.syncLedger.hasDirty()) {
    syncWarning = null;
  }

  // 1. Push whatever is pending — UNLESS this cycle is recovering edits
  //    that outlived a reload (armRecoveryForStrands). The server's upsert
  //    takes live rows unconditionally, so a strand pushed before the pull
  //    could clobber a newer remote edit with stale bytes; the merge must
  //    see the remote truth first, and the strand ships afterwards with
  //    whatever the merge left standing (merged, parked or untouched).
  const recover = recoverOnNextCycle;
  if (!recover) {
    await pushPendingQueue();
  }

  // 2. Pull (v2: only what changed past the stored cursor; v1 servers
  //    answer the full list and no cursor — the merge falls back to the
  //    client clock and the cursor never advances).
  const pull = await pullNotes(userId);
  const remoteRows = pull.rows.map((row) => ({ ...row, deleted: !!row.deleted }));

  // Capture the live editor into the model BEFORE building the merge
  // payload. Without this, up to ~700ms of debounce lag (Milkdown ~200ms
  // + the app's 500ms input debounce) can sit in the DOM while the merge
  // arbitrates a stale capture — keystrokes that were never in `payload`
  // can neither win the merge nor seed a conflicted copy, so they would
  // simply vanish when the winner repaints the editor.
  manager.saveActiveFromEditor();

  const payload = manager.exportForSync();
  const merge = mergeRemote(remoteRows, payload, {
    order: pull.order,
    ownEchoes: manager.syncLedger.echoMap(),
  });

  // The pull's merge has run — recovery mode has served its purpose. A
  // failure above (offline pull, merge throw) keeps the flag armed so the
  // retry reconciles in the same order.
  recoverOnNextCycle = false;

  if (merge.mintedIds.length > 0) {
    // Words a re-park displaced, minted as new notes. Queued BEFORE the
    // merge applies, so the persist inside it stamps the durable unpushed
    // flag in the same write as the bytes — a reload before the push keeps
    // them — and the diff push below ships them this cycle.
    for (const id of merge.mintedIds) {
      manager.syncLedger.markDirty(id);
    }
  }
  if (merge.changed) {
    manager.applyExternalMerge(merge.tabs, merge.mergedIds);
  }
  if (merge.trashChanged) {
    manager.applyExternalTrash(merge.trashed);
  }
  // Trash rows a stale live row tried to un-delete: re-assert the delete
  // right now, so the other window's next pull cannot win by accident.
  if (merge.reassertTrashIds.length > 0) {
    const trashById = new Map(merge.trashed.map((grave) => [grave.id, grave]));
    const reassertRows = merge.reassertTrashIds
      .map((id) => trashById.get(id))
      .filter((grave): grave is TrashedNote => !!grave)
      .map(trashToRow);
    const { shippable: reassertShippable } = partitionRowsForPush(reassertRows);
    for (const batch of batchRowsForPush(reassertShippable)) {
      rememberEchoes(batch);
      await apiCall('/api/notes', { method: 'PUT', body: { v: 2, rows: batch } });
    }
  }
  // A dropped seed may sit in the push queue (its boot-time creation
  // persisted → dirty → queued). Its tab is gone from the model and
  // it never reached the server, so nothing will ever confirm it — a
  // queued id with no tab behind it would keep the status pegged
  // at "pending" forever. Take it out.
  manager.syncLedger.drop(merge.droppedSeedIds);
  // NOW the cursor may advance: the pulled rows are merged and the
  // persist has been issued. A throw above leaves the cursor where it
  // was, so the next cycle re-pulls instead of skipping.
  if (pull.v2 && typeof pull.cursor === 'number') {
    storeCursor(userId, pull.cursor);
  }

  if (merge.conflicts.length > 0) {
    // A rescue the user never sees is half a rescue. One conflict says
    // which note kept both versions; several summarize instead of stacking
    // full sentences into a toast nobody can read in 2.2s. The toast is
    // loaded lazily so this module stays import-clean for its tests.
    const message =
      merge.conflicts.length === 1
        ? `${merge.conflicts[0]}.`
        : `${merge.conflicts.length} notes were changed on two devices — both versions of each were kept.`;
    void import('../ui/toast')
      .then(({ showToast }) => {
        showToast(message);
      })
      .catch(() => {
        /* the merge itself already succeeded — a lost toast is cosmetic */
      });
  }

  // The recovery cycle's postponed push: the merge has now seen every
  // remote row newer than the cursor, so whatever the strand notes look
  // like here is safe to ship (merged words, the winner's bytes after a
  // park, or the untouched strand when nothing newer arrived).
  if (recover) {
    await pushPendingQueue();
  }

  // 3. Push anything the pull revealed as missing or newer locally. Under
  //    v2, rows outside the changed set are known-unchanged (their seq sits
  //    at or below the cursor): they are only pushed for position drift, so
  //    an untouched account stops re-publishing its whole list every cycle.
  //    Trash never lands here — a trash row only ever rides the
  //    push queue (one the pull didn't deliver is unchanged-and-
  //    known; a pending one left in step 1).
  const diffRows: NoteRow[] = [];
  const remoteById = new Map(remoteRows.map((row) => [row.id, row]));
  const positionOf = pull.order
    ? new Map(pull.order.map((id, index) => [id, index] as const))
    : null;
  const mergedExport = manager.exportForSync();
  const mergedTabs = mergedExport.tabs;
  // The dirty set as it stands NOW, after the merge and any push
  // confirmation — the safety net for a note that is dirty but was never
  // queued (edits made while signed out, a queue cleared by a sign-out
  // round trip). An undelivered row the model still calls dirty is a
  // strand by definition: its bytes differ from what the cloud last
  // agreed to, and nothing else in this cycle will ship them.
  const dirtyNow = new Set(mergedExport.dirty);

  // A queued id with neither a tab nor a grave behind it can never
  // produce a row, and nothing outside this cycle will ever confirm it —
  // left alone it pegs the status at "pending" forever (the dropped-seed
  // eviction above covers the seed flavor; merged-away locals and
  // retention-swept graves are the rest).
  const modelIds = new Set<string>([
    ...mergedTabs.map((tab) => tab.id),
    ...mergedExport.trashed.map((grave) => grave.id),
  ]);
  const ledger = manager.syncLedger;
  ledger.dirtyIds().forEach((id) => {
    if (!modelIds.has(id)) {
      ledger.drop([id]);
    }
  });

  // A local-only row that can never ship (over the body cap — it stays
  // queued until it shrinks) still sits in the strip and shifts every
  // note after it by one place. The drift test used to read that shift as
  // a position drift and re-push all of them on EVERY cycle: each push
  // consumed a server seq, and every other device pulled, merged,
  // persisted and re-rendered every 30 seconds for nothing. The server
  // can never hold the stuck row, so its place is not counted.
  const unplaceableBefore = new Map<string, number>();
  let unplaceable = 0;
  for (const tab of mergedTabs) {
    unplaceableBefore.set(tab.id, unplaceable);
    if (
      remoteById.get(tab.id) === undefined &&
      positionOf?.get(tab.id) === undefined &&
      rowUnsyncable(tabToRow(tab, 0))
    ) {
      unplaceable += 1;
    }
  }

  mergedTabs.forEach((tab, index) => {
    const place = index - (unplaceableBefore.get(tab.id) ?? 0);
    const remote = remoteById.get(tab.id);
    // The remote place of an unchanged row: the pulled row's position
    // (v1) or the order array's index (v2 — unchanged rows are not in the
    // changed set but their place still matters).
    const remotePosition = remote ? remote.position : (positionOf?.get(tab.id) ?? null);
    if (!remote) {
      // A row the pull did not deliver: under v2 that means unchanged
      // since the cursor, or brand-new to the server.
      if (remotePosition === null) {
        // Brand-new: the first upload of a local-only note.
        diffRows.push(tabToRow(tab, index));
        return;
      }
      // Held by the server but not delivered this cycle. Its bytes here
      // are whatever the last merge left, and the server's row may have
      // moved on without this device seeing it; pushing those bytes for
      // POSITION alone is how an older version landed over a newer row
      // inside the server's receive-skew band (the simulator's MONOTONE
      // finding: the push carried the tab's older updatedAt and the
      // clock guard let it through). A position drift of an unchanged
      // row is not worth that: it resolves when the row is next
      // delivered (the merge adopts it, and the drift push below then
      // carries the server's own bytes), and the queue ships any edit —
      // the dirty safety net below rides the lineage stamp, never the
      // clock alone.
      if (dirtyNow.has(tab.id)) {
        diffRows.push(tabToRow(tab, index));
      }
      return;
    }
    // After the merge kept the local version, its updatedAt is the newer
    // one; equal clocks mean nothing changed — no churn.
    if (remote.updated_at < tab.updatedAt || remotePosition !== place) {
      diffRows.push(tabToRow(tab, index));
    }
  });

  if (diffRows.length > 0) {
    // The same gate as step 1: oversized rows never leave the device
    // (they would 400 the whole body — one big note used to wedge EVERY
    // first sync and every re-push cycle), and the rest ship in
    // body-capped batches.
    const { shippable: shippableDiff, stuckNames: stuckDiffNames } = partitionRowsForPush(diffRows);
    const diffWarning = sizeWarningFor(stuckDiffNames);
    if (diffWarning) {
      // Fold into step 1's copy when both found stuck rows.
      syncWarning = syncWarning ? `${syncWarning} ${diffWarning}` : diffWarning;
    }
    for (const batch of batchRowsForPush(shippableDiff)) {
      // A diff row (a position move, a re-publication of bytes the merge
      // just kept) CONSUMES a server seq like any write — and the tab must
      // adopt that stamped answer, or its lineage lags the row it created:
      // the next edit from this device carries a base_seq below the
      // incumbent its own re-push bumped, the server (rightly) refuses the
      // edit as built-from-stale, and the note's words go through the
      // merge for nothing. Same landedHere tell as step 1.
      const answer = await apiCall<NotesPutAnswer>('/api/notes', {
        method: 'PUT',
        body: { v: 2, rows: batch },
      });
      const stamped = answer && 'rows' in answer ? answer.rows : null;
      if (stamped === null) {
        rememberEchoes(batch);
        continue;
      }
      const batchById = new Map(batch.map((row) => [row.id, row]));
      const adoptedDiff: Array<{
        id: string;
        seq: number;
        content: string;
        name: string | null;
      }> = [];
      for (const landed of stamped) {
        const sent = batchById.get(landed.id);
        if (sent === undefined) {
          continue;
        }
        const landedHere =
          landed.updated_at === sent.updated_at && landed.deleted === !!sent.deleted;
        if (!landedHere) {
          continue; // the row that stayed — never ours, never an echo
        }
        rememberEchoes([sent]);
        if (landed.seq > 0) {
          adoptedDiff.push({
            id: landed.id,
            seq: landed.seq,
            content: wireRowContent(sent),
            name: sent.name ?? null,
          });
        }
      }
      if (adoptedDiff.length > 0) {
        manager.adoptPushedRows(adoptedDiff);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// The v2 pull
// ---------------------------------------------------------------------------

/**
 * The pull cursor is per-WINDOW, never per-account.
 *
 * Two same-origin windows (a browser tab plus the app open again, or two
 * tabs) share the account, the session token and the notes database — but
 * each window's in-memory tab model is its own. The cursor used to live in
 * the shared kv store, so one window's pull advanced it for everyone: the
 * other window's next pull delivered nothing new, and it never learned a
 * tab had been closed elsewhere. The blind window kept the closed note in
 * its model and re-published it live every cycle ("this tab is missing
 * from the pull, it must be new to the server"), un-deleting it in the
 * cloud — and the device that closed the note watched it reopen, over and
 * over. sessionStorage gives every window its own cursor: each pulls its
 * own deltas, each sees every tombstone, and a fresh window (empty
 * storage) re-pulls everything and self-heals. When sessionStorage is
 * unavailable the cursor reads 0 — a full pull every cycle, which is the
 * v1 behaviour and always correct, just heavier.
 */
function cursorKey(userId: string): string {
  return `padifySyncCursor:${userId}`;
}

/** The stored pull cursor for a user — 0 means “deliver everything”. */
function loadCursor(userId: string): number {
  try {
    const raw = sessionStorage.getItem(cursorKey(userId));
    const parsed = typeof raw === 'string' ? Number(raw) : NaN;
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  } catch {
    return 0;
  }
}

function storeCursor(userId: string, cursor: number): void {
  // The pre-per-window key in the shared kv store is dead weight now —
  // nothing reads it. Drop it once, opportunistically, on the first store.
  if (stateGet(cursorKey(userId)) !== null) {
    stateRemove(cursorKey(userId));
  }
  try {
    if (cursor > 0) {
      sessionStorage.setItem(cursorKey(userId), String(cursor));
    } else {
      sessionStorage.removeItem(cursorKey(userId));
    }
  } catch {
    /* storage unavailable — the next cycle pulls everything again */
  }
}

/**
 * Pulls the remote rows. A v2 server answers with only what changed past
 * the stored cursor (plus the full order and the next cursor); a v1
 * server ignores the version marker and answers the full list — the
 * result is marked v2: false, the merge falls back to client clocks, and
 * the stored cursor never advances past data a v1 server cannot key.
 */
async function pullNotes(userId: string): Promise<PullResult> {
  const cursor = loadCursor(userId);
  const data = await apiCall<{
    v?: number;
    rows?: NoteRow[];
    order?: string[];
    cursor?: number;
  }>(`/api/notes?v=2&cursor=${cursor}`);

  if (data.v === 2) {
    const nextCursor = typeof data.cursor === 'number' && data.cursor > 0 ? data.cursor : cursor;
    // The caller stores the cursor ONLY after the merge it feeds has
    // been applied: persisting it here (a synchronous localStorage
    // write) used to outrun the merged tabs' async IndexedDB write, so a
    // crash or a merge exception in between skipped the pulled rows
    // forever — the device kept a stale copy that later overwrote the
    // server's newer words.
    return {
      v2: true,
      rows: (data.rows ?? []).map((row) => ({ ...row, deleted: !!row.deleted })),
      order: data.order,
      cursor: nextCursor,
    };
  }

  return {
    v2: false,
    rows: (data.rows ?? []).map((row) => ({ ...row, deleted: !!row.deleted })),
  };
}

interface MergeResult {
  tabs: StoredNoteTab[];
  changed: boolean;
  /**
   * One sentence per rescued divergence this merge, phrased for the toast.
   * Empty when no version needed rescuing.
   */
  conflicts: string[];
  /**
   * The merged trash list — authoritative only when `trashChanged` is true
   * (the caller then applies it through applyExternalTrash).
   */
  trashed: TrashedNote[];
  trashChanged: boolean;
  /**
   * Notes this merge auto-merged (both devices' words in one version) —
   * the caller repaints them even under the typist's caret, because the
   * editor's pre-merge bytes would overwrite half the merge otherwise.
   */
  mergedIds: string[];
  /**
   * Notes this merge MINTED: the earlier parked words a re-park displaced
   * when the note had moved past them. New ids the cloud has never seen —
   * the caller queues them dirty so the durable unpushed flag and the next
   * push both carry them.
   */
  mintedIds: string[];
  /**
   * Trashed ids whose delete must be RE-asserted against a stale live row
   * that arrived this pull (see the trash guard in mergeRemote). The
   * caller pushes these trash rows right after the merge — the old
   * step-3 tombstone block, narrowed to exactly the rows that need it.
   */
  reassertTrashIds: string[];
  /**
   * Local untouched welcome-seed tabs this merge dropped (see
   * dropSeedTwins). The caller must drop them from the sync ledger — a
   * queued id whose tab and trash entry are both gone would keep the
   * status pegged at "pending" forever.
   */
  droppedSeedIds: string[];
}

/**
 * What this device pushed most recently for a note: the exact bytes it
 * sent, keyed by note id. The server stamps every write with a fresh seq
 * and says nothing back, so the pull delivers the device's OWN writes
 * again — indistinguishable from another device's work by seq alone. The
 * fingerprint (content + the updated_at the device sent) is what tells
 * them apart: a row matching it is an echo, and an echo must never
 * outrank the typing that came after it.
 */
interface OwnEcho {
  content: string;
  updatedAt: number;
}

/** One fingerprint per note id — the latest push wins. */
export type OwnEchoMap = Map<string, OwnEcho>;

/**
 * The brand-new-install tab, byte for byte — BOTH flavors the boot ever
 * minted. The legacy flavor is the prose welcome note older builds
 * seeded (nothing mints it now, and the boot sweep retires pristine
 * local copies — #170 — but the marker stays as a PULLED-row defense:
 * an old build's push can still deliver one); the current flavor is the
 * blank page (the prose left — a fresh install starts on an empty note).
 * Either way: never renamed (name null — the title derives from the
 * content), still the default note type, and untouched — a rename, a
 * single keystroke, a type switch breaks one of the three and the note
 * is theirs forever. Only the pristine boilerplate qualifies for the
 * seed-twin drop in mergeRemote — where the blank flavor answers one
 * more question (see the drop site): bytes prove the legacy flavor
 * untouched; the blank flavor borrows the merge's dirty set for the same
 * proof.
 */
function isUntouchedWelcomeSeed(tab: StoredNoteTab): boolean {
  if (tab.name !== null || (tab.noteType ?? DEFAULT_NOTE_TYPE) !== DEFAULT_NOTE_TYPE) {
    return false;
  }
  return isLegacyWelcomeHtml(tab.content) || tab.content === '';
}

/**
 * Last-write-wins merge of remote rows into the local tab list.
 *
 * Sync v2 orders by the server's sequence: a row that carries one wins
 * against a local row that carries one by seq alone (client clocks only
 * ever arbitrate rows that never did — v1 servers, rows a stamping build
 * never wrote). A local row without a seq adopts a matching remote row
 * wholesale (identical content, the seq gained — the rollout path for
 * pre-upgrade installs); differing content without a local seq still
 * falls to the clock. Tombstones lose to newer local edits: a note edited
 * here AFTER it was closed elsewhere stays, and the cycle's step 3
 * re-pushes it — the edit resurrects the note instead of the delete
 * burying the edit.
 *
 * Own echoes come first, though. The row this device itself pushed comes
 * back in the next pull carrying a seq NEWER than the local tab's — the
 * server stamps writes, the push response does not say with what. A row
 * whose fingerprint matches what this device sent IS that push: identical
 * content adopts (the seq gained), content the typist moved past only
 * advances the local tab's syncSeq — it never wins the row, never reverts
 * the editor, and never mints a conflicted copy. Without this, every
 * typing burst that crossed a sync cycle minted one: the echo's fresh seq
 * beat the stale one, the dirty local "lost" to its own words, and the
 * strip filled with conflicted copies while a single person was typing.
 *
 * One exception to "the cloud's notes always join the strip": the
 * untouched welcome seed. Every fresh browser boots with one (see
 * TabManager.init), and signing in from that browser used to UPLOAD it —
 * a populated account gained a byte-identical "Welcome!" twin per device,
 * each twin its own note id, which broke everything keyed by note id
 * (the share panel's one-active-link-per-note match, for one). When the
 * pull delivers a live account, a seed this device never typed in and
 * the pull never delivered is boilerplate, not user data — it is dropped
 * locally instead of pushed (dropSeedTwins below).
 *
 * Nothing else is ever silently discarded. When the winner would
 * overwrite words the cloud never confirmed, the loser becomes a
 * conflicted copy — a fresh tab with its own id that rides the next push,
 * so BOTH versions exist everywhere. Three shapes trigger this: a dirty
 * local tab losing an edit race with ANOTHER device's row, a dirty local
 * tab losing to a tombstone (the delete still removes the note — the copy
 * keeps the unconfirmed words), and the equal-seq twin the old read-max
 * race could stamp onto two different versions (a clean local meeting its
 * twin lets the remote take the row and keeps the local words in a copy;
 * a dirty local edited FROM that version and simply wins).
 */
export function mergeRemote(
  remoteRows: NoteRow[],
  payload: TabsSyncPayload,
  options: { order?: string[]; ownEchoes?: OwnEchoMap } = {},
): MergeResult {
  const tabs: StoredNoteTab[] = payload.tabs.map((tab) => ({ ...tab }));
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  // The local trash, by id — restorable rows the retention clock still owns.
  const trashById = new Map(payload.trashed.map((entry) => [entry.id, { ...entry }]));
  const trashed = [...trashById.values()];
  const freshRemote: StoredNoteTab[] = [];
  const conflicts: string[] = [];
  const dirty = new Set(payload.dirty);
  const droppedSeedIds: string[] = [];
  const reassertTrashIds: string[] = [];
  const mergedIds: string[] = [];
  // Notes this merge minted for words a re-park would have dropped — the
  // caller queues them for the next push (they are new ids the cloud has
  // never seen; a reload before that push must not lose them).
  const mintedIds: string[] = [];
  let touched = false;
  let trashTouched = false;

  /** Drops an id from the merged trash (a restore or a sweeper ate it). */
  const dropTrash = (id: string): void => {
    if (trashById.delete(id)) {
      const index = trashed.findIndex((entry) => entry.id === id);
      if (index >= 0) {
        trashed.splice(index, 1);
      }
      trashTouched = true;
    }
  };

  /** Adds or replaces a trash entry (another device's delete arriving). */
  const putTrash = (entry: TrashedNote): void => {
    if (trashById.has(entry.id)) {
      dropTrash(entry.id);
    }
    trashed.push(entry);
    trashById.set(entry.id, entry);
    trashTouched = true;
  };

  /** The local row wins the delete: newer by seq when both carry one,
   *  by clock otherwise. Equal seqs mean the delete replaced the very
   *  version this row edited from — an unpushed edit never saw it, so the
   *  clock arbitrates exactly as in v1 (later local edit survives, an
   *  identical copy goes with the delete). */
  const localSurvivesDelete = (local: StoredNoteTab, row: NoteRow): boolean => {
    if (row.seq && local.syncSeq) {
      if (local.syncSeq !== row.seq) {
        return local.syncSeq > row.seq;
      }
    }
    return local.updatedAt > row.updated_at;
  };

  /** Whether a remote row's (name, content) differs from the local tab's —
   *  the "did anything actually change" test behind every edit arbitration. */
  const differsFromRow = (local: StoredNoteTab, row: NoteRow): boolean =>
    wireRowContent(row) !== local.content || row.name !== local.name;

  /** The remote row wins the edit: by seq when both carry one, by clock
   *  otherwise. A local row without a seq takes an identical remote row
   *  wholesale (adoption) and a differing one only on the clock. An equal
   *  seq with differing content is the read-max race's artifact — two
   *  versions, one number: a clean local defers to the row (its words
   *  leave a copy behind), a dirty local is the newer branch and keeps
   *  the note. */
  const remoteWinsEdit = (local: StoredNoteTab, row: NoteRow, localDirty: boolean): boolean => {
    const differs = differsFromRow(local, row);
    if (row.seq && local.syncSeq) {
      if (row.seq === local.syncSeq) {
        return !localDirty && differs;
      }
      return row.seq > local.syncSeq && differs;
    }
    if (row.seq && !local.syncSeq) {
      if (!differs) {
        return true; // adoption: identical content, the seq gained
      }
      return row.updated_at > local.updatedAt;
    }
    return row.updated_at > local.updatedAt && differs;
  };

  /** True when the row carries the same seq as the local tab's last sync
   *  — the fingerprint of the race this merge now has to heal. */
  const tieRaced = (local: StoredNoteTab, row: NoteRow): boolean =>
    !!row.seq && !!local.syncSeq && row.seq === local.syncSeq;

  /**
   * Words worth keeping — read the way the wire reads emptiness
   * (shared/wire.ts shareContentIsEmpty): html kinds strip tags, the
   * structured kinds read their payload array, every other kind reads
   * its raw text. One reading for the share button and the merge: a
   * note the one refuses to share for being blank is one the other may
   * let go quietly, and a note the one would share is never discarded.
   */
  const hasWords = (content: string, noteType?: string): boolean =>
    !shareContentIsEmpty(noteType ?? null, content);

  /** The suffix of a minted note — a parked version a re-park displaced. */
  const MINTED_COPY_SUFFIX = ' (conflicted copy)';

  /**
   * A parked version that a re-park would drop becomes a note of its own —
   * the last stop before the words exist nowhere. It rides the tail of the
   * merged list (no position churn for the notes before it) and the next
   * push ships it as a new note; never a conflict record on it (the words
   * are its whole content, nothing is contested).
   */
  const mintLostVersion = (
    mine: { name: string | null; content: string },
    source: StoredNoteTab,
  ): void => {
    const title = (mine.name ?? source.name ?? '').trim() || 'A note';
    const copy: StoredNoteTab = {
      id: createTabId(),
      name: `${title.slice(0, MAX_NOTE_NAME_CHARS - MINTED_COPY_SUFFIX.length)}${MINTED_COPY_SUFFIX}`,
      content: mine.content,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      noteType: source.noteType,
      ...(source.colorTheme ? { colorTheme: source.colorTheme } : {}),
    };
    tabs.push(copy);
    mintedIds.push(copy.id);
    touched = true;
  };

  /**
   * Parks a losing version on its own note — the successor of the minted
   * "conflicted copy" twin. The remote row takes the canonical note (the
   * words it holds are everywhere already); THIS device's unpushed words
   * wait in the note's conflict record, badged in the strip until the
   * review sheet resolves them (keep mine / keep theirs / keep both as an
   * explicit copy). A record already parked on the note KEEPS ITS mine —
   * those are the original lost words — and only refreshes theirs to the
   * row that just won; nothing multiplies, nothing stacks names. One
   * exception, the re-park rule below: when the note has moved past the
   * row its record adopted (the user typed on it), the newer words are
   * the ones about to be lost and take the record, and the earlier mine
   * is minted as a note instead of being dropped.
   */
  const parkLosingVersion = (local: StoredNoteTab, row: NoteRow): void => {
    const prior = local.conflict;
    const current = { name: local.name, content: local.content };
    // Words typed (or auto-merged) on the note AFTER an earlier park: the
    // record on it describes the bytes it held when THAT row was lost, and
    // the note has moved since — through the row it adopted then. Those
    // newer words are about to be overwritten and exist nowhere else, so
    // they are the record's mine now; the earlier mine, which the new
    // record would otherwise drop, becomes a note of its own below. (The
    // old path kept the ORIGINAL mine here and the words typed after the
    // first park vanished — nowhere, on any device.)
    const movedPastPriorRow = prior !== undefined && current.content !== prior.theirs.content;
    const mine = prior && !movedPastPriorRow ? prior.mine : current;
    if (prior && movedPastPriorRow && hasWords(prior.mine.content, local.noteType)) {
      mintLostVersion(prior.mine, local);
    }
    const theirs = {
      name: row.name,
      content: wireRowContent(row),
      updatedAt: row.updated_at,
    };
    const existing = local.conflict;
    if (
      existing &&
      existing.mine.content === mine.content &&
      existing.mine.name === mine.name &&
      existing.theirs.content === theirs.content &&
      existing.theirs.name === theirs.name &&
      existing.theirs.updatedAt === theirs.updatedAt
    ) {
      // An identical park (the capture raced the persist, the row was
      // redelivered) is pure churn — the record stands as it is.
      return;
    }
    local.conflict = {
      kind: 'edit',
      detectedAt: Date.now(),
      mine,
      theirs,
    };
  };

  remoteRows.forEach((row) => {
    if (row.deleted) {
      const local = byId.get(row.id);
      const grave = trashById.get(row.id);
      // The trash stamp this row carries — deleted_at on trash-aware rows,
      // the delete's own clock on pre-trash tombstones.
      const stamp = row.deleted_at && row.deleted_at > 0 ? row.deleted_at : row.updated_at;

      if (local && localSurvivesDelete(local, row)) {
        // The local edit is newer than the remote delete. The note stays
        // exactly as it is (changed: false), and step 3 of the cycle sees
        // remote.updated_at < tab.updatedAt and re-pushes it — deleted=false
        // — so the note returns on every device. A delete may remove a
        // note; it may not bury a newer edit.
        return;
      }

      if (stamp <= Date.now() - TRASH_RETENTION_MS) {
        // A sweeper row (delete-forever, backdated past retention) or an
        // expired trash: it never joins any model. A note this device
        // still held — live or trashed — is retired on the spot; the
        // retention clock has already run out on it everywhere.
        if (local) {
          // …but not before its UNSYNCED words are rescued. The
          // delete-forever was another device's decision made without
          // these bytes; a dirty local with words here used to vanish
          // with the note (the live-delete path below parks the same
          // bytes in the trash). They become a note of their own, minted
          // and queued for the next push; the original retires as before.
          if (dirty.has(row.id) && hasWords(local.content, local.noteType)) {
            mintLostVersion({ name: local.name, content: local.content }, local);
          }
          byId.delete(row.id);
          const index = tabs.findIndex((tab) => tab.id === row.id);
          if (index >= 0) {
            tabs.splice(index, 1);
          }
          touched = true;
        }
        if (grave) {
          dropTrash(row.id);
        }
        return;
      }

      if (local) {
        // The delete takes the note; the trash keeps its words. A dirty
        // local's unpushed edits ride along in the trashed entry — the
        // trash IS the rescue now, restorable for the retention window
        // (the pre-trash flow minted a "copy (deleted elsewhere)" note for
        // exactly these bytes).
        const words = hasWords(local.content, local.noteType) ? local.content : wireRowContent(row);
        const hadUnsyncedWords = dirty.has(local.id) && hasWords(local.content, local.noteType);
        byId.delete(row.id);
        const index = tabs.findIndex((tab) => tab.id === row.id);
        if (index >= 0) {
          tabs.splice(index, 1);
        }
        putTrash({
          id: row.id,
          name: local.name ?? row.name,
          content: words,
          createdAt: local.createdAt,
          updatedAt: row.updated_at,
          noteType: normalizeNoteType(row.note_type) ?? local.noteType,
          colorTheme: local.colorTheme,
          syncSeq: row.seq && row.seq > 0 ? row.seq : local.syncSeq,
          deletedAt: stamp,
        });
        touched = true;
        if (hadUnsyncedWords) {
          conflicts.push(
            `"${local.name ?? 'This note'}" was deleted on another device — its unsynced changes are kept in the trash`,
          );
        }
        return;
      }

      if (grave) {
        // Already trashed here. A purged placeholder's own sweeper echo
        // changes nothing. Otherwise the question is which row is newer:
        // the server sequence is the order no device clock can skew, so a
        // higher sequence wins whatever the stamps say (the other device
        // edited offline before it saw the delete, pushed its trash row
        // later, and its clock may still run behind this one's); only when
        // neither side carries a sequence do the client clocks stand in,
        // as they always did. A newer trash-aware row brings its WORDS
        // too — the grave kept the bytes this device had, and a restore
        // here must bring back the newest ones. A pre-trash tombstone (no
        // deleted_at) carries no bytes: it refreshes the stamp only.
        if (grave.purged) {
          return;
        }
        const graveSeq = typeof grave.syncSeq === 'number' && grave.syncSeq > 0 ? grave.syncSeq : 0;
        const rowSeq = typeof row.seq === 'number' && row.seq > 0 ? row.seq : 0;
        const newer =
          graveSeq > 0 || rowSeq > 0 ? rowSeq > graveSeq : row.updated_at > grave.updatedAt;
        if (!newer) {
          return;
        }
        const carriesBytes = typeof row.deleted_at === 'number' && row.deleted_at > 0;
        putTrash({
          ...grave,
          ...(carriesBytes ? { name: row.name, content: wireRowContent(row) } : null),
          ...(rowSeq > 0 ? { syncSeq: rowSeq } : null),
          updatedAt: row.updated_at,
          deletedAt: stamp,
        });
        return;
      }

      // Fresh trash from another device — restorable for its remaining
      // window. Pre-trash tombstones (no deleted_at) arrive with empty
      // content and read as they are: deleted, gone, nothing to show.
      putTrash({
        id: row.id,
        name: row.name,
        content: wireRowContent(row),
        createdAt: typeof row.created_at === 'number' ? row.created_at : Date.now(),
        updatedAt: typeof row.updated_at === 'number' ? row.updated_at : Date.now(),
        noteType: normalizeNoteType(row.note_type),
        syncSeq: row.seq && row.seq > 0 ? row.seq : undefined,
        deletedAt: stamp,
      });
      return;
    }

    const local = byId.get(row.id);
    if (!local) {
      const grave = trashById.get(row.id);
      // An echo of this device's own push, arriving for a note the model
      // no longer holds as live: the tab was trashed here after the push,
      // or an earlier row of this very pull (a trash row) took it. Our own
      // bytes are never a reason to reopen a note we no longer have —
      // the push carried no user intent for the note's life, only its
      // bytes, and the delete (ours or the cloud's) came after them.
      const echo = options.ownEchoes?.get(row.id);
      if (echo && echo.updatedAt === row.updated_at && echo.content === wireRowContent(row)) {
        return;
      }
      // A trash entry this device still holds says the user deleted this
      // note here. A live row for it is a stale re-publish — another
      // window re-pushing pre-delete bytes (the shared-cursor blind spot,
      // a position-drift diff) — unless it is strictly newer than the
      // delete, which is a real edit or restore made after it and wins
      // exactly like a newer local edit does. A stale row is dropped and
      // the trash re-asserted against it; a genuinely newer one restores
      // the note.
      if (grave) {
        if (row.updated_at <= grave.updatedAt) {
          reassertTrashIds.push(row.id);
          return;
        }
        dropTrash(row.id);
      }
      freshRemote.push({
        id: row.id,
        name: row.name,
        content: wireRowContent(row),
        createdAt: typeof row.created_at === 'number' ? row.created_at : Date.now(),
        updatedAt: typeof row.updated_at === 'number' ? row.updated_at : Date.now(),
        noteType: normalizeNoteType(row.note_type),
        syncSeq: row.seq && row.seq > 0 ? row.seq : undefined,
        // A note arriving whole starts life with the cloud's version as
        // its merge base — the ancestor its next divergence diffs from.
        syncBase: { content: wireRowContent(row), name: row.name },
      });
      touched = true;
      return;
    }

    // An echo of this device's own push goes home before any arbitration:
    // the server stamped it with a seq fresher than the tab's, but the
    // bytes are the ones THIS device sent, so the row can never carry a
    // newer version of the note than the typing that followed the push.
    // Identical content is the plain adoption (the seq gained); content
    // the typist moved past advances the tab's syncSeq and nothing else —
    // the editor keeps its words, and no conflicted copy is minted. The
    // fingerprint is the (content, updated_at) the push itself carried;
    // another device's write cannot collide with it (the updated_at is
    // this device's own clock, in milliseconds, read at push time).
    const echo = options.ownEchoes?.get(row.id);
    if (echo && echo.updatedAt === row.updated_at && echo.content === wireRowContent(row)) {
      const identical = !differsFromRow(local, row);
      if (identical) {
        local.name = row.name;
        local.createdAt = typeof row.created_at === 'number' ? row.created_at : local.createdAt;
        local.updatedAt = row.updated_at;
        local.noteType = normalizeNoteType(row.note_type) ?? local.noteType;
        // An identical echo IS the cloud agreeing to these bytes — pin the
        // merge base alongside the seq it gained.
        local.syncBase = { content: wireRowContent(row), name: row.name };
      }
      if (row.seq && row.seq > 0 && row.seq !== local.syncSeq) {
        local.syncSeq = row.seq;
        touched = true;
      }
      return;
    }

    // A row that re-publishes the local's own last synced version — the
    // same name and bytes; only its seq and position moved (another
    // device's position drift re-pushed the version it held, an echo the
    // fingerprint missed) — carries no version this note never saw. The
    // local KEEPS the note: a dirty edit built on that very version is the
    // newer branch, and a clean local already holds these bytes. The
    // row's seq is stamped so the tab's lineage stays level with the
    // server's row — without it, the next edit from this device carried a
    // base_seq below a seq that changed nothing, and the merge (whose
    // three-way needs BOTH sides off the base) parked the edit instead of
    // splicing it.
    const repubBase = local.syncBase;
    if (
      repubBase &&
      repubBase.content === wireRowContent(row) &&
      repubBase.name === row.name &&
      row.seq &&
      row.seq > 0
    ) {
      if (row.seq !== local.syncSeq) {
        local.syncSeq = row.seq;
        touched = true;
      }
      return;
    }

    if (remoteWinsEdit(local, row, dirty.has(local.id))) {
      // Every difference counts — the title is an edit like the words. The
      // merge used to run only when the WORDS differed, so a title typed
      // here against a content edit from another device fell through to
      // the adoption below and the rename existed nowhere afterwards.
      const differs = differsFromRow(local, row);
      const contentBefore = local.content;
      // Worth keeping: words, or a title. A blank, unnamed local carries
      // nothing this device typed — it adopts quietly, as it always did.
      const worthKeeping = hasWords(local.content, local.noteType) || local.name !== null;
      if (differs && (dirty.has(local.id) || tieRaced(local, row)) && worthKeeping) {
        // Words (or a title) the cloud never confirmed are about to be
        // overwritten. Two devices edited the same note — usually at
        // different spots, which is complementary, not conflicting: try the
        // three-way merge over the last version BOTH sides started from
        // (syncBase, pinned by the stamped push answers, the echo/adoptions
        // and the boot-time pin for clean rows). A clean merge keeps
        // everyone's words in the canonical note and rides the next push;
        // a title collision takes its own path (the words still merge);
        // only true overlap falls through to the park below (the review
        // flow's territory).
        const base = local.syncBase;
        if (base) {
          const merged = mergeNoteVersions(
            { name: base.name, content: base.content, noteType: local.noteType },
            { name: local.name, content: local.content, noteType: local.noteType },
            {
              name: row.name,
              content: wireRowContent(row),
              noteType: normalizeNoteType(row.note_type) ?? local.noteType,
            },
          );
          if (merged.status === 'clean') {
            local.name = merged.name;
            local.content = merged.content;
            // The merged version builds on their row — it outranks it on
            // every device once its own push lands a fresh seq.
            local.updatedAt = Math.max(Date.now(), row.updated_at + 1, local.updatedAt + 1);
            local.syncSeq = row.seq && row.seq > 0 ? row.seq : local.syncSeq;
            // Their row IS a version the server holds, and the merged
            // bytes build on it — that makes it the honest common
            // ancestor for the NEXT divergence. Leaving the pre-merge
            // base in place meant diffing against a version one step
            // older, which misattributes complementary edits and
            // degrades the next auto-merge into a parked conflict (the
            // winning-remote path below pins the base for the same
            // reason).
            local.syncBase = { content: wireRowContent(row), name: row.name };
            touched = true;
            // Only a moved body asks the editor to repaint; a title-only
            // merge changes the strip label, not the bytes under the caret.
            if (local.content !== contentBefore) {
              mergedIds.push(local.id);
            }
            // A clean merge is the merge layer's own decision — the words
            // simply land, no toast the user did not cause (the review
            // badge and its toast belong to parks alone).
            return;
          }
          if (merged.bail) {
            // The merge never computed — a side sat past a merge budget
            // (a heavily-rewritten giant diverges past the diff step
            // limit every time; past MAX_MERGE_BYTES likewise). One
            // honest line: the toast says "both versions kept", and the
            // log says why the splice never ran.
            console.warn(
              `[sync] "${local.name ?? local.id}" diverged past the ${merged.bail} merge budget ` +
                `(base ${base.content.length} / mine ${local.content.length} / theirs ${wireRowContent(row).length} chars) — parking both versions instead of merging`,
            );
          }
          if (merged.wordsMerged) {
            // The words spliced cleanly; only the TITLES collided. The
            // canonical note keeps the merged words under the remote
            // row's title (the row won the note), and mine's whole
            // version still parks — the rename dispute is the review
            // sheet's to settle, and doing nothing already keeps both
            // sides' words.
            parkLosingVersion(local, row);
            conflicts.push(
              `"${row.name ?? 'A note'}" was renamed on two devices — the edits were merged, both titles kept for review`,
            );
            local.name = row.name;
            local.content = merged.content;
            local.createdAt = typeof row.created_at === 'number' ? row.created_at : local.createdAt;
            // Type only ever rides along with the winning row (below);
            // the kind guard already proved the kinds agree.
            local.noteType = normalizeNoteType(row.note_type) ?? local.noteType;
            // The merged words build on their row — they outrank it on
            // every device once the re-push lands a fresh seq.
            local.updatedAt = Math.max(Date.now(), row.updated_at + 1, local.updatedAt + 1);
            local.syncSeq = row.seq && row.seq > 0 ? row.seq : local.syncSeq;
            local.syncBase = { content: wireRowContent(row), name: row.name };
            touched = true;
            if (local.content !== contentBefore) {
              mergedIds.push(local.id);
            }
            return;
          }
        }
        // Genuine overlap (or no base to merge over): the remote takes the
        // canonical note, this device's words park on it for review.
        parkLosingVersion(local, row);
        conflicts.push(
          `"${local.name ?? 'A note'}" was changed on two devices — both versions are kept for review`,
        );
      }
      local.name = row.name;
      local.content = wireRowContent(row);
      local.createdAt = typeof row.created_at === 'number' ? row.created_at : local.createdAt;
      local.updatedAt = row.updated_at;
      // Type only ever rides along; an old server row (undefined) keeps the
      // local value instead of resetting the note to the default.
      local.noteType = normalizeNoteType(row.note_type) ?? local.noteType;
      local.syncSeq = row.seq && row.seq > 0 ? row.seq : local.syncSeq;
      // Adopting their version makes it the new merge base.
      local.syncBase = { content: wireRowContent(row), name: row.name };
      touched = true;
    } else if (!local.syncBase && !dirty.has(local.id) && !differsFromRow(local, row)) {
      // The local keeps its note and the row agrees byte for byte: that
      // version IS the last one the cloud held, so it becomes the merge
      // base here and now. Without this, a note an incremental pull never
      // re-delivered (nobody touched it since the cursor passed) kept no
      // ancestor until its next push, and a concurrent edit on two
      // devices parked instead of merging.
      local.syncBase = { content: local.content, name: local.name };
      touched = true;
    }
  });

  // Remote-only tabs join the strip; their final place is decided by the
  // ordering pass below.
  tabs.push(...freshRemote);

  // The untouched boot seed never uploads to a populated account (see
  // the header comment — a per-device twin broke note-id-keyed
  // behavior, the share panel's one-link-per-note match for one). A
  // seed the pull knows the account HOLDS is the account's own note and
  // stays; a seed the account does not hold, meeting an account that HAS
  // live notes, is this boot's boilerplate — dropped from the model, never
  // pushed. Renamed, edited, type-switched seeds fail the shape test
  // and always stay. The blank flavor owes one more answer: an empty
  // default-type note could be this boot's boilerplate or the user's
  // own brand-new note still riding its first push — the dirty set is
  // the difference (boilerplate is clean; a note in flight is dirty).
  // The legacy prose flavor skips that court — its bytes ARE the proof
  // of untouchedness.
  //
  // "What the account holds" is NOT "what this pull delivered". A v1 pull
  // delivers the whole account every cycle, so the two agreed. A v2 pull
  // delivers only the rows that changed past the window's cursor: a
  // clean blank note nobody touched since the last pull is absent from
  // `rows`, and reading that absence as boilerplate deleted the user's
  // own blank notes on any cycle that delivered some OTHER note — while
  // the server kept holding them, so the next full pull (a new window, a
  // reload) resurrected each one. Blank "untitled" notes that blinked in
  // and out across devices were exactly this. The pull's full live ORDER
  // (unchanged rows included) is the honest inventory; the delivered rows
  // count too (a server whose order lags its rows must never cost a note
  // the rows just brought). Without an order array (v1), the rows stand
  // in as they always did.
  const heldIds = new Set<string>(remoteRows.map((row) => row.id));
  for (const id of options.order ?? []) {
    heldIds.add(id);
  }
  if (remoteRows.some((row) => !row.deleted) || (options.order?.length ?? 0) > 0) {
    for (let i = tabs.length - 1; i >= 0; i -= 1) {
      const tab = tabs[i];
      if (heldIds.has(tab.id) || !isUntouchedWelcomeSeed(tab)) {
        continue;
      }
      if (tab.content === '' && dirty.has(tab.id)) {
        continue;
      }
      tabs.splice(i, 1);
      byId.delete(tab.id);
      droppedSeedIds.push(tab.id);
    }
    if (droppedSeedIds.length > 0) {
      touched = true;
    }
  }

  // Positions converge instead of ping-ponging. Without this, two devices
  // that merged the same notes in different orders each see
  // remote.position !== localIndex on every cycle and each re-push their
  // own ordering forever — the full list, every 30 seconds, both ways.
  // When this device has nothing pending, the remote ordering wins (the
  // strip never reorders underneath an in-flight edit); a device with
  // dirty notes keeps its own order, and its step-3 push re-publishes it
  // for the other side to adopt. Under v2 the remote ordering is the
  // order array (unchanged rows included); under v1 it is the rows'
  // positions.
  if (!tabs.some((tab) => dirty.has(tab.id))) {
    const remotePosition = options.order
      ? new Map(options.order.map((id, index) => [id, index] as const))
      : new Map(
          remoteRows.filter((row) => !row.deleted).map((row) => [row.id, row.position] as const),
        );
    const before = tabs.map((entry) => entry.id).join('|');
    // Stable sort: notes the cloud has never seen (signed-out creations,
    // still clean because they were pushed in an earlier session) keep
    // their relative order at the end.
    tabs.sort((a, b) => {
      const pa = remotePosition.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const pb = remotePosition.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      return pa - pb;
    });
    if (tabs.map((entry) => entry.id).join('|') !== before) {
      touched = true;
    }
  }

  return {
    tabs,
    changed: touched,
    conflicts,
    trashed,
    trashChanged: trashTouched,
    droppedSeedIds,
    reassertTrashIds,
    mergedIds,
    mintedIds,
  };
}

/** The server rejects request bodies over 2 MB (see shared/wire.ts). */
const PUSH_BATCH_BYTES = 1_500_000;

/** The server also rejects PUT bodies carrying over 500 rows (see
 * shared/wire.ts MAX_ROWS_PER_PUSH) — the batcher splits on BOTH caps. */
const PUSH_BATCH_ROWS = MAX_ROWS_PER_PUSH;

/**
 * Envelope of a single-row PUT body around the row's own JSON
 * ({"v":2,"rows":[…]}) plus JSON-escaping headroom for the wrapper.
 */
const BODY_ENVELOPE_SLACK = 64;

/**
 * Measures a row the way the server will: in UTF-8 bytes, not UTF-16
 * characters. The server's first gate is the Content-Length header, and a
 * CJK note is 3 bytes per character on the wire — a row counting as 1 MB in
 * .length can be 3 MB in flight. Character counts are only correct for
 * ASCII, and notes are not guaranteed to be.
 */
const utf8 = new TextEncoder();

/**
 * A row the server will always refuse, measured the way the server
 * measures it: readJson counts the body in UTF-16 characters AND the
 * runtime gates the Content-Length header in UTF-8 bytes — a CJK-heavy
 * note can pass one and fail the other, so both must clear. Such a row
 * cannot share a body (the batcher already isolates it) and cannot ride
 * one alone either: pushing it would 413 every cycle forever, pinning
 * the queue's error state and drowning notes that sync perfectly well.
 * The push step filters these out instead and tells the user why.
 */
export function rowUnsyncable(row: NoteRow): boolean {
  const json = JSON.stringify(row);
  return (
    json.length + BODY_ENVELOPE_SLACK > MAX_BODY_BYTES ||
    utf8.encode(json).length + BODY_ENVELOPE_SLACK > MAX_BODY_BYTES
  );
}

function rowBytes(row: NoteRow): number {
  return utf8.encode(JSON.stringify(row)).length;
}

/**
 * Packs rows into request bodies the server will accept. Rows join the
 * current batch while it stays under PUSH_BATCH_BYTES AND the batch holds
 * fewer than PUSH_BATCH_ROWS rows — a queue of 600 tiny notes would
 * otherwise pack into one 60 KB body that the server rejects on row count
 * alone, on every 30 s cycle, with nothing in the byte-only logic that
 * ever shrinks it. A row too large to share a body becomes a batch of
 * one. Rows too large to ride even alone never reach this function —
 * rowUnsyncable filters them out upstream — so every batch that leaves
 * here is one the server will take.
 */
/** Partitions rows for any push: oversized rows stay on the device
 *  (named for the warning), the rest batch by body cap and row count.
 *  Both push paths — the pending queue (step 1) and the diff corpus
 *  (step 3) — must go through the same gate. */
export function partitionRowsForPush(rows: NoteRow[]): {
  shippable: NoteRow[];
  stuckNames: string[];
} {
  const shippable: NoteRow[] = [];
  const stuckNames: string[] = [];
  for (const entry of rows) {
    if (rowUnsyncable(entry)) {
      stuckNames.push(entry.name ?? 'A note');
    } else {
      shippable.push(entry);
    }
  }
  return { shippable, stuckNames };
}

/** The user-facing size warning for stuck rows (null when none). */
export function sizeWarningFor(stuckNames: string[]): string | null {
  if (stuckNames.length === 0) {
    return null;
  }
  const one = `“${stuckNames[0]}” is over the 2 MB sync limit — it stays on this device until it is shortened.`;
  return stuckNames.length === 1
    ? one
    : `${stuckNames.length} notes are over the 2 MB sync limit — they stay on this device until they are shortened.`;
}

export function batchRowsForPush(rows: NoteRow[]): NoteRow[][] {
  const batches: NoteRow[][] = [];
  let current: NoteRow[] = [];
  let currentBytes = 0;

  for (const row of rows) {
    const size = rowBytes(row);
    if (
      current.length > 0 &&
      (currentBytes + size > PUSH_BATCH_BYTES || current.length >= PUSH_BATCH_ROWS)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(row);
    currentBytes += size;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

function tabToRow(tab: StoredNoteTab, position: number): IncomingNoteRow {
  return {
    id: tab.id,
    name: tab.name,
    // One key: v2 clients stopped emitting the rename's legacy twin (see
    // shared/wire.ts). V1 servers read either and prefer `content`.
    content: tab.content,
    position,
    created_at: tab.createdAt,
    updated_at: tab.updatedAt,
    deleted: false,
    note_type: tab.noteType ?? null,
    // The version this row was built from — the seq the tab's last push,
    // adoption or merge stamped. The server refuses a live overwrite whose
    // base_seq is below the stored row's seq when the bytes differ (the
    // stale push a suspended device resumes inside the recency guard's
    // skew band), and the refusal's stamped answer leaves the note dirty
    // for the pull's three-way merge. A tab the cloud never stamped sends
    // nothing and keeps the clock-only rule.
    ...(tab.syncSeq && tab.syncSeq > 0 ? { base_seq: tab.syncSeq } : {}),
  };
}

function trashToRow(grave: TrashedNote): IncomingNoteRow {
  // The trash row carries the note's bytes (that is what makes it
  // restorable everywhere) plus its stamp; position is meaningless for a
  // deleted row (the pull's order array only walks live notes).
  return {
    id: grave.id,
    name: grave.name,
    content: grave.content,
    position: 0,
    created_at: grave.createdAt,
    updated_at: grave.updatedAt,
    deleted: true,
    deleted_at: grave.deletedAt > 0 ? grave.deletedAt : null,
    note_type: grave.noteType ?? null,
  };
}

// ---------------------------------------------------------------------------
// Manual + scheduled sync
// ---------------------------------------------------------------------------

function scheduleSync(delayMs: number): void {
  if (pushTimer) {
    clearTimeout(pushTimer);
  }
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void syncCycle('scheduled');
  }, delayMs);
}

function syncNow(): void {
  if (currentUserId) {
    void syncCycle('manual');
  }
}

/**
 * The 30s sync tick runs only while a session is live. Sign-in (or a
 * restored session at boot) starts it; handleSignedOut tears it down, so
 * signed-out pages leave zero sync timers behind.
 */
function startSyncTimer(): void {
  if (syncTimer !== null) {
    return;
  }
  syncTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && navigator.onLine && currentUserId) {
      void syncCycle('periodic');
    }
  }, SYNC_INTERVAL_MS);
}

function stopSyncTimer(): void {
  if (syncTimer === null) {
    return;
  }
  clearInterval(syncTimer);
  syncTimer = null;
}

// ---------------------------------------------------------------------------
// Exported controller
// ---------------------------------------------------------------------------

let instance: CloudSync | null = null;

export function getCloudSync(): CloudSync {
  if (!instance) {
    instance = {
      getStatus: () => status,
      subscribe: (listener) => {
        listeners.add(listener);
        listener(status);
        return () => listeners.delete(listener);
      },
      signIn,
      signUp,
      pairSignIn,
      signOut,
      syncNow,
    };
  }
  return instance;
}

/** Signed-in user id, or null when signed out. */
export function getCloudUserId(): string | null {
  return currentUserId;
}
