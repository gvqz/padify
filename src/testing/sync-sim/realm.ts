/**
 * One jsdom window per simulated device, and the switchboard that makes the
 * real engine believe it is running inside whichever device is active.
 *
 * WHY. The client engine (src/tabs.ts, src/storage, src/cloud/sync.ts) reads
 * bare globals everywhere — `document`, `localStorage`, `sessionStorage`,
 * `setTimeout`, `Date.now()`, `indexedDB`. Two devices in one process need
 * two of each. Each device gets its own jsdom window (the same
 * `populateGlobal` vitest's own jsdom environment uses, pointed at a private
 * globals object instead of globalThis), and the switchboard installs ONE
 * forwarding accessor per global on globalThis whose reads and writes go to
 * the ACTIVE device. Switching devices is an assignment, not a property
 * sweep, so a scenario may interleave the two devices step by step at no
 * cost. With no device active the accessors answer the test runner's own
 * globals, so vitest itself never notices.
 *
 * The engine's module state (the sync engine's manager/session/timers, the
 * storage layer's mirrors, the kv cache) is isolated the other way: every
 * device boot loads a FRESH module graph (vi.resetModules + dynamic imports
 * — see device.ts), so two engines never share a module-level variable.
 *
 * WHAT IS SWITCHED BEYOND THE WINDOW: the timer functions route to the
 * device's private clock (clock.ts), `Date` reads that clock, `indexedDB` is
 * a proxy that opens the device's OWN database name, and `fetch` is the
 * device's network (device.ts). Everything else — Promise, setImmediate,
 * the intrinsics — stays Node's.
 */

import { JSDOM } from 'jsdom';
import { populateGlobal } from 'vitest/environments';

/** A device's window: its DOM, its globals object, and the key set. */
export interface Realm {
  readonly dom: JSDOM;
  readonly window: Window;
  readonly document: Document;
  /** The window's globals, populated exactly as vitest's jsdom
   *  environment populates globalThis — the object the switchboard reads
   *  through while this device is active. */
  readonly globals: Record<string, unknown>;
  /** The keys populateGlobal installed on `globals`. */
  readonly keys: ReadonlySet<string>;
  close(): void;
}

function createWindow(dom: JSDOM): Window {
  return dom.window as unknown as Window;
}

/**
 * The two jsdom gaps the app shims for the test environment
 * (src/testing/jsdom-shims.ts), installed per realm: jsdom has no layout, so
 * innerText and scrollIntoView are polyfills, and each window has its own
 * prototypes.
 */
function shimRealm(window: Window): void {
  const w = window as unknown as {
    HTMLElement: { prototype: Record<string, unknown> };
    Node: new (...args: unknown[]) => unknown;
    Element: { prototype: Record<string, unknown> };
  };
  if (typeof w.HTMLElement.prototype.innerText === 'undefined') {
    Object.defineProperty(w.HTMLElement.prototype, 'innerText', {
      get(this: unknown) {
        // A reflection probe reading the property off the PROTOTYPE object
        // itself (not a Node) would throw in the brand check — answer
        // undefined, exactly as the app's own shim does.
        if (!(this instanceof w.Node)) return undefined;
        return (this as Node).textContent;
      },
      configurable: true,
    });
  }
  if (typeof w.Element.prototype.scrollIntoView !== 'function') {
    Object.defineProperty(w.Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: () => undefined,
    });
  }
}

/** A fresh window over the given markup, with a stable origin (localStorage
 *  needs one) and a visible document (the engine's periodic tick checks). */
