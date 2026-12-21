import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  UPDATE_CHECK_INTERVAL_MS,
  watchServiceWorkerUpdates,
  type UpdateRegistration,
} from './sw-update-watcher';

// The update watcher is what turns a waiting service worker into the
// owner's update toast. Two real failure modes it exists for:
//   1. `updatefound` fires only when a worker STARTS installing, and it
//      may have fired before this page's listener attached — or the
//      worker was already waiting when the page booted (reload / extra
//      tab). Such a worker never fires the event again.
//   2. A deploy that lands while the app stays focused is invisible to
//      focus/visibility listeners; the old hourly tick left the owner on
//      the stale build without a prompt.
// These tests pin the watcher's answers: inspect at boot, follow installing
// workers, recover missed events, offer each waiting worker once, and
// notice a new deploy (a different worker) after a dismissal.

class FakeWorker extends EventTarget {
  state: ServiceWorkerState;

  constructor(state: ServiceWorkerState = 'installing') {
    super();
    this.state = state;
  }

  /** Drives the same statechange a real worker emits. */
  reach(state: ServiceWorkerState): void {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}

class FakeRegistration extends EventTarget {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  update = vi.fn(async (): Promise<void> => {});
}

const asWorker = (worker: FakeWorker): ServiceWorker => worker as unknown as ServiceWorker;
const asRegistration = (registration: FakeRegistration): UpdateRegistration =>
  registration as unknown as UpdateRegistration;

const stopWatchers: Array<() => void> = [];
let visibility: DocumentVisibilityState = 'visible';

function setVisibility(next: DocumentVisibilityState): void {
  visibility = next;
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  });
}

function attach(
  registration: FakeRegistration,
  controller: FakeWorker | null,
  intervalMs?: number,
) {
  const ready = vi.fn();
  const installing = vi.fn();
  const failed = vi.fn();
  const watcher = watchServiceWorkerUpdates({
    registration: asRegistration(registration),
    controller: () => (controller ? asWorker(controller) : null),
    onUpdateInstalling: installing,
    onUpdateReady: ready,
    onUpdateFailed: failed,
    intervalMs,
  });
  stopWatchers.push(watcher.stop);
  return { watcher, ready, installing, failed };
}

