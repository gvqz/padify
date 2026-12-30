import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The reload-recovery contract (see sync.ts — seedPendingFromModel):
//
//   pendingPush and TabManager's dirtyIds used to be memory-only while the
//   pull cursor (sessionStorage) survived a reload. An edit stranded by a
//   reload was then never re-pushed (step 3 only re-pushes undelivered rows
//   on position drift) and, when another device later edited the same note,
//   the merge saw a "clean" local losing to a higher seq and silently
//   overwrote the stranded words — no three-way merge, no conflict park, no
//   trash copy.
//
// These tests drive the REAL cycle (initCloudSync → syncCycle →
// runSyncOnce) against a fake TabManager whose dirty set is pre-seeded the
// way TabManager.init seeds it from the durable unpushed flags (pinned for
// real in sync-durability.test.ts), with the api seam mocked. What is
// pinned here:
//
//   1. a recovered strand is PULLED AND MERGED BEFORE it is pushed (the
//      server's live-vs-live upsert is unconditional — push-first would
//      clobber a newer remote edit with stale bytes),
//   2. a strand meeting a newer remote edit is three-way merged or parked,
//      never silently discarded,
//   3. a strand meeting an unchanged remote row simply ships,
//   4. a normal (non-recovery) cycle still pushes its queue first,
//   5. the session token never lands in world-readable localStorage.

