/**
 * One simulated device: a REAL TabManager + the REAL cloud sync engine
 * (src/cloud/sync.ts) + the REAL storage layer, each loaded as a FRESH module
 * graph so two devices share no module-level state, running inside their own
 * jsdom window (realm.ts) with their own clock (clock.ts), their own
 * IndexedDB database and their own network line to the fake server.
 *
 * Only the HTTP boundary is fake: the real src/cloud/api.ts runs, and its
 * `fetch` lands on the device's Network, which answers from the
 * FakeNotesServer (or throws "Failed to fetch" while the device is offline —
 * the exact shape a browser gives the api wrapper).
 *
 * The actions are the user's gestures, driven through the manager's public
 * methods (writeNoteContent, renameTab, requestCloseTab, restoreNote,
 * purgeNote, addTab) — the same entries the UI calls.
 */

import { vi } from 'vitest';
import { DeviceClock } from './clock';
import { clockDate, createRealm, deviceIdb, withScope, type SwitchScope } from './realm';
import type { FakeNotesServer } from './fake-server';

export type Side = 'A' | 'B';

/** How long a user gesture takes on the device's clock (see gesture()). */
const GESTURE_MS = 5;

/** The app's own DOM contract, minimal: the strip, the rail count, the editor. */
const DEVICE_HTML =
  '<div id="tabStripTabs"></div><div id="tabRailCount"></div>' +
  '<div id="note" contenteditable="true"></div>';

/** The fake-indexeddb factory, captured before any device scope is active. */
const realIdb: IDBFactory = globalThis.indexedDB;

/**
 * Outstanding macrotasks (setImmediate): fake-indexeddb and undici finish
 * their work on setImmediate, and a device is only quiescent when none is
 * pending. Counted so settle() can WAIT for that instead of guessing a
 * number of hops — a fixed hop count exits in front of a late continuation
 * under load, and that was the random lane's timing leak.
 */
const realSetImmediate = globalThis.setImmediate;
let inflightMacrotasks = 0;
globalThis.setImmediate = ((callback: (...args: unknown[]) => void, ...args: unknown[]) => {
  inflightMacrotasks += 1;
  return realSetImmediate(() => {
    try {
      callback(...args);
    } finally {
      inflightMacrotasks -= 1;
    }
  });
}) as typeof setImmediate;

/** Resolves once every scheduled macrotask has run (and the ones they
 *  scheduled in turn). */
export async function drainMacrotasks(): Promise<void> {
  while (inflightMacrotasks > 0) {
    await new Promise<void>((resolve) => realSetImmediate(resolve));
  }
}

/** A device's line to the server. */
/** True while a scenario step is running — a server request outside one
 *  is engine work that outlived its step (the timing-leak probe). */

export class Network {
  online = true;

  constructor(
    private readonly server: FakeNotesServer,
    private readonly label: string,
  ) {}