export function createRealm(html: string): Realm {
  const dom = new JSDOM(html, {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const window = createWindow(dom);
  shimRealm(window);
  const globals = Object.create(globalThis) as Record<string, unknown>;
  // populateGlobal writes window/self/top/parent/global onto its target.
  // The target's prototype is globalThis, so an own property must exist
  // first — otherwise each of those assignments walks up into the
  // switchboard's setters and redefines the test runner's own window and
  // global to point at a device realm (a leak from one simulator into the
  // next that no per-device store could explain).
  for (const key of ['window', 'self', 'top', 'parent', 'global']) {
    Object.defineProperty(globals, key, {
      value: globals,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  const { keys } = populateGlobal(globals, window, { bindFunctions: true });
  return {
    dom,
    window,
    document: window.document,
    globals,
    keys,
    close() {
      window.close();
    },
  };
}

// ---------------------------------------------------------------------------
// The switchboard
// ---------------------------------------------------------------------------

/** What the active device adds on top of its window's globals. */
export interface SwitchScope {
  readonly realm: Realm;
  /** Per-device implementations of the non-window globals: the timer
   *  functions, Date, indexedDB, fetch. */
  readonly extras: Record<string, unknown>;
  /** The device's Math.random stream (the engine mints note ids from it).
   *  Swapped in only while the device is active: the module tooling runs
   *  outside device scopes and keeps the real Math.random, so the two
   *  never consume one stream. */
  readonly random?: () => number;
}

const RealDate = globalThis.Date;

/**
 * The device's `Date`: `now()` and `new Date()` read the device's clock,
 * everything else is the real Date (instances are real Dates — instanceof
 * and toJSON keep working).
 */
export function clockDate(now: () => number): DateConstructor {
  class ClockDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        super(now());
      } else {
        super(...(args as ConstructorParameters<typeof Date>));
      }
    }
    static override now(): number {
      return now();
    }
  }
  return ClockDate as DateConstructor;
}

/**
 * The device's `indexedDB`: every open lands on the device's OWN database
 * name, so two devices never share a store. The storage layer reads only
 * `indexedDB.open` (src/storage/idb.ts); the rest is forwarded for
 * completeness.
 */
export function deviceIdb(real: IDBFactory, databaseName: string): IDBFactory {
  return {
    open: (_name?: string, version?: number) => real.open(databaseName, version),
    deleteDatabase: (_name?: string) => real.deleteDatabase(databaseName),
    cmp: (a: IDBValidKey, b: IDBValidKey) => real.cmp(a, b),
    databases: () => (real.databases ? real.databases() : Promise.resolve([])),
  } as unknown as IDBFactory;
}

const switched = new Set<string>();
const originals = new Map<string, PropertyDescriptor | undefined>();
let active: SwitchScope | null = null;

function readOriginal(key: string): unknown {
  const descriptor = originals.get(key);
  if (descriptor === undefined) {
    return undefined;
  }
  return descriptor.get ? descriptor.get.call(globalThis) : descriptor.value;
}

function writeOriginal(key: string, value: unknown): void {
  const descriptor = originals.get(key);
  if (descriptor === undefined) {
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    return;
  }
  if (descriptor.set) {
    descriptor.set.call(globalThis, value);
  } else {
    Object.defineProperty(globalThis, key, { ...descriptor, value });
  }
}

function defineSwitched(key: string): void {
  if (switched.has(key)) {
    return;
  }
  switched.add(key);
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, {
    configurable: true,
    enumerable: true,
    get() {
      if (active !== null) {
        if (key in active.extras) {
          return active.extras[key];
        }
        if (key === 'window' || key === 'self' || key === 'top' || key === 'parent') {
          return active.realm.globals;
        }
        if (key in active.realm.globals) {
          return active.realm.globals[key];
        }
      }
      return readOriginal(key);
    },
    set(value) {
      if (active !== null && (key in active.extras || key in active.realm.globals)) {
        // An OWN data property, never a plain assignment: the globals
        // object's prototype is globalThis, so an assignment to a key the
        // realm does not own would walk up into this very setter.
        Object.defineProperty(active.realm.globals, key, {
          value,
          writable: true,
          configurable: true,
          enumerable: true,
        });
        return;
      }
      writeOriginal(key, value);
    },
  });
}

/**
 * Installs the forwarding accessors for every key the device switches
 * (idempotent — a key is switched once per process; every realm of the same
 * jsdom carries the same key set).
 */
export function installSwitchboard(scope: SwitchScope): void {
  for (const key of scope.realm.keys) {
    defineSwitched(key);
  }
  for (const key of ['window', 'self', 'top', 'parent', ...Object.keys(scope.extras)]) {
    defineSwitched(key);
  }
}

const realRandom = Math.random;

/** Makes a device the one the engine's globals resolve to (null: none). */
export function activate(scope: SwitchScope | null): void {
  if (scope !== null) {
    installSwitchboard(scope);
  }
  active = scope;
  // Math is a non-configurable global, so its random half is swapped by
  // assignment instead of through the switchboard.
  Math.random = scope?.random ?? realRandom;
}

export function activeScope(): SwitchScope | null {
  return active;
}

/** Restores the test runner's own globals (the end of a test file). */
export function uninstallSwitchboard(): void {
  active = null;
  for (const key of switched) {
    const descriptor = originals.get(key);
    if (descriptor === undefined) {
      delete (globalThis as Record<string, unknown>)[key];
    } else {
      Object.defineProperty(globalThis, key, descriptor);
    }
  }
  switched.clear();
  originals.clear();
}

/**
 * Runs `work` with `scope` active and restores the previous scope after —
 * scopes nest (a server call inside a device's cycle), so the previous one
 * is whatever was active, not null.
 */
export async function withScope<T>(
  scope: SwitchScope | null,
  work: () => T | Promise<T>,
): Promise<T> {
  const previous = active;
  activate(scope);
  try {
    return await work();
  } finally {
    // Through activate(), not by assignment: the Math.random swap must
    // follow the scope back out too.
    activate(previous);
  }
}
