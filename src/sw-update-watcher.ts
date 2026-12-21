/**
 * Keeps a live service-worker registration's waiting update in front of the user.
 *
 * The browser fires `updatefound` only when a NEW worker starts installing.
 * That event can be missed in two real situations: it may have already fired
 * before `register()` resolved and the listener attached, or the worker was
 * already waiting when this page booted (a reload, or a new tab while an
 * update waits). An already-waiting worker never fires `updatefound` again,
 * so those pages stayed on the old build with no prompt at all.
 *
 * This watcher is the single owner of "is there a waiting worker the user
 * has not been shown yet?":
 *   - inspect the registration at attach time (installing/waiting already
 *     present) and watch every installing worker to `installed`;
 *   - re-read `registration.waiting` after each `update()` as the fallback
 *     for a missed `updatefound`;
 *   - check on focus, visibility, online and a short interval, so a deploy
 *     that lands while the app stays focused is noticed without waiting for
 *     the old hourly tick;
 *   - offer each waiting worker at most once per page lifetime. Later leaves
 *     that worker recorded as offered (periodic checks must not nag for it),
 *     while a later deploy is a different worker and is offered again. A
 *     fresh page boot starts with an empty offered set and prompts again.
 *
 * The page's first install is never offered: with no controller there is no
 * old build to replace. The watcher only decides WHEN to ask; install-pwa.ts
 * owns the toast answer, SKIP_WAITING and the controllerchange reload.
 */

/** How often a visible app re-checks sw.js when no focus/online event fires. */
export const UPDATE_CHECK_INTERVAL_MS = 2 * 60 * 1000;

/** The slice of ServiceWorkerRegistration the watcher reads. */
export interface UpdateRegistration {
  readonly installing: ServiceWorker | null;
  readonly waiting: ServiceWorker | null;
  addEventListener(type: 'updatefound', listener: () => void): void;
  /** Native update() resolves to the registration; tests resolve to void. */
  update(): Promise<unknown>;
}

export interface WatchServiceWorkerUpdatesOptions {
  registration: UpdateRegistration;
  /** The worker controlling this page, or null on a first install. */
  controller: () => ServiceWorker | null;
  /**
   * A new update worker has started installing (the app is controlled by an
   * older build). Fires once per installing worker so the UI can show its
   * fetching notice while the download runs. Never fires for a first install.
   */
  onUpdateInstalling?: (worker: ServiceWorker) => void;
  /** Called once per waiting worker; Later/Reload are the caller's to own. */
  onUpdateReady: (waiting: ServiceWorker) => void;
  /**
   * The installing worker this watcher announced became redundant before it
   * could be offered (the download failed). The UI can withdraw its fetching
   * notice; the next visible check retries.
   */
  onUpdateFailed?: (worker: ServiceWorker) => void;
  /** Override for tests; defaults to UPDATE_CHECK_INTERVAL_MS. */
  intervalMs?: number;
}

export interface ServiceWorkerUpdateWatcher {
  /** Runs one update check now — the periodic tick's body, exposed for tests. */
  checkNow: () => Promise<void>;
  /** Unbinds every listener/timer (tests; the app registers once per boot). */
  stop: () => void;
}

export function watchServiceWorkerUpdates(
  options: WatchServiceWorkerUpdatesOptions,
): ServiceWorkerUpdateWatcher {
  const { registration, controller, onUpdateReady } = options;
  const watched = new WeakSet<ServiceWorker>();
  const announcedInstalling = new WeakSet<ServiceWorker>();
  let offered: ServiceWorker | null = null;
  let stopped = false;

  const announceInstalling = (worker: ServiceWorker | null): void => {
    if (
      stopped ||
      !worker ||
      !controller() ||
      worker.state !== 'installing' ||
      announcedInstalling.has(worker)
    ) {
      return;
    }
    announcedInstalling.add(worker);
    options.onUpdateInstalling?.(worker);
  };

  const offer = (worker: ServiceWorker | null): void => {
    if (stopped || !worker || !controller() || worker === offered) {
      return;
    }
    offered = worker;
    onUpdateReady(worker);
  };

  const inspect = (): void => {
    if (stopped) {
      return;
    }
    const { waiting, installing } = registration;
    // `waiting` is the steady state; a worker that has just reached
    // `installed` may not be promoted into `waiting` in the same tick.
    offer(waiting ?? (installing?.state === 'installed' ? installing : null));
  };

  const watch = (worker: ServiceWorker | null): void => {
    if (!worker || watched.has(worker)) {
      return;
    }
    watched.add(worker);
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed') {
        offer(worker);
      } else if (
        worker.state === 'redundant' &&
        worker !== offered &&
        announcedInstalling.has(worker)
      ) {
        options.onUpdateFailed?.(worker);
      }
    });
    if (worker.state === 'installed') {
      offer(worker);
    } else {
      announceInstalling(worker);
    }
  };

  const checkNow = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    try {
      await registration.update();
    } catch {
      // Offline or an invalid-state rejection: the next visible tick retries.
    }
    if (stopped) {
      return;
    }
    watch(registration.installing);
    inspect();
  };

  registration.addEventListener('updatefound', () => {
    watch(registration.installing);
    inspect();
  });

  const checkWhenVisible = (): void => {
    if (document.visibilityState === 'visible') {
      void checkNow();
    }
  };
  document.addEventListener('visibilitychange', checkWhenVisible);
  window.addEventListener('focus', checkWhenVisible);
  window.addEventListener('online', checkWhenVisible);
  const interval = setInterval(checkWhenVisible, options.intervalMs ?? UPDATE_CHECK_INTERVAL_MS);

  // Boot sweep: catch an updatefound that already fired, or a worker left
  // waiting by an earlier page / another tab.
  watch(registration.installing);
  inspect();

  return {
    checkNow,
    stop() {
      stopped = true;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', checkWhenVisible);
      window.removeEventListener('focus', checkWhenVisible);
      window.removeEventListener('online', checkWhenVisible);
    },
  };
}