  async fetch(input: string | URL, init?: RequestInit): Promise<Response> {
    if (!this.online) {
      throw new TypeError('Failed to fetch');
    }
    const method = (init?.method ?? 'GET') as 'GET' | 'POST' | 'PUT';
    const url = new URL(String(input), 'http://api.test');
    const path = `${url.pathname}${url.search}`;
    const rawBody = typeof init?.body === 'string' ? init.body : undefined;
    const body = rawBody === undefined ? undefined : JSON.parse(rawBody);
    const answer = await this.server.handle(this.label, method, path, body);
    return new Response(JSON.stringify(answer.json), {
      status: answer.status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
}

export interface DeviceGraph {
  readonly tabs: typeof import('../../tabs');
  readonly storage: typeof import('../../storage');
  readonly sync: typeof import('../../cloud/sync');
  readonly q: typeof import('../../lib/q');
}

export interface LiveNote {
  readonly id: string;
  readonly name: string | null;
  readonly content: string;
}

export interface TrashNote {
  readonly id: string;
  readonly name: string | null;
  readonly content: string;
}

let databaseSerial = 0;

export class SimDevice {
  readonly label: Side;
  readonly clock: DeviceClock;
  readonly realm: Realm;
  readonly network: Network;
  readonly scope: SwitchScope;
  readonly databaseName: string;
  private graph: DeviceGraph | null = null;
  private manager: import('../../tabs').TabManager | null = null;

  constructor(
    label: Side,
    server: FakeNotesServer,
    now: number,
    private readonly random: () => number,
  ) {
    this.label = label;
    this.clock = new DeviceClock(now);
    this.network = new Network(server, label);
    this.realm = createRealm(DEVICE_HTML);
    this.databaseName = `padify-sim-${process.pid}-${databaseSerial++}-${label}`;
    this.scope = {
      realm: this.realm,
      random,
      extras: {
        // Pinned explicitly, never left to the window key list: the pull
        // cursor lives in sessionStorage and the legacy mirrors in
        // localStorage — one shared store between the devices silently
        // hands one device the other's cursor (it then pulls "nothing new"
        // forever). Each device gets its own window's storage objects.
        localStorage: this.realm.window.localStorage,
        sessionStorage: this.realm.window.sessionStorage,
        setTimeout: (fn: () => void, ms?: number) => this.clock.setTimeout(fn, ms),
        clearTimeout: (id: number | undefined) => this.clock.clearTimeout(id),
        setInterval: (fn: () => void, ms?: number) => this.clock.setInterval(fn, ms),
        clearInterval: (id: number | undefined) => this.clock.clearInterval(id),
        Date: clockDate(() => this.clock.now),
        indexedDB: deviceIdb(realIdb, this.databaseName),
        fetch: (input: string | URL, init?: RequestInit) => this.network.fetch(input, init),
      },
    };
    // The engine mints ids from Date.now + Math.random (createTabId): the
    // random half is the device's own stream (scope.random), swapped in only
    // while the device is active — see realm.ts activate().
  }

  /** Runs `work` inside this device (its window, its clock, its storage). */
  scoped<T>(work: () => T | Promise<T>): Promise<T> {
    return withScope(this.scope, work);
  }

  /** Boots (or re-boots — a reload) the engine: a fresh module graph over
   *  the device's own persisted state. */
  async boot(): Promise<void> {
    await this.scoped(async () => {
      vi.resetModules();
      const graph: DeviceGraph = {
        tabs: await import('../../tabs'),
        storage: await import('../../storage'),
        sync: await import('../../cloud/sync'),
        q: await import('../../lib/q'),
      };
      this.graph = graph;
      await graph.storage.storageReady();
      const manager = new graph.tabs.TabManager(graph.q.$('#note'));
      this.manager = manager;
      await manager.init();
      await graph.sync.initCloudSync(manager);
      const status = graph.sync.getCloudSync().getStatus();
      if (status.state !== 'signed-in' && status.state !== 'error') {
        const result = await graph.sync
          .getCloudSync()
          .signIn('two-devices@example.test', 'a long enough password');
        if (!result.ok) {
          throw new Error(`device ${this.label} could not sign in: ${result.message ?? ''}`);
        }
      }
      await this.settle();
    });
  }

  graphSync(): DeviceGraph['sync'] {
    return this.requireGraph().sync;
  }

  tabs(): DeviceGraph['tabs'] {
    return this.requireGraph().tabs;
  }

  /** Live notes in strip order. */
  live(): LiveNote[] {
    return this.requireManager()
      .getTabs()
      .map((tab) => ({
        id: tab.id,
        name: tab.name,
        content: tab.content,
      }));
  }

  trash(): TrashNote[] {
    return this.requireManager()
      .getTrashed()
      .filter((grave) => !grave.purged)
      .map((grave) => ({ id: grave.id, name: grave.name, content: grave.content }));
  }

  /** Parked conflict records by note id (the ledger's conflictOf). */
  conflicts(): Map<
    string,
    {
      mine: { name: string | null; content: string };
      theirs: { name: string | null; content: string };
    }
  > {
    const out = new Map<
      string,
      {
        mine: { name: string | null; content: string };
        theirs: { name: string | null; content: string };
      }
    >();
    const manager = this.requireManager();
    for (const tab of manager.getTabs()) {
      const record = manager.syncLedger.conflictOf(tab.id);
      if (record) {
        out.set(tab.id, {
          mine: { name: record.mine.name, content: record.mine.content },
          theirs: { name: record.theirs.name, content: record.theirs.content },
        });
      }
    }
    return out;
  }

  /** Words that live only in the editor (keystrokes no cycle has captured
   *  yet — an offline device's cycle aborts before the capture). They ARE
   *  on the device, so the word ledger counts the live editor as a place. */
  editorHolds(text: string): boolean {
    const host = this.realm.document.querySelector<HTMLElement>('[contenteditable="true"]');
    return host !== null && host.innerHTML.includes(text);
  }

  dirtyIds(): string[] {
    return this.requireManager().syncLedger.dirtyIds();
  }

  status(): string {
    const status = this.graphSync().getCloudSync().getStatus();
    return status.state === 'signed-in' || status.state === 'error'
      ? `${status.state}:${status.state === 'signed-in' ? status.sync : status.message}`
      : status.state;
  }

  // ---- the user's gestures --------------------------------------------------

  /** A user gesture takes time: every action below moves the device's
   *  clock forward first, so two gestures never share a millisecond and
   *  updatedAt stamps order the way real ones do. */
  private gesture(): void {
    this.clock.advance(GESTURE_MS);
  }

  /** Writes a note's whole content (a paste, or the editor's capture). */
  edit(noteId: string, content: string): Promise<void> {
    return this.scoped(() => {
      this.gesture();
      this.requireManager().writeNoteContent(noteId, content);
      return this.settle();
    });
  }

  /**
   * Keystrokes that are still ONLY in the editor DOM — inside the input
   * debounce window, not yet in the model. The next sync cycle captures
   * them (saveActiveFromEditor) exactly as a pull would mid-typing.
   */
  typeIn(noteId: string, content: string): Promise<void> {
    return this.scoped(() => {
      this.gesture();
      const manager = this.requireManager();
      if (manager.getActive()?.id !== noteId) {
        manager.switchTo(noteId);
      }
      const host = this.realm.document.querySelector<HTMLElement>('[contenteditable="true"]');
      if (!host) throw new Error('no editor host');
      host.innerHTML = content;
      return this.settle();
    });
  }

  /** The strip's + button. Answers the new note's id. */
  add(): Promise<string> {
    return this.scoped(() => {
      this.gesture();
      this.requireManager().addTab();
      const id = this.requireManager().getActive()?.id;
      if (!id) throw new Error('no active tab after add');
      return this.settle().then(() => id);
    });
  }

  /** The strip's × — the note moves to the trash. */
  delete(noteId: string): Promise<void> {
    return this.scoped(() => {
      this.gesture();
      this.requireManager().requestCloseTab(noteId);
      return this.settle();
    });
  }

  rename(noteId: string, name: string): Promise<void> {
    return this.scoped(() => {
      this.gesture();
      this.requireManager().renameTab(noteId, name);
      return this.settle();
    });
  }

  /** The trash sheet's Restore. */
  restore(noteId: string): Promise<void> {
    return this.scoped(() => {
      this.gesture();
      if (!this.requireManager().restoreNote(noteId)) {
        throw new Error(`device ${this.label} has no trash entry ${noteId}`);
      }
      return this.settle();
    });
  }

  /** The trash sheet's Delete forever. */
  purge(noteId: string): Promise<void> {
    return this.scoped(() => {
      this.gesture();
      this.requireManager().purgeNote(noteId);
      return this.settle();
    });
  }

  /** The review sheet's three buttons. */
  resolve(noteId: string, how: 'mine' | 'theirs' | 'both'): Promise<void> {
    return this.scoped(() => {
      this.gesture();
      this.requireManager().resolveConflict(noteId, how);
      return this.settle();
    });
  }

  offline(): void {
    this.network.online = false;
  }

  online(): void {
    this.network.online = true;
  }

  /** "Sync now": one cycle, run to completion, plus whatever short timers
   *  it arms (the queued re-run, the push debounce). */
  async sync(): Promise<void> {
    await this.scoped(async () => {
      this.cloud().syncNow();
      await this.settle();
    });
  }

  /** Lets the device's clock run: the debounces, the 30 s tick, a queued
   *  cycle — whatever the engine armed, fires when it is due. */
  async tick(ms: number): Promise<void> {
    await this.scoped(async () => {
      this.clock.fireDue(ms);
      await this.settle();
    });
  }

  /** A page reload: the engine dies with its timers, the persisted state
   *  (IndexedDB, the session, the window's cursor) survives, a fresh
   *  engine boots over it. */
  async reload(): Promise<void> {
    await this.scoped(async () => {
      // What the real page does at pagehide: the app's pre-flush hook
      // captures the live editor into the model, then the pending persist
      // is written (flushPendingWrites → saveActiveFromEditor + drain).
      this.manager?.saveActiveFromEditor();
      this.manager?.flushPendingPersist();
      await this.settle();
      this.manager?.cancelPendingPersist();
      this.clock.clear();
    });
    await this.boot();
  }

  // ---- plumbing ---------------------------------------------------------------

  private cloud() {
    return this.graphSync().getCloudSync();
  }

  private requireGraph(): DeviceGraph {
    if (!this.graph) throw new Error(`device ${this.label} is not booted`);
    return this.graph;
  }

  private requireManager() {
    if (!this.manager) throw new Error(`device ${this.label} is not booted`);
    return this.manager;
  }

  /**
   * Quiesces the device: every IndexedDB write lands, every cycle the
   * engine started finishes, and every short timer it armed (up to 1.5 s on
   * the device's clock — the push debounce, the queued re-run) fires and
   * settles too. The 30 s periodic tick is left to `tick`.
   */
  async settle(): Promise<void> {
    await this.scoped(async () => {
      for (let round = 0; round < 40; round += 1) {
        // Every scheduled macrotask runs before the device is judged quiet.
        await drainMacrotasks();
        await this.graph?.storage.whenNotesIdle();
        await drainMacrotasks();
        const busy = this.status().startsWith('signed-in:syncing');
        if (!busy && !this.clock.dueWithin(1_500)) {
          return;
        }
        if (!busy) {
          this.clock.fireDue(1_500);
        }
      }
      throw new Error(`device ${this.label} never settled (${this.status()})`);
    });
  }

  dispose(): void {
    this.clock.clear();
    this.realm.close();
    void realIdb.deleteDatabase(this.databaseName);
  }
}

type Realm = ReturnType<typeof createRealm>;