vi.mock('./api', () => {
  class ApiErrorMock extends Error {
    constructor(
      readonly statusCode: number,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ApiError: ApiErrorMock,
    api: vi.fn(),
    apiRaw: vi.fn(async () => ({ ok: true, status: 201 })),
  };
});

vi.mock('../ui/toast', () => ({ showToast: vi.fn() }));

import type { TabManager, TabsSyncPayload } from '../tabs';
import type { StoredNoteTab, TrashedNote } from '../storage';
import type { NoteRow } from './sync';
import { SyncLedger } from '../sync/ledger';

interface FakeState {
  tabs: StoredNoteTab[];
  trashed: TrashedNote[];
  /** The real structure the real manager owns — the stub speaks it. */
  ledger: SyncLedger;
  confirmed: string[];
  appliedMerge: StoredNoteTab[] | null;
}

function fakeManager(tabs: StoredNoteTab[], dirty: string[] = [], trashed: TrashedNote[] = []) {
  const state: FakeState = {
    tabs: tabs.map((tab) => ({ ...tab })),
    trashed: trashed.map((entry) => ({ ...entry })),
    ledger: new SyncLedger(),
    confirmed: [],
    appliedMerge: null,
  };
  for (const id of dirty) {
    state.ledger.markDirty(id);
  }
  const manager = {
    syncLedger: state.ledger,
    onPersist: null as ((payload: TabsSyncPayload) => void) | null,
    exportForSync: () =>
      ({
        tabs: state.tabs.map((tab) => ({ ...tab })),
        dirty: state.ledger.dirtyIds(),
        trashed: state.trashed.map((entry) => ({ ...entry })),
      }) as TabsSyncPayload,
    saveActiveFromEditor: () => {},
    applyExternalMerge: (next: StoredNoteTab[]) => {
      state.appliedMerge = next.map((tab) => ({ ...tab }));
      state.tabs = next.map((tab) => ({ ...tab }));
    },
    applyExternalTrash: (next: TrashedNote[]) => {
      state.trashed = next.map((entry) => ({ ...entry }));
    },
    confirmPushed: (ids: string[], shipped?: ReadonlyMap<string, number>) => {
      state.confirmed.push(...ids);
      state.ledger.confirmPushed(ids, shipped);
    },
    adoptPushedRows: (
      rows: Array<{ id: string; seq: number; content: string; name: string | null }>,
    ) => {
      rows.forEach((row) => {
        const tab = state.tabs.find((entry) => entry.id === row.id);
        if (tab) {
          tab.syncSeq = row.seq;
          tab.syncBase = { content: row.content, name: row.name };
        }
      });
    },
  };
  return { manager: manager as unknown as TabManager, state };
}

const tab = (id: string, overrides: Partial<StoredNoteTab> = {}): StoredNoteTab => ({
  id,
  name: null,
  content: `<p>${id}</p>`,
  createdAt: 1_000,
  updatedAt: 2_000,
  ...overrides,
});

const SESSION = { token: 'tok-1', userId: 'u1', email: 'a@b.test' };

interface Call {
  method: string;
  path: string;
  body?: unknown;
}

let calls: Call[];
let seqCounter: number;
let pullAnswer: () => Record<string, unknown>;

async function freshSync() {
  const sync = await import('./sync');
  const { api } = await import('./api');
  const apiMock = vi.mocked(api);
  apiMock.mockImplementation(
    async (path: string, options: { method?: string; body?: unknown } = {}) => {
      const method = options.method ?? 'GET';
      calls.push({ method, path, body: options.body });
      if (path === '/api/me') {
        return { user: { id: SESSION.userId, email: SESSION.email } };
      }
      if (path.startsWith('/api/auth/')) {
        return { token: SESSION.token, user: { id: SESSION.userId, email: SESSION.email } };
      }
      if (method === 'PUT' && path === '/api/notes') {
        const rows = (options.body as { rows: NoteRow[] }).rows ?? [];
        // The stamped answer a trash-aware server gives (shared/wire.ts
        // NotesPutV2): the row's own stamps back — the write LANDED —
        // plus the fresh seq.
        return {
          ok: true,
          rows: rows.map((row) => ({
            id: row.id,
            seq: ++seqCounter,
            updated_at: row.updated_at,
            deleted: !!row.deleted,
            deleted_at: row.deleted_at ?? null,
          })),
        };
      }
      if (path.startsWith('/api/notes')) {
        return pullAnswer();
      }
      return {};
    },
  );
  return { sync, apiMock };
}

async function settle(): Promise<void> {
  // Real-timer settle: the fire-and-forget syncCycle is microtask-driven
  // (the api mock resolves immediately), so a short macrotask hop is
  // enough for the whole cycle to land.
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const putCalls = (): Call[] =>
  calls.filter((call) => call.method === 'PUT' && call.path === '/api/notes');
const getNotesIndex = (): number =>
  calls.findIndex((call) => call.method === 'GET' && call.path.startsWith('/api/notes'));

/** Deletes the padify database so IDB-backed tests start empty. */
async function deleteDatabase(): Promise<void> {
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase('padify');
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  calls = [];
  seqCounter = 10;
  pullAnswer = () => ({ v: 2, rows: [], order: [], cursor: 10 });
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(async () => {
  // Stop the 30s sync interval a signed-in session arms.
  try {
    const { getCloudSync } = await import('./sync');
    getCloudSync().signOut();
  } catch {
    /* module state may already be torn down */
  }
  vi.useRealTimers();
});

describe('recovery cycle — a strand that outlived a reload', () => {
  /** The never-booted storage graph reads its session from localStorage. */
  const seedFallbackSession = (): void => {
    localStorage.setItem('padifySession', JSON.stringify(SESSION));
  };

  it('pulls and merges BEFORE pushing, then ships the strand (call order pinned)', async () => {
    seedFallbackSession();
    const { sync } = await freshSync();
    const { manager, state } = fakeManager(
      [
        tab('x', {
          content: '<p>stranded words</p>',
          updatedAt: 3_000,
          syncSeq: 5,
          syncBase: { content: '<p>base</p>', name: null },
          unpushed: true,
        }),
      ],
      ['x'],
    );
    // The remote truth is unchanged for x (only its place is reported).
    pullAnswer = () => ({ v: 2, rows: [], order: ['x'], cursor: 10 });

    await sync.initCloudSync(manager);
    await settle();

    // Pull BEFORE push: the server's upsert takes live rows
    // unconditionally, so a strand pushed first could clobber a newer
    // remote edit with stale bytes.
    expect(putCalls().length).toBeGreaterThan(0);
    expect(getNotesIndex()).toBeGreaterThan(-1);
    expect(getNotesIndex()).toBeLessThan(calls.findIndex((call) => call.method === 'PUT'));
    // The strand shipped verbatim…
    const shipped = (putCalls()[0].body as { rows: NoteRow[] }).rows;
    expect(shipped.map((row) => row.id)).toEqual(['x']);
    expect(shipped[0].content).toBe('<p>stranded words</p>');
    // …and the queue retired once the server took it.
    expect(state.confirmed).toEqual(['x']);
    expect(state.ledger.isDirty('x')).toBe(false);
  });

  it('parks the stranded words when a NEWER remote edit won — never a silent overwrite', async () => {
    seedFallbackSession();
    const { sync } = await freshSync();
    // Same region edited on both sides: the three-way merge cannot be
    // clean, so the strand must park for review instead of vanishing.
    const { manager, state } = fakeManager(
      [
        tab('x', {
          content: '<p>LOCAL</p>',
          updatedAt: 3_000,
          syncSeq: 5,
          syncBase: { content: '<p>base</p>', name: null },
          unpushed: true,
        }),
      ],
      ['x'],
    );
    pullAnswer = () => ({
      v: 2,
      rows: [
        {
          id: 'x',
          user_id: 'u1',
          name: null,
          content: '<p>REMOTE</p>',
          position: 0,
          created_at: 1_000,
          updated_at: 4_000,
          deleted: false,
          note_type: null,
          seq: 6,
        },
      ],
      order: ['x'],
      cursor: 6,
    });

    await sync.initCloudSync(manager);
    await settle();

    // The merge ran (remote took the canonical row)…
    expect(state.appliedMerge).not.toBeNull();
    const merged = state.appliedMerge!.find((entry) => entry.id === 'x')!;
    expect(merged.content).toBe('<p>REMOTE</p>');
    // …and the stranded words survived in the parked conflict record —
    // the exact bytes the pre-fix code silently discarded.
    expect(merged.conflict?.mine.content).toBe('<p>LOCAL</p>');
    expect(merged.conflict?.theirs.content).toBe('<p>REMOTE</p>');
  });

  it('three-way merges a strand whose edits do not overlap the remote ones', async () => {
    seedFallbackSession();
    const { sync } = await freshSync();
    const { manager, state } = fakeManager(
      [
        tab('x', {
          content: '<p>ONE</p><p>two</p>',
          updatedAt: 3_000,
          syncSeq: 5,
          syncBase: { content: '<p>one</p><p>two</p>', name: null },
          unpushed: true,
        }),
      ],
      ['x'],
    );
    pullAnswer = () => ({
      v: 2,
      rows: [
        {
          id: 'x',
          user_id: 'u1',
          name: null,
          content: '<p>one</p><p>TWO</p>',
          position: 0,
          created_at: 1_000,
          updated_at: 4_000,
          deleted: false,
          note_type: null,
          seq: 6,
        },
      ],
      order: ['x'],
      cursor: 6,
    });

    await sync.initCloudSync(manager);
    await settle();

    const merged = state.appliedMerge!.find((entry) => entry.id === 'x')!;
    expect(merged.content).toBe('<p>ONE</p><p>TWO</p>');
    expect(merged.conflict).toBeUndefined();
    // The merged version ships with both sides' words.
    const shipped = (putCalls()[0].body as { rows: NoteRow[] }).rows;
    expect(shipped[0].content).toBe('<p>ONE</p><p>TWO</p>');
  });

  it('pushes its queue FIRST on a normal (non-recovery) cycle', async () => {
    seedFallbackSession();
    vi.useFakeTimers();
    const { sync } = await freshSync();
    const { manager } = fakeManager(
      [tab('y', { syncSeq: 5, syncBase: { content: '<p>y</p>', name: null } })],
      [],
    );
    pullAnswer = () => ({ v: 2, rows: [], order: ['y'], cursor: 10 });

    await sync.initCloudSync(manager);
    await vi.advanceTimersByTimeAsync(0);
    const afterBoot = calls.length;

    // A fresh local edit: the model marks the ledger FIRST, then the
    // registered persist hook fires describing it (the payload is built
    // from the ledger in the real manager — the mark is what queues the
    // push; the payload is the announcement). The 1.2s debounce elapses,
    // the cycle runs — push, THEN pull.
    manager.syncLedger.markDirty('y');
    (manager as unknown as { onPersist: (payload: TabsSyncPayload) => void }).onPersist!({
      tabs: [],
      dirty: ['y'],
      trashed: [],
    });
    await vi.advanceTimersByTimeAsync(1_300);

    const newCalls = calls.slice(afterBoot);
    const putIndex = newCalls.findIndex((call) => call.method === 'PUT');
    const getIndex = newCalls.findIndex(
      (call) => call.method === 'GET' && call.path.startsWith('/api/notes'),
    );
    expect(putIndex).toBeGreaterThan(-1);
    expect(getIndex).toBeGreaterThan(-1);
    expect(putIndex).toBeLessThan(getIndex);
  });

  it('keeps recovery armed when the first cycle dies offline (retry reconciles in order)', async () => {
    seedFallbackSession();
    const { sync } = await freshSync();
    const { manager } = fakeManager(
      [
        tab('x', {
          content: '<p>stranded words</p>',
          updatedAt: 3_000,
          syncSeq: 5,
          syncBase: { content: '<p>base</p>', name: null },
          unpushed: true,
        }),
      ],
      ['x'],
    );
    // The pull fails — offline. Nothing may ship before the merge sees
    // the remote truth.
    pullAnswer = () => {
      throw new Error('offline');
    };

    await sync.initCloudSync(manager);
    await settle();
    expect(putCalls()).toEqual([]);

    // Back online: the retry still pulls first.
    pullAnswer = () => ({ v: 2, rows: [], order: ['x'], cursor: 10 });
    sync.getCloudSync().syncNow();
    await settle();

    expect(putCalls().length).toBeGreaterThan(0);
    expect(getNotesIndex()).toBeLessThan(calls.findIndex((call) => call.method === 'PUT'));
  });
});

describe('session token storage hardening', () => {
  it('never writes the bearer token to localStorage on sign-in (IndexedDB mode)', async () => {
    await deleteDatabase();
    const storage = await import('../storage');
    await storage.storageReady();
    expect(storage.storageBackend()).toBe('indexeddb');

    const { sync } = await freshSync();
    const { manager } = fakeManager([]);
    await sync.initCloudSync(manager);
    const result = await sync.getCloudSync().signIn('a@b.test', 'long enough');
    expect(result.ok).toBe(true);

    // The world-readable copy must not exist…
    expect(localStorage.getItem('padifySession')).toBeNull();
    // …while the durable kv copy does (read through the module's mirror).
    expect(storage.stateGet('padifySession')).toContain('tok-1');
  });

  it('scrubs the localStorage copy an older build left behind — the world-readable copy never survives', async () => {
    await deleteDatabase();
    // An old build mirrored its session to localStorage. The boot
    // migration that used to gap-fill it into kv is amputated
    // (STORAGE-AMPUTATION.md, tranche 2), so a session that lived ONLY
    // in that mirror is now the accepted cost — but the security half
    // is unchanged: the world-readable copy never survives a boot into
    // cloud sync.
    localStorage.setItem(
      'padifySession',
      JSON.stringify({ token: 'legacy-tok', userId: 'u1', email: 'a@b.test' }),
    );
    const storage = await import('../storage');
    await storage.storageReady();
    expect(storage.stateGet('padifySession')).toBeNull(); // never imported

    const { sync } = await freshSync();
    const { manager } = fakeManager([]);
    await sync.initCloudSync(manager);

    expect(localStorage.getItem('padifySession')).toBeNull(); // scrubbed
    // Nothing validated the dead token — no session survived to sign in.
    expect(calls.some((call) => call.path === '/api/me')).toBe(false);
    expect(sync.getCloudSync().getStatus().state).toBe('signed-out');
  });
});

describe('the pushed row names the version it was built from (base_seq)', () => {
  it('a tab the cloud stamped sends its syncSeq; an unstamped tab sends nothing', async () => {
    localStorage.setItem('padifySession', JSON.stringify(SESSION));
    const { sync } = await freshSync();
    const { manager } = fakeManager(
      [
        tab('stamped', {
          content: '<p>edited after seq 5</p>',
          updatedAt: 3_000,
          syncSeq: 5,
          syncBase: { content: '<p>base</p>', name: null },
        }),
        tab('fresh', { content: '<p>never synced</p>', updatedAt: 3_000 }),
      ],
      ['stamped', 'fresh'],
    );
    pullAnswer = () => ({ v: 2, rows: [], order: ['stamped', 'fresh'], cursor: 10 });

    await sync.initCloudSync(manager);
    await settle();

    const shipped = (putCalls()[0].body as { rows: NoteRow[] }).rows;
    const byId = new Map(shipped.map((row) => [row.id, row]));
    // The lineage the server's stale-overwrite refusal keys off: the seq
    // of the version this row was built from.
    expect(byId.get('stamped')?.base_seq).toBe(5);
    // A tab the cloud never stamped keeps the clock-only rule.
    expect(byId.get('fresh')).not.toHaveProperty('base_seq');
  });
});

describe('a re-park that displaces typed words mints a note and ships it', () => {
  it('the minted copy is queued dirty (durable) and pushed this cycle; the record takes the newer words', async () => {
    localStorage.setItem('padifySession', JSON.stringify(SESSION));
    const { sync } = await freshSync();
    // The note already carries a record from an earlier race (its words
    // were parked once); the user has typed on the adopted row since.
    const prior = {
      kind: 'edit' as const,
      detectedAt: 1,
      mine: { name: null, content: '<p>first words</p>' },
      theirs: { name: null, content: '<p>row a</p>', updatedAt: 2_000 },
    };
    const { manager, state } = fakeManager(
      [
        tab('x', {
          content: '<p>row a, then typing</p>',
          updatedAt: 3_000,
          syncSeq: 5,
          syncBase: { content: '<p>row a</p>', name: null },
          conflict: prior,
        }),
      ],
      ['x'],
    );
    pullAnswer = () => ({
      v: 2,
      rows: [
        {
          id: 'x',
          user_id: 'u1',
          name: null,
          content: '<p>row b</p>',
          position: 0,
          created_at: 1_000,
          updated_at: 4_000,
          deleted: false,
          note_type: null,
          seq: 20, // past the stamped push answer below (11): remote wins
        },
      ],
      order: ['x'],
      cursor: 20,
    });

    await sync.initCloudSync(manager);
    await settle();

    // The earlier parked words exist as a note now — queued dirty ahead
    // of the merge (the real manager's persist stamps the durable unpushed
    // flag from the ledger in the same write) — and this cycle shipped it
    // as a brand-new note: no base_seq, the cloud never saw it.
    const minted = state.tabs.find((entry) => entry.id !== 'x')!;
    expect(minted.content).toBe('<p>first words</p>');
    expect(minted.name).toBe('A note (conflicted copy)'); // an unnamed note
    const shipped = putCalls().flatMap((call) => (call.body as { rows: NoteRow[] }).rows);
    const shippedCopy = shipped.find((row) => row.id === minted.id);
    expect(shippedCopy?.content).toBe('<p>first words</p>');
    expect(shippedCopy).not.toHaveProperty('base_seq');
    // The record now holds the words typed after the first park, and the
    // remote row took the canonical note.
    const note = state.tabs.find((entry) => entry.id === 'x')!;
    expect(note.content).toBe('<p>row b</p>');
    expect(note.conflict?.mine.content).toBe('<p>row a, then typing</p>');
    expect(state.appliedMerge).not.toBeNull();
  });
});

describe('an edit typed while the PUT was in flight', () => {
  it('stays queued — the push confirmation clears only the bytes it shipped', async () => {
    localStorage.setItem('padifySession', JSON.stringify(SESSION));
    const { sync, apiMock } = await freshSync();
    const { manager, state } = fakeManager(
      [tab('x', { content: '<p>first words</p>', updatedAt: 3_000 })],
      ['x'],
    );
    // Hold the notes PUT mid-flight.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = apiMock.getMockImplementation()!;
    let putsStarted = 0;
    apiMock.mockImplementation(
      async (path: string, options: { method?: string; body?: unknown } = {}) => {
        if (path === '/api/notes' && options.method === 'PUT') {
          putsStarted += 1;
          await gate;
        }
        return base(path, options);
      },
    );

    void sync.initCloudSync(manager);
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(putsStarted).toBe(1); // the first words are in flight

    // The user types while the PUT hangs: newer bytes, the same id —
    // markDirty on an id that is already dirty.
    state.tabs[0]!.content = '<p>second words</p>';
    state.tabs[0]!.updatedAt = 4_000;
    state.ledger.markDirty('x');

    release();
    await settle();

    // The server confirmed the FIRST words; the second are still owed.
    expect(state.ledger.dirtyIds()).toContain('x');
    const shipped = putCalls().flatMap((call) => (call.body as { rows: NoteRow[] }).rows);
    expect(shipped.some((row) => row.content === '<p>second words</p>')).toBe(true); // re-pushed
  });
});

describe('the echo map only speaks for writes the server took', () => {
  it('a REFUSED push never poisons the echo — the pull of the row that stayed still reads as ours, typing keeps it', async () => {
    // The e2e shape: B pushes its position drift (lands, seq 6, the
    // base bytes at T0 — the echo map holds that fingerprint); B types
    // tailB and pushes (T1) — the server refuses it (a newer writer had
    // the row); the pull delivers the row that STAYED (the base, T0).
    // The refused push's fingerprint used to overwrite the echo map, the
    // row no longer matched, and the merge adopted the base over the
    // typing — the words existed nowhere. With the refusal excluded from
    // the echo map, the row is our own re-push: the typing keeps it and
    // the tab's lineage stamps level.
    localStorage.setItem('padifySession', JSON.stringify(SESSION));
    const { sync, apiMock } = await freshSync();
    const T0 = 2_000;
    const T1 = 3_000;
    const { manager, state } = fakeManager(
      [
        tab('x', {
          content: '<p>tailB</p>',
          updatedAt: T1,
          syncSeq: 5,
          syncBase: { content: '<p>base</p>', name: null },
        }),
      ],
      ['x'],
    );
    // The echo fingerprint of the LANDED base push (the position drift).
    state.ledger.setEcho('x', { content: '<p>base</p>', updatedAt: T0 });

    const base = apiMock.getMockImplementation()!;
    let puts = 0;
    apiMock.mockImplementation(
      async (path: string, options: { method?: string; body?: unknown } = {}) => {
        if (path === '/api/notes' && options.method === 'PUT') {
          puts += 1;
          if (puts === 1) {
            // The refusal tell: the row that stayed, with ITS stamps.
            return {
              ok: true,
              rows: [{ id: 'x', seq: 6, updated_at: T0, deleted: false, deleted_at: null }],
            };
          }
          return base(path, options);
        }
        if (path.startsWith('/api/notes')) {
          return {
            v: 2,
            rows: [
              {
                id: 'x',
                user_id: 'u1',
                name: null,
                content: '<p>base</p>',
                position: 0,
                created_at: 1_000,
                updated_at: T0,
                deleted: false,
                note_type: null,
                seq: 6,
              },
            ],
            order: ['x'],
            cursor: 6,
          };
        }
        return base(path, options);
      },
    );

    await sync.initCloudSync(manager);
    await settle();

    const note = state.tabs.find((entry) => entry.id === 'x')!;
    expect(note.content).toBe('<p>tailB</p>'); // the typing kept — never adopted over
    expect(note.conflict).toBeUndefined(); // and never parked
    expect(note.syncSeq).toBeGreaterThanOrEqual(6); // level with the row
    // The typing re-shipped this cycle (step 3 sees the row's T0 stamp
    // below the tab's T1 and pushes the newer bytes); the queue confirms
    // on the next cycle's answer.
    const shipped = putCalls().flatMap((call) => (call.body as { rows: NoteRow[] }).rows);
    expect(shipped.some((row) => row.content === '<p>tailB</p>')).toBe(true);
  });
});

describe('a position-drift push adopts its own stamped answer', () => {
  it('the diff push of a reordered strip advances the tabs’ syncSeq — the lineage never lags the seq it consumes', async () => {
    // The strip re-pushes its order (both notes dirty, the merge keeps
    // the local order while the remote order differs): each re-push
    // CONSUMES a server seq, and the tab must adopt it — else the tab's
    // next edit carries a base_seq below a seq its own re-push created
    // and the server refuses the edit as built-from-stale.
    localStorage.setItem('padifySession', JSON.stringify(SESSION));
    const { sync } = await freshSync();
    const { manager, state } = fakeManager(
      [
        tab('a', {
          content: '<p>a</p>',
          updatedAt: 3_000,
          syncSeq: 5,
          syncBase: { content: '<p>a</p>', name: null },
        }),
        tab('b', {
          content: '<p>b</p>',
          updatedAt: 3_000,
          syncSeq: 5,
          syncBase: { content: '<p>b</p>', name: null },
        }),
      ],
      ['a', 'b'],
    );
    // The remote order is the reverse of the local one.
    pullAnswer = () => ({
      v: 2,
      rows: [
        {
          id: 'a',
          user_id: 'u1',
          name: null,
          content: '<p>a</p>',
          position: 1,
          created_at: 1_000,
          updated_at: 2_000,
          deleted: false,
          note_type: null,
          seq: 5,
        },
        {
          id: 'b',
          user_id: 'u1',
          name: null,
          content: '<p>b</p>',
          position: 0,
          created_at: 1_000,
          updated_at: 2_000,
          deleted: false,
          note_type: null,
          seq: 5,
        },
      ],
      order: ['b', 'a'],
      cursor: 5,
    });

    await sync.initCloudSync(manager);
    await settle();

    // The diff pushes landed and every tab's lineage advanced past 5.
    for (const entry of state.tabs) {
      expect(entry.syncSeq ?? 0).toBeGreaterThan(5);
    }
    expect(state.ledger.dirtyIds()).toEqual([]);
  });
});

describe('a stuck note in the middle of the strip', () => {
  it('stops re-publishing every note after it on every cycle', async () => {
    // The oversized row can never leave the device, but it sits in the
    // strip between two synced notes and shifts them by one place. The
    // drift test read that as a position drift and re-pushed the notes
    // after it every cycle — a seq burned and a pull/merge/render on every
    // other device every 30 seconds, forever.
    localStorage.setItem('padifySession', JSON.stringify(SESSION));
    const { sync } = await freshSync();
    const huge = 'x'.repeat(2_100_000);
    const { manager, state } = fakeManager(
      [
        tab('a', { content: '<p>a</p>', syncSeq: 1 }),
        tab('stuck', { content: huge, updatedAt: 3_000 }),
        tab('c', { content: '<p>c</p>', syncSeq: 2 }),
      ],
      [],
    );
    pullAnswer = () => ({ v: 2, rows: [], order: ['a', 'c'], cursor: 2 });

    await sync.initCloudSync(manager);
    await settle();
    sync.getCloudSync().syncNow();
    await settle();

    const shipped = putCalls().flatMap((call) => (call.body as { rows: NoteRow[] }).rows);
    expect(shipped.map((row) => row.id)).toEqual([]);
    // The convergence sort (nothing dirty) moves the cloud-unknown note to
    // the end — its documented place; the synced notes keep theirs.
    expect(state.tabs.map((entry) => entry.id)).toEqual(['a', 'c', 'stuck']);
  });
});

describe('the position-drift push never carries stale bytes (MONOTONE)', () => {
  it('a held row the pull did not deliver is not re-pushed for position; a brand-new local row still uploads', async () => {
    // The server's row for x moved on without this device seeing it (its
    // version sits below the window's cursor), so the local bytes are
    // stale — and the remote order places x one step further than the
    // local strip does. The old drift push shipped the stale bytes with
    // the tab's older stamp; inside the server's receive-skew band they
    // landed over the newer row. A brand-new local note (absent from the
    // order) must still take its first upload in step 3.
    localStorage.setItem('padifySession', JSON.stringify(SESSION));
    const { sync } = await freshSync();
    const { manager } = fakeManager(
      [
        tab('x', { content: '<p>stale words</p>', updatedAt: 2_000, syncSeq: 5 }),
        tab('work', { content: '<p>work</p>', updatedAt: 3_000, syncSeq: 6 }),
        tab('fresh', { content: '<p>a brand-new note</p>', updatedAt: 3_000 }),
      ],
      ['work'], // work is dirty, so the merge keeps the local order (no convergence sort)
    );
    pullAnswer = () => ({
      v: 2,
      rows: [
        {
          id: 'other',
          user_id: 'u1',
          name: null,
          content: '<p>other</p>',
          position: 0,
          created_at: 1_000,
          updated_at: 5_000,
          deleted: false,
          note_type: null,
          seq: 7,
        },
      ],
      // x sits at the server's index 1 but locally at 0 — the drift.
      order: ['other', 'x', 'work'],
      cursor: 7,
    });

    await sync.initCloudSync(manager);
    await settle();

    const shipped = putCalls().flatMap((call) => (call.body as { rows: NoteRow[] }).rows);
    expect(shipped.filter((row) => row.id === 'x')).toEqual([]);
    expect(shipped.some((row) => row.id === 'fresh')).toBe(true);
    // The delivered row (adopted by the merge, so its bytes are the
    // server's) still moves for position.
    expect(shipped.some((row) => row.id === 'other')).toBe(true);
  });
});
