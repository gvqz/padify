import {
  expect,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import { trackPageErrors, waitForAppReady } from './helpers';

/**
 * The two-person harness — two "people" (A and B) on ONE account.
 *
 * Every two-device spec used to copy its own signUp / forceSync /
 * waitForEditDrained / tabWithTitle out of sync-conflicts.spec.ts, and each
 * copy drifted a little. This module is the one home for that wiring.
 *
 * A "person" is an Actor: its own browser context (its own IndexedDB and
 * sessionStorage — a real second device, not a second tab of the same
 * profile), its own page, its own error ledger and its own UI log.
 *
 *   const pair = await twoPeople(browser);      // A signs up, B signs in
 *   const { A, B } = pair;
 *   try {
 *     await A.addNote();                        // just the + button
 *     await A.editNote('Untitled', 'hello');    // types through the real editor
 *     await B.waitForTitle('hello');
 *     await expectNoConflicts(A);
 *   } finally {
 *     await pair.close();
 *   }
 *
 * THE UI LOG — what the page showed while the test was not looking. The
 * owner's bar is "almost never what the user does not want to see", and
 * most of what a user does not want to see is TRANSIENT: a blank
 * "Untitled" tab that blinks in and out, a conflict badge that parks and
 * clears, a toast nobody caused. A final-state assertion never sees those.
 * Every actor therefore installs a recorder at boot (see installRecorder)
 * that keeps a timeline of the strip (tab ids, titles, badges, the active
 * tab) and every toast the page showed. The assertions:
 *
 *   expectNoConflicts(actor)   — no badge, no review sheet, no conflict toast
 *   expectNoGhostTabs(actor)   — no tab appeared and then left uninvited
 *   expectNoPageErrors(actor)  — the zero-uncaught-error bar
 *
 * DETERMINISM. Nothing here sleeps by guesswork. Every wait polls an
 * observable the app itself stamps (the cloud chip's title carries the
 * live sync phase; the body carries the last persist's stamp), and the
 * sync layer is driven by forced cycles, not by waiting for its 30s tick.
 */

// ---------------------------------------------------------------------------
// Vocabulary — the selectors and the words the app speaks
// ---------------------------------------------------------------------------

/** One tab of the strip. */
export const TAB = '#tabStripTabs .tab-strip-tab';
const ACTIVE_TAB = `${TAB}.active`;
/** The cloud chip — its title carries the live sync phase. */
const CHIP = '#cloudNavContainer';
/** The prose editor. */
const EDITOR = '#note';
/** The chip title's words for the phases the harness waits on. */
const PHASE = {
  pending: /changes waiting to upload/u,
  synced: /up to date/u,
  offline: /Offline|offline/u,
  syncing: /syncing/u,
} as const;
/** A toast the sync layer shows when a merge parked something. */
const CONFLICT_TOAST = /conflict|two devices|both versions/iu;

/** The note kinds the + menu can create; `plain` is the bare + button. */
export type NoteKind = 'plain' | 'markdown' | 'task list' | 'drawing';

const KIND_MENU_LABEL: Record<Exclude<NoteKind, 'plain'>, string> = {
  markdown: 'Markdown note',
  'task list': 'Task list',
  drawing: 'Drawing',
};

export interface TestAccount {
  email: string;
  password: string;
}

/** A fresh account for one test — never reused, never real. */
export function freshAccount(): TestAccount {
  const stem = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return { email: `${stem}@example.test`, password: 'a long enough password' };
}

/** Where a typed run lands in the note. */
export type CaretSpot = 'start' | 'end';

// ---------------------------------------------------------------------------
// The UI recorder — the in-page half of the harness
// ---------------------------------------------------------------------------

/** One strip state the page painted. */
export interface StripSnapshot {
  at: number;
  /** The tab ids in strip order, with what each showed. */
  tabs: Array<{ id: string; title: string; conflict: boolean; active: boolean }>;
}

/** A dialog that opened on its own (the class `in` is the app's open state). */
export interface ModalOpen {
  id: string;
  at: number;
}

/** Everything the recorder saw. Read it with `actor.uiLog()`. */
export interface UiLog {
  /** Every toast the page showed, in order (repeats included). */
  toasts: string[];
  /** The strip's timeline — a snapshot per change, the last is current. */
  strip: StripSnapshot[];
  /** Every open of #conflictModal / #unseenModal. */
  modals: ModalOpen[];
  /** The tabs the device booted with (the boot seed's id lives here). */
  bootIds: string[];
}

/**
 * Installs the recorder on a booted page. Serialized into the page by
 * `page.evaluate`, so it must be fully self-contained (no closure over
 * this module). Idempotent.
 */
function installRecorder(): void {
  const w = window as unknown as { __padifyQa?: unknown };
  if (w.__padifyQa) return;

  type TabSeen = { id: string; title: string; conflict: boolean; active: boolean };
  const log = {
    toasts: [] as string[],
    strip: [] as Array<{ at: number; tabs: TabSeen[] }>,
    modals: [] as Array<{ id: string; at: number }>,
    bootIds: [] as string[],
  };
  w.__padifyQa = log;

  const readStrip = (): void => {
    const tabs: TabSeen[] = Array.from(
      document.querySelectorAll<HTMLElement>('#tabStripTabs .tab-strip-tab'),
    ).map((tab) => ({
      id: tab.dataset.tabId ?? '',
      title: tab.querySelector('.tab-strip-title')?.textContent ?? '',
      conflict: tab.querySelector('.tab-strip-conflict') !== null,
      active: tab.classList.contains('active'),
    }));
    const last = log.strip[log.strip.length - 1];
    const key = JSON.stringify(tabs);
    if (last && JSON.stringify(last.tabs) === key) return;
    log.strip.push({ at: Date.now(), tabs });
    if (log.bootIds.length === 0) log.bootIds = tabs.map((tab) => tab.id);
  };

  // A toast shows with the class `show` and hides by clearing the class;
  // its words stay in the DOM after the hide, so the class is the event.
  const readToast = (): void => {
    const toast = document.getElementById('toast');
    if (!toast || !toast.classList.contains('show')) return;
    const text = (toast.textContent ?? '').trim();
    if (text) log.toasts.push(text);
  };

  const openNow = new Map<string, boolean>();
  const readModal = (id: string): void => {
    const modal = document.getElementById(id);
    const open = modal !== null && modal.classList.contains('in');
    if (open && !openNow.get(id)) log.modals.push({ id, at: Date.now() });
    openNow.set(id, open);
  };

  const tick = (): void => {
    readStrip();
    readToast();
    readModal('conflictModal');
    readModal('unseenModal');
  };

  const watch = (selector: string, init: (el: HTMLElement) => void): void => {
    const el = document.querySelector<HTMLElement>(selector);
    if (el) init(el);
  };

  watch('#tabStripTabs', (strip) => {
    new MutationObserver(tick).observe(strip, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
  });
  watch('#toast', (toast) => {
    new MutationObserver(tick).observe(toast, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class'],
    });
  });
  for (const id of ['conflictModal', 'unseenModal']) {
    watch(`#${id}`, (modal) => {
      new MutationObserver(() => readModal(id)).observe(modal, {
        attributes: true,
        attributeFilter: ['class'],
      });
    });
  }
  tick();
}

// ---------------------------------------------------------------------------
// Actor — one person on one device
// ---------------------------------------------------------------------------

/** The drawing scene's visible elements, as the device's store holds them. */
export interface DrawingElement {
  id: string;
  type: string;
  text: string;
}

export class Actor {
  /** Uncaught page errors — the zero bar reads this at the end of a test. */
  readonly errors: string[];
  /** True while the harness has cut this device's network. */
  offline = false;
  /** The account this device is signed into (null while it is signed out). */
  account: TestAccount | null = null;
  /** Tabs this actor closed or trashed through the harness (not ghosts). */
  readonly departedIds = new Set<string>();

  private constructor(
    readonly name: string,
    readonly context: BrowserContext,
    readonly page: Page,
  ) {
    this.errors = trackPageErrors(page);
  }

  /**
   * Boots a fresh device and, when `account` is given, takes it through the
   * real cloud modal — sign-up when the account is `'sign-up'` (the device
   * that creates it), sign-in otherwise. `null` leaves the device signed
   * out with its local notes.
   */
  static async create(
    browser: Browser,
    name: string,
    account: TestAccount | 'sign-up' | null,
  ): Promise<Actor> {
    const context = await browser.newContext();
    const actor = new Actor(name, context, await context.newPage());
    try {
      await actor.boot(account);
      return actor;
    } catch (error) {
      await context.close().catch(() => undefined);
      throw error;
    }
  }

  private async boot(account: TestAccount | 'sign-up' | null): Promise<void> {
    await this.page.goto('/');
    await waitForAppReady(this.page);
    // The strip paints its boot tab before the recorder can see it — the
    // first snapshot below is that tab, so bootIds is honest.
    await expect(this.page.locator(TAB).first()).toBeAttached();
    await this.page.evaluate(installRecorder);
    if (account === 'sign-up') {
      this.account = freshAccount();
      await this.signUp(this.account);
    } else if (account) {
      this.account = account;
      await this.signIn(account);
    }
  }

  // --- session -------------------------------------------------------------

  /** Creates the account through the real modal. */
  async signUp(account: TestAccount): Promise<void> {
    await this.openCloudModal();
    await this.page.locator('#cloudAuthSwitch').click();
    await expect(this.page.locator('#cloudAuthSubmit')).toContainText(/create/iu);
    await this.submitCredentials(account);
  }

  /** Signs into an existing account through the real modal. */
  async signIn(account: TestAccount): Promise<void> {
    await this.openCloudModal();
    await this.submitCredentials(account);
  }

  private async openCloudModal(): Promise<void> {
    await this.page.locator(CHIP).click();
    await expect(this.page.locator('#cloudModal')).toBeVisible();
  }

  private async submitCredentials(account: TestAccount): Promise<void> {
    const modal = this.page.locator('#cloudModal');
    const alreadyIn = await this.page.locator('#cloudSignedInPane').isVisible();
    if (!alreadyIn) {
      await this.page.locator('#cloudAuthEmail').fill(account.email);
      await this.page.locator('#cloudAuthPassword').fill(account.password);
      await this.page.locator('#cloudAuthSubmit').click();
      // The auth POST is a network round trip — on a loaded CI box the
      // default five seconds lost the race twice.
      await expect(this.page.locator('#cloudSignedInPane')).toBeVisible({ timeout: 15_000 });
    }
    await this.page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    // The sign-in cycle's pull must LAND before the test reads the strip,
    // or "the note arrived on B" polls a device that has not pulled yet.
    await this.waitForPhase(PHASE.synced, 'the sign-in sync cycle to land');
  }

  /** Signs out through the modal — the device keeps its local notes. */
  async signOut(): Promise<void> {
    await this.openCloudModal();
    await this.page.locator('#cloudSignOut').click();
    await expect(this.page.locator('#cloudSignedInPane')).toBeHidden();
    await this.page.keyboard.press('Escape');
    await expect(this.page.locator('#cloudModal')).toBeHidden();
  }

  // --- reading the device --------------------------------------------------

  /** The recorder's log — toasts, the strip timeline, dialog opens. */
  async uiLog(): Promise<UiLog> {
    return this.page.evaluate(() => {
      const log = (window as unknown as { __padifyQa: UiLog }).__padifyQa;
      // Return a copy the test can hold while the page keeps recording.
      return JSON.parse(JSON.stringify(log)) as UiLog;
    });
  }

  /** The chip's title — the live sync phase lives here. */
  async syncTitle(): Promise<string | null> {
    return this.page.locator(CHIP).getAttribute('title');
  }

  /** The strip's titles in order. */
  async noteTitles(): Promise<string[]> {
    return (await this.page.locator(`${TAB} .tab-strip-title`).allTextContents()).map((title) =>
      title.trim(),
    );
  }

  /**
   * The open note's words, whitespace-collapsed. With `title` the note is
   * opened first (a tab that is already active is not re-clicked).
   */
  async noteContent(title?: string): Promise<string> {
    if (title) await this.openNote(title);
    const text = await this.page.locator(EDITOR).innerText();
    return text.replace(/\s+/gu, ' ').trim();
  }

  /** The tab whose title is EXACTLY `title` (a substring would also match
   *  restored copies — "X" matches "X (other version)"). */
  tab(title: string): Locator {
    return this.page.locator(TAB).filter({
      has: this.page.locator('.tab-strip-title', {
        hasText: new RegExp(`^${escapeRegExp(title)}$`),
      }),
    });
  }

  /** Every conflict badge on the strip. */
  conflictBadges(): Locator {
    return this.page.locator(`${TAB} .tab-strip-conflict`);
  }

  /** The active tab's id. */
  async activeTabId(): Promise<string | null> {
    return this.page.locator(ACTIVE_TAB).getAttribute('data-tab-id');
  }

  async waitForTitle(title: string, timeout = 30_000): Promise<void> {
    await expect(this.tab(title), `${this.name} to show the tab "${title}"`).toBeVisible({
      timeout,
    });
  }

  /** Waits until the strip shows exactly these titles, in this order. */
  async expectTitles(titles: string[], timeout = 30_000): Promise<void> {
    await expect
      .poll(async () => (await this.noteTitles()).join(' | '), {
        timeout,
        message: `${this.name}'s strip to read exactly [${titles.join(', ')}]`,
      })
      .toBe(titles.join(' | '));
  }

  // --- sync plumbing -------------------------------------------------------

  /** Polls the chip's title until it matches `phase`. */
  private async waitForPhase(phase: RegExp, message: string, timeout = 30_000): Promise<void> {
    await expect
      .poll(async () => this.page.locator(CHIP).getAttribute('title'), { timeout, message })
      .toMatch(phase);
  }

  /** True when the chip reads "up to date" right now. */
  async isUpToDate(): Promise<boolean> {
    return PHASE.synced.test((await this.syncTitle()) ?? '');
  }

  /**
   * Forces a full sync cycle through the modal's own button and waits for
   * it to LAND. A fixed sleep raced under CI load; the chip's title is the
   * app's own word for "the cycle finished".
   */
  async forceSync(): Promise<void> {
    if (this.offline) {
      throw new Error(`${this.name} is offline — forceSync would never land`);
    }
    await this.page.locator(CHIP).click();
    await expect(this.page.locator('#cloudModal')).toBeVisible();
    await this.page.locator('#cloudSyncNow').click();
    await this.waitForPhase(PHASE.synced, `${this.name}: the manual sync cycle to land`);
    await this.page.keyboard.press('Escape');
    await expect(this.page.locator('#cloudModal')).toBeHidden();
  }

  /**
   * Starts a sync cycle INSTANTLY — the same 'online' listener production
   * uses, dispatched microseconds after the keystrokes: deep inside the
   * 500ms editor-capture window, so the cycle pushes the STALE model and
   * the merge-time capture is what makes the local dirty. That is the
   * production shape of a two-device race (the 30s tick landing
   * mid-typing), staged without timing luck.
   */
  async raceSync(): Promise<void> {
    // The user looked away from the editor: an unfocused editor is what
    // lets a merge repaint the note instead of deferring to the typist.
    await this.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    // The listener sets "syncing" synchronously, so the idle title the
    // poll accepts can only belong to a cycle that started after this.
    await this.dispatchOnline();
    await this.waitForPhase(PHASE.synced, `${this.name}: the raced sync cycle to land`);
  }

  /**
   * A sync cycle with the caret LEFT WHERE IT IS — the 30s tick's shape,
   * landing while the user sits in the editor (no blur, no modal, nothing
   * that would take the stage away). This is the honest production tick;
   * `raceSync` above is the same cycle after the user looked away.
   */
  async tickSync(): Promise<void> {
    await this.dispatchOnline();
    await this.waitForPhase(PHASE.synced, `${this.name}: the tick sync cycle to land`);
  }

  private async dispatchOnline(): Promise<void> {
    await this.page.evaluate(() => window.dispatchEvent(new Event('online')));
  }

  /**
   * Waits out an edit's own pipeline — capture (500ms) → persist → the
   * 1.2s push debounce → the auto cycle — by POLLS, not a fixed sleep.
   * Online: the chip must pass through "changes waiting to upload" and
   * land on "up to date". Offline: the persist stamp is the whole truth
   * (nothing can upload), so the body's lastSavedAt is what waits.
   */
  async waitForEditDrained(marker: number): Promise<void> {
    // The model holds the words: the persist commits past the marker.
    await expect
      .poll(async () => this.page.evaluate(() => Number(document.body.dataset.lastSavedAt ?? 0)), {
        timeout: 15_000,
        message: `${this.name}: the edit to reach the model`,
      })
      .toBeGreaterThan(marker);
    if (this.offline) return;
    await this.waitForPhase(
      PHASE.pending,
      `${this.name}: the edit to land in the pending set`,
      20_000,
    );
    await this.waitForPhase(
      PHASE.synced,
      `${this.name}: the auto-push to drain the pending set`,
      30_000,
    );
  }

  /** Cuts the network. The chip must confess the cut before this returns:
   *  a forced cycle attempt dies in fetch and the title turns "Offline —",
   *  so a later "up to date" can only mean a post-reconnect cycle. */
  async goOffline(): Promise<void> {
    await this.context.setOffline(true);
    this.offline = true;
    await this.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await this.waitForPhase(PHASE.offline, `${this.name}: the offline cut to register on the chip`);
  }

  /** Restores the network and lands the reconnect cycle. */
  async goOnline(): Promise<void> {
    await this.context.setOffline(false);
    this.offline = false;
    await this.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await this.waitForPhase(PHASE.synced, `${this.name}: the reconnect sync cycle to land`);
  }

  /** The page's clock — a marker for waitForEditDrained. */
  async now(): Promise<number> {
    return this.page.evaluate(() => Date.now());
  }

  /**
   * Drives an edit to rest: online, a forced cycle ships whatever is dirty
   * (it captures the live editor first, so even words still inside the
   * capture debounce go out); offline, the persist stamp is the whole
   * truth — nothing can upload until the test reconnects.
   */
  async settle(marker: number): Promise<void> {
    if (this.offline) {
      await expect
        .poll(
          async () => this.page.evaluate(() => Number(document.body.dataset.lastSavedAt ?? 0)),
          {
            timeout: 15_000,
            message: `${this.name}: the edit to reach the model`,
          },
        )
        .toBeGreaterThan(marker);
      return;
    }
    await this.forceSync();
  }

  /** Reloads the device's page — the model comes back from its own store,
   *  the recorder re-arms, and a signed-in device lands its boot cycle. */
  async reload(): Promise<void> {
    await this.page.reload();
    await expect(this.page.locator(TAB).first()).toBeAttached();
    await waitForAppReady(this.page);
    await this.page.evaluate(installRecorder);
    if (this.account && !this.offline) {
      await this.waitForPhase(PHASE.synced, `${this.name}: the boot sync cycle to land`);
    }
  }

  // --- notes ---------------------------------------------------------------

  /**
   * Creates a note through the real + door and waits for it to take the
   * stage. `plain` (the default) is the bare + button; the other kinds go
   * through the type menu.
   */
  async addNote(kind: NoteKind = 'plain'): Promise<void> {
    const before = await this.page.locator(TAB).count();
    if (kind === 'plain') {
      await this.page.locator('#addTab').click();
    } else {
      await this.page.locator('#addTabTypeMenu').click();
      await expect(this.page.locator('#addTabTypeMenuPopover')).toBeVisible();
      await this.page
        .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: KIND_MENU_LABEL[kind] })
        .click();
    }
    await expect(this.page.locator(TAB), `${this.name}: the new tab to join the strip`).toHaveCount(
      before + 1,
    );
    await expect(this.page.locator(ACTIVE_TAB)).toHaveCount(1);
    if (kind === 'drawing') {
      await expect(this.page.locator('#note .excalidraw')).toBeVisible({ timeout: 20_000 });
    } else if (kind !== 'plain') {
      await expect(this.page.locator(EDITOR)).toBeVisible();
    }
  }

  /**
   * Opens the note titled `title` (no-op when it is already the active
   * tab). A peek that opens on the click is noted by the recorder and
   * dismissed, so a test can keep driving and assert on `uiLog().modals`.
   */
  async openNote(title: string): Promise<void> {
    const active = (
      await this.page.locator(`${ACTIVE_TAB} .tab-strip-title`).textContent()
    )?.trim();
    if (active === title) return;
    await this.tab(title).click();
    await expect(this.page.locator(`${ACTIVE_TAB} .tab-strip-title`)).toHaveText(title);
    await this.dismissPeek();
  }

  private async dismissPeek(): Promise<void> {
    const peek = this.page.locator('#unseenModal.in');
    if (await peek.count()) {
      await peek.locator('.snap-foot [data-dismiss="modal"]').click();
      await expect(this.page.locator('#unseenModal')).not.toHaveClass(/in/);
    }
  }

  /**
   * Types `text` into the note titled `title` through the real editor.
   * `at` places the caret first ('end' by default — the common append).
   * By default the edit's own pipeline is then waited out (the words are
   * in the model AND uploaded); `{ settle: false }` returns the instant the
   * last key lands — for races that must start inside the capture window.
   */
  async editNote(
    title: string,
    text: string,
    opts: { at?: CaretSpot; settle?: boolean } = {},
  ): Promise<void> {
    const marker = await this.now();
    await this.openNote(title);
    await this.placeCaret(opts.at ?? 'end');
    await this.page.keyboard.type(text);
    if (opts.settle !== false) await this.settle(marker);
  }

  /** Types into the note that is already on stage (the tab `addNote` just
   *  opened, or any note the test knows is active) — the caret placed
   *  first like `editNote`, the same settle rule. */
  async typeInOpenNote(
    text: string,
    opts: { at?: CaretSpot; settle?: boolean } = {},
  ): Promise<void> {
    const marker = await this.now();
    await this.placeCaret(opts.at ?? 'end');
    await this.page.keyboard.type(text);
    if (opts.settle !== false) await this.settle(marker);
  }

  /** Continues typing wherever the caret is — no click, no caret move. */
  async type(text: string): Promise<void> {
    await this.page.keyboard.type(text);
  }

  private async placeCaret(at: CaretSpot): Promise<void> {
    const editor = this.page.locator(EDITOR);
    await editor.click();
    await this.page.keyboard.press(at === 'start' ? 'Control+Home' : 'Control+End');
  }

  /**
   * Renames through the strip's own inline editor (double-click → type →
   * Enter). Returns once the strip shows the new name.
   */
  async rename(from: string, to: string): Promise<void> {
    await this.renameTab(this.tab(from), to);
  }

  /** Renames the tab on stage — for a fresh note whose derived title the
   *  test never wants to compute. */
  async renameActive(to: string): Promise<void> {
    await this.renameTab(this.page.locator(ACTIVE_TAB), to);
  }

  private async renameTab(tab: Locator, to: string): Promise<void> {
    await tab.dblclick();
    await this.page.keyboard.press('Control+a');
    await this.page.keyboard.type(to);
    await this.page.keyboard.press('Enter');
    await expect(this.tab(to), `${this.name}: the renamed tab to show`).toBeVisible();
  }

  /**
   * Closes the tab through its × — to the trash when the note has words
   * (restorable), a plain close when it is blank. The tab is remembered as
   * departed-by-request, so it is never read as a ghost.
   */
  async closeNote(title: string): Promise<void> {
    const tab = this.tab(title);
    const id = await tab.getAttribute('data-tab-id');
    if (id) this.departedIds.add(id);
    await tab.locator('.tab-strip-close').click();
    await expect(tab, `${this.name}: "${title}" to leave the strip`).toHaveCount(0);
  }

  /**
   * Brings a trashed note back through History's trash view — the user's
   * only door to the grave. Returns once the tab is back on the strip.
   */
  async restoreFromTrash(title: string): Promise<void> {
    await this.page.locator('#snapshotsButton').click();
    await expect(this.page.locator('#snapshotsModal')).toHaveClass(/in/);
    await this.page.locator('#snapshotSegment .snap-seg-btn[data-seg="trash"]').click();
    const row = this.page.locator('#snapshotsList .snap-item.is-trash', { hasText: title }).first();
    await expect(row).toBeVisible();
    await row.locator('.snap-row').click();
    await expect(row.locator('.snap-detail')).toBeVisible();
    await row.locator('[data-sheet-action="restore"]').click();
    await expect(this.page.locator('#toast')).toContainText('back');
    await this.page.locator('#snapshotsModal .snap-head .close').click();
    await expect(this.page.locator('#snapshotsModal')).not.toHaveClass(/in/);
    await expect(this.tab(title), `${this.name}: "${title}" to return to the strip`).toBeVisible();
  }

  // --- drawing -------------------------------------------------------------

  /** The interactive canvas of the open drawing note. */
  drawingCanvas(): Locator {
    return this.page.locator('#note .excalidraw canvas.interactive');
  }

  /**
   * Draws one rectangle with the mouse on the live canvas. The focus
   * click lands first and the pencil is the fresh canvas's default tool,
   * so that click may leave a one-point dot stroke beside the rectangle —
   * both are elements like any other to the merge.
   *
   * `box` places the shape inside the canvas as fractions of its size.
   */
  async drawRectangle(box = { x: 0.3, y: 0.3, w: 0.4, h: 0.3 }): Promise<void> {
    const canvas = this.drawingCanvas();
    await expect(canvas).toBeVisible();
    const bounds = await canvas.boundingBox();
    if (!bounds) throw new Error(`${this.name}: the drawing canvas has no box`);
    await this.page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await this.page.keyboard.press('r');
    await this.page.mouse.move(bounds.x + bounds.width * box.x, bounds.y + bounds.height * box.y);
    await this.page.mouse.down();
    await this.page.mouse.move(
      bounds.x + bounds.width * (box.x + box.w),
      bounds.y + bounds.height * (box.y + box.h),
      { steps: 8 },
    );
    await this.page.mouse.up();
  }

  /**
   * The drawing note's visible elements as this device's store holds them
   * — the same rows the sync pipeline ships. The store lags the live
   * canvas by the announce + persist debounces, so callers poll.
   */
  async drawingElements(title?: string): Promise<DrawingElement[]> {
    let tabId: string | null = null;
    if (title) {
      await this.openNote(title);
      tabId = await this.activeTabId();
    }
    return this.page.evaluate((id) => {
      return new Promise<DrawingElement[]>((resolve, reject) => {
        const open = indexedDB.open('padify');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('notes', 'readonly');
          const rows: DrawingElement[] = [];
          const cursor = tx.objectStore('notes').openCursor();
          cursor.onerror = () => {
            db.close();
            reject(cursor.error);
          };
          cursor.onsuccess = () => {
            const entry = cursor.result;
            if (!entry) {
              db.close();
              resolve(rows);
              return;
            }
            const row = entry.value as { id: string; content: string; noteType?: string };
            if (row.noteType === 'drawing' && (id === null || row.id === id)) {
              try {
                const scene = JSON.parse(row.content) as {
                  elements?: Array<{
                    id: string;
                    type: string;
                    isDeleted?: boolean;
                    text?: string;
                  }>;
                };
                for (const element of scene.elements ?? []) {
                  if (!element.isDeleted) {
                    rows.push({ id: element.id, type: element.type, text: element.text ?? '' });
                  }
                }
              } catch {
                /* not a scene this build reads — nothing to list */
              }
            }
            entry.continue();
          };
        };
      });
    }, tabId);
  }

  // --- the sketch pad ------------------------------------------------------

  /** Waits until the open drawing's store holds exactly `count` elements. */
  async waitForDrawingCount(count: number, timeout = 20_000): Promise<void> {
    await expect
      .poll(async () => (await this.drawingElements()).length, {
        timeout,
        message: `${this.name}: the drawing to hold ${count} elements`,
      })
      .toBe(count);
  }

  async close(): Promise<void> {
    await this.context.close();
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

// ---------------------------------------------------------------------------
// The pair — the suite's standard opening
// ---------------------------------------------------------------------------

export interface Pair {
  account: TestAccount;
  A: Actor;
  B: Actor;
  /** Closes both devices. Assertions belong to the test, not the teardown. */
  close(): Promise<void>;
}

/**
 * Two devices on one fresh account: A signs up (the account's first
 * device), B signs in — a clean second device that has never seen the
 * account before.
 */
export async function twoPeople(browser: Browser): Promise<Pair> {
  const A = await Actor.create(browser, 'A', 'sign-up');
  let b: Actor;
  try {
    b = await Actor.create(browser, 'B', A.account);
  } catch (error) {
    await A.close().catch(() => undefined);
    throw error;
  }
  return {
    account: A.account!,
    A,
    B: b,
    close: async () => {
      await Promise.all([A.close(), b.close()]);
    },
  };
}

// ---------------------------------------------------------------------------
// Convergence and the "nothing unwanted" assertions
// ---------------------------------------------------------------------------

function sameTitles(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((title, index) => title === b[index]);
}

/** A one-line diff of what each device sees — the failure message. */
function describeViews(actors: Actor[], views: string[][]): string {
  const union = new Set<string>(views.flat());
  return actors
    .map((actor, index) => {
      const view = views[index]!;
      const elsewhere = new Set(views.filter((_, other) => other !== index).flat());
      const onlyHere = view.filter((title) => !elsewhere.has(title));
      const missingHere = [...union].filter((title) => !view.includes(title));
      return (
        `${actor.name} sees [${view.join(', ')}]` +
        (onlyHere.length ? ` — only here: ${onlyHere.join(', ')}` : '') +
        (missingHere.length ? ` — missing: ${missingHere.join(', ')}` : '')
      );
    })
    .join('\n  ');
}

/**
 * Polls until every actor's strip shows the same titles in the same order.
 * Each round that finds them apart forces one sync cycle on every online
 * actor (the app's own Sync now button) and looks again — convergence is
 * driven, not hoped for. Offline actors are left alone: they converge when
 * the test brings them back.
 *
 * Resolves with the agreed titles. On timeout the message carries each
 * device's view and what only it has / what it lacks.
 */
export async function waitForConvergence(
  actors: Actor[],
  opts: { timeout?: number } = {},
): Promise<string[]> {
  const timeout = opts.timeout ?? 60_000;
  const deadline = Date.now() + timeout;
  for (let round = 0; ; round += 1) {
    const views: string[][] = [];
    for (const actor of actors) views.push(await actor.noteTitles());
    if (views.every((view) => sameTitles(view, views[0]!))) return views[0]!;
    if (Date.now() > deadline) {
      throw new Error(
        `the devices did not converge in ${timeout}ms (${round} driven rounds):\n  ` +
          describeViews(actors, views),
      );
    }
    for (const actor of actors) {
      if (actor.offline) continue;
      await actor.forceSync();
    }
  }
}

/**
 * Waits until every actor's drawing store holds the same elements (by id).
 * Driven like waitForConvergence: a round that finds them apart syncs the
 * online actors and looks again.
 */
export async function waitForDrawingConvergence(
  actors: Actor[],
  opts: { timeout?: number; note?: string } = {},
): Promise<string[]> {
  const timeout = opts.timeout ?? 60_000;
  const deadline = Date.now() + timeout;
  for (let round = 0; ; round += 1) {
    const views: string[][] = [];
    for (const actor of actors) {
      views.push((await actor.drawingElements(opts.note)).map((element) => element.id).sort());
    }
    if (views.every((view) => sameTitles(view, views[0]!))) return views[0]!;
    if (Date.now() > deadline) {
      throw new Error(
        `the drawings did not converge in ${timeout}ms (${round} driven rounds):\n  ` +
          actors
            .map(
              (actor, index) =>
                `${actor.name} holds ${views[index]!.length} element(s): ` +
                `[${views[index]!.join(', ')}]`,
            )
            .join('\n  '),
      );
    }
    for (const actor of actors) {
      if (actor.offline) continue;
      await actor.forceSync();
    }
  }
}

/**
 * The bar for a device: no conflict badge on the strip, no review sheet
 * open, and no toast about a parked conflict in everything it showed.
 */
export async function expectNoConflicts(actor: Actor): Promise<void> {
  await expect(actor.conflictBadges(), `${actor.name}: conflict badges on the strip`).toHaveCount(
    0,
  );
  await expect(
    actor.page.locator('#conflictModal'),
    `${actor.name}: the review sheet is open`,
  ).not.toHaveClass(/in/);
  const log = await actor.uiLog();
  const parked = log.toasts.find((toast) => CONFLICT_TOAST.test(toast));
  expect(parked, `${actor.name}: a toast about a conflict fired`).toBeUndefined();
  expect(
    log.modals.filter((open) => open.id === 'conflictModal'),
    `${actor.name}: the review sheet opened`,
  ).toEqual([]);
}

/**
 * No tab appeared on the strip and then left without the actor asking.
 * The timeline is the recorder's; a departure is legitimate only for a tab
 * the actor closed through `closeNote`. The device's own boot seed is
 * exempt: it is the one blank note the seed-twin rule drops by design when
 * the account already holds notes (docs/SYNC-RELIABILITY.md D1).
 *
 * Resolves with the ghosts so a test can name them in its own message.
 */
export async function ghostTabs(actor: Actor): Promise<Array<{ id: string; title: string }>> {
  const log = await actor.uiLog();
  const last = log.strip[log.strip.length - 1];
  const live = new Set((last?.tabs ?? []).map((tab) => tab.id));
  const seen = new Map<string, string>();
  for (const snapshot of log.strip) {
    for (const tab of snapshot.tabs) if (!seen.has(tab.id)) seen.set(tab.id, tab.title);
  }
  const boot = new Set(log.bootIds);
  return [...seen]
    .filter(([id]) => !live.has(id) && !actor.departedIds.has(id) && !boot.has(id))
    .map(([id, title]) => ({ id, title }));
}

/** Asserts `ghostTabs` is empty. */
export async function expectNoGhostTabs(actor: Actor): Promise<void> {
  const ghosts = await ghostTabs(actor);
  expect(ghosts, `${actor.name}: tabs that appeared and left on their own`).toEqual([]);
}

/** The zero-uncaught-page-error bar for an actor's device. */
export async function expectNoPageErrors(actor: Actor): Promise<void> {
  expect(actor.errors, `${actor.name}: uncaught page errors`).toEqual([]);
}

/** Runs every per-device bar: no conflicts, no ghosts, no page errors. */
export async function expectClean(actor: Actor): Promise<void> {
  await expectNoConflicts(actor);
  await expectNoGhostTabs(actor);
  await expectNoPageErrors(actor);
}

/** Collapse whitespace for comparisons. */
export function words(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}