/** Let the async checkNow() microtasks settle under fake timers. */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('the service-worker update watcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setVisibility('visible');
  });

  afterEach(() => {
    while (stopWatchers.length > 0) {
      stopWatchers.pop()?.();
    }
    vi.useRealTimers();
    Reflect.deleteProperty(document, 'visibilityState');
    visibility = 'visible';
  });

  it('offers a worker that was already waiting when the page booted', () => {
    const registration = new FakeRegistration();
    const active = new FakeWorker('activated');
    const waiting = new FakeWorker('installed');
    registration.waiting = waiting;

    const { ready } = attach(registration, active);

    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith(asWorker(waiting));
  });

  it('never offers the first install — there is no controller to replace', () => {
    const registration = new FakeRegistration();
    const first = new FakeWorker('installing');
    registration.installing = first;
    const { ready, installing, failed } = attach(registration, null);

    registration.waiting = first;
    registration.installing = null;
    first.reach('installed');
    first.reach('activated');

    expect(ready).not.toHaveBeenCalled();
    expect(installing).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  });

  it('follows an installing worker to installed and offers it once', () => {
    const registration = new FakeRegistration();
    const active = new FakeWorker('activated');
    const incoming = new FakeWorker('installing');
    registration.installing = incoming;
    const { ready, installing, failed } = attach(registration, active);
    expect(installing).toHaveBeenCalledTimes(1);
    expect(installing).toHaveBeenCalledWith(asWorker(incoming));
    expect(ready).not.toHaveBeenCalled();

    registration.installing = null;
    registration.waiting = incoming;
    incoming.reach('installed');

    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith(asWorker(incoming));
    // Re-announcing the same worker (updatefound replay, focus, timer)
    // must not stack asks or re-nag after Later.
    registration.dispatchEvent(new Event('updatefound'));
    incoming.reach('installed');
    expect(ready).toHaveBeenCalledTimes(1);
    expect(installing).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
  });

  it('announces an install already in flight at attach, and a newer replacing worker', () => {
    const registration = new FakeRegistration();
    const active = new FakeWorker('activated');
    const first = new FakeWorker('installing');
    registration.installing = first;
    const { installing } = attach(registration, active);

    expect(installing).toHaveBeenCalledTimes(1);
    expect(installing).toHaveBeenCalledWith(asWorker(first));

    // A later deploy begins installing a different worker — announce that one
    // without re-announcing the first.
    const second = new FakeWorker('installing');
    registration.installing = second;
    registration.dispatchEvent(new Event('updatefound'));
    expect(installing).toHaveBeenCalledTimes(2);
    expect(installing).toHaveBeenLastCalledWith(asWorker(second));
  });

  it('reports a failed install so its fetching notice can be withdrawn', () => {
    const registration = new FakeRegistration();
    const active = new FakeWorker('activated');
    const broken = new FakeWorker('installing');
    registration.installing = broken;
    const { installing, failed, ready } = attach(registration, active);

    broken.reach('redundant');

    expect(installing).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledWith(asWorker(broken));
    expect(ready).not.toHaveBeenCalled();
  });

  it('does not report a failed install after its worker was already offered', () => {
    const registration = new FakeRegistration();
    const active = new FakeWorker('activated');
    const incoming = new FakeWorker('installing');
    registration.installing = incoming;
    const { failed, ready } = attach(registration, active);
    registration.installing = null;
    registration.waiting = incoming;
    incoming.reach('installed');
    expect(ready).toHaveBeenCalledTimes(1);

    registration.waiting = null;
    incoming.reach('redundant');
    expect(failed).not.toHaveBeenCalled();
  });

  it('recovers a missed updatefound from a focus-triggered re-check', async () => {
    const registration = new FakeRegistration();
    const active = new FakeWorker('activated');
    const waiting = new FakeWorker('installed');
    const { watcher, ready } = attach(registration, active);
    expect(registration.update).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();

    // The worker reached waiting while no updatefound listener saw it.
    registration.waiting = waiting;
    window.dispatchEvent(new Event('focus'));
    await flush();

    expect(registration.update).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith(asWorker(waiting));

    // The fallback is idempotent for the same worker.
    await watcher.checkNow();
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it('checks on online and on the visible interval, not while hidden', async () => {
    const registration = new FakeRegistration();
    const active = new FakeWorker('activated');
    const waiting = new FakeWorker('installed');
    const { ready } = attach(registration, active);

    window.dispatchEvent(new Event('online'));
    await flush();
    expect(registration.update).toHaveBeenCalledTimes(1);

    setVisibility('hidden');
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS);
    expect(registration.update).toHaveBeenCalledTimes(1);

    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(registration.update).toHaveBeenCalledTimes(2);

    // A deploy that lands while the app stays focused is caught by the
    // periodic visible check — no focus/visibility event required.
    registration.waiting = waiting;
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS);
    expect(registration.update).toHaveBeenCalledTimes(3);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith(asWorker(waiting));
  });

  it('keeps a dismissed worker quiet, then offers a later deploy as a new worker', async () => {
    const registration = new FakeRegistration();
    const active = new FakeWorker('activated');
    const first = new FakeWorker('installed');
    const second = new FakeWorker('installed');
    const { watcher, ready } = attach(registration, active);

    registration.waiting = first;
    await watcher.checkNow();
    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenLastCalledWith(asWorker(first));

    // Later dismissed it: focus, online and the timer find the same
    // waiting worker and must stay quiet.
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS);
    await flush();
    expect(ready).toHaveBeenCalledTimes(1);

    // A later deploy installs a DIFFERENT worker — that one is offered.
    registration.waiting = second;
    await watcher.checkNow();
    expect(ready).toHaveBeenCalledTimes(2);
    expect(ready).toHaveBeenLastCalledWith(asWorker(second));
  });

  it('survives an offline update rejection and still catches the waiting worker', async () => {
    const registration = new FakeRegistration();
    const active = new FakeWorker('activated');
    const waiting = new FakeWorker('installed');
    const { watcher, ready } = attach(registration, active);
    registration.update.mockRejectedValueOnce(new Error('offline'));
    registration.waiting = waiting;

    await expect(watcher.checkNow()).resolves.toBeUndefined();
    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith(asWorker(waiting));
  });

  it('stop() unbinds the window, document and interval triggers', async () => {
    const registration = new FakeRegistration();
    const active = new FakeWorker('activated');
    const { watcher, ready } = attach(registration, active);
    watcher.stop();

    registration.waiting = new FakeWorker('installed');
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS * 2);
    await flush();

    expect(registration.update).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
  });
});
