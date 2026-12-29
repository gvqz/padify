/**
 * The tasks hub — the Reminders page (the aggregated views).
 *
 * One page, one sidebar. The sidebar (search, Today / Scheduled / All /
 * Flagged / Completed with counts, My Lists — the task notes — and the
 * calendar card) is the feature's whole navigation; the pane renders
 * the open view. Every row belongs to a task note, so the hub is a
 * VIEWER with teeth — completing, the inline editor, moving between
 * lists and deleting all write through the aggregate into their notes;
 * clicking a row's origin (its list dot) opens that note on the row.
 *
 * The page takes over the editor column while a note stays selected
 * underneath; `body.tasks-hub-open` stands the notes rail down so the
 * page spans the app. Phones (<820px) collapse the sidebar into a
 * drawer behind the head's menu button, with a backdrop.
 *
 * The page is a registered dismissable LAYER: Escape and outside clicks
 * close it — except while an inner consumer (the inline editor, a
 * popover, the calendar's add field) is open, which consume their own.
 * Popovers render into the body-level portal and position themselves
 * fixed (portal-popover.ts) — anchored popovers inside the page's
 * overflow-hidden wells painted themselves out of existence once; never
 * again.
 */

import { registerLayer } from '../../../ui/behavior/layers';
import { portalPopoverToAnchor } from '../../../ui/behavior/portal-popover';
import {
  popBackSurface,
  pushBackSurface,
  type BackSurface,
} from '../../../ui/behavior/back-navigation';
import { getTabManager } from '../../../tabs';
import { closeTabRailDrawer } from '../../../tab-rail-drawer';
import { confirmDialog } from '../../../ui/dialog';
import { showToast } from '../../../ui/toast';
import { ICONS } from '../note/icons';
import {
  completedToggle,
  editor as editorMarkup,
  emptyStateFor,
  isoDayKey,
  moveMenu,
  rowChips,
  section as sectionMarkup,
  taskRow,
  whenPopover,
  type ListRef,
} from '../note/rows';
import { parseQuickAdd } from '../note/nl-dates';
import {
  dateAndTimeToIso,
  formatDueChip,
  formatReminderChip,
  isoToDateAndTime,
  quickPresetIso,
} from '../note/dates';
import type { Task } from '../note/content';
import { taskNotes, type AggSection, type AggTask, type HubViewId } from './aggregate';
import { escapeHtml } from '../../../lib/escape';
import { dismissReminderToasts } from './toasts';
import { revealTaskRowOnLivePage } from '../note/surface';
import {
  calendarQuickAddOpen,
  closeCalendarQuickAdd,
  initTasksCalendar,
  renderTasksCalendar,
} from './calendar';

export type HubView = HubViewId | 'search' | 'calendar';

const HUB_BODY_CLASS = 'tasks-hub-open';
const DRAWER_BODY_CLASS = 'tasks-drawer-open';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let initialized = false;
let view: HubView | null = null;
let searchQuery = '';
/** The view the search came from — clearing the field returns there. */
let preSearchView: HubView = 'today';
let editingId: string | null = null;
/** The open page's Back-button presence (behavior/back-navigation.ts);
 *  null while closed. */
let hubBackSurface: BackSurface | null = null;
let completedExpanded = false;

/** What the quick-add's chips know before the task exists. */
interface ComposerDraft {
  dueDate: string;
  flagged: boolean;
}

const DEFAULT_DRAFT: ComposerDraft = {
  dueDate: '',
  flagged: false,
};
let draft: ComposerDraft = { ...DEFAULT_DRAFT };

let whenTarget: { kind: 'draft' } | { kind: 'task'; id: string } | null = null;
let whenMode: 'date' | 'remind' = 'date';
/** The month the popover's grid shows (prev/next walks it). */
let whenView: { year: number; month: number } = { year: 0, month: 0 };
let moveTargetId: string | null = null;

const whenPop = document.createElement('div');
const movePop = document.createElement('div');
const targetMenu = document.createElement('div');

type HubListener = (view: HubView | null) => void;
const listeners = new Set<HubListener>();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function emit(): void {
  for (const listener of listeners) listener(view);
}

/** Opens the page on a view (or switches views). */
export function openTasksHub(next: HubView): void {
  const hub = hubEl();
  // The page rides the editor column (#textareaContainer) — while the
  // editor floats in a PiP window the markup is in the other document,
  // and this window has nothing to open. No-op beats a throw.
  if (!hub) return;
  if (next !== 'search') {
    view = next;
    preSearchView = next;
    searchQuery = '';
  } else {
    view = next;
  }
  hub.hidden = false;
  document.body.classList.add(HUB_BODY_CLASS);
  // The page is a room — Back closes it before Back ever leaves the
  // app. A view SWITCH through the same door is not a second room: the
  // marker stays until closeTasksHub pops it.
  if (!hubBackSurface) {
    const surface: BackSurface = {
      close: () => {
        closeTasksHub();
      },
    };
    hubBackSurface = surface;
    pushBackSurface(surface);
  }
  completedExpanded = false;
  editingId = null;
  closePopovers();
  closeDrawer();
  const input = sidebarSearchInput();
  if (input && input.value !== searchQuery) input.value = '';
  renderHub();
  // The composer is where the typing goes — desktop only, so phones
  // don't grow a keyboard uninvited.
  if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
    composerInput().focus();
  }
  emit();
}

/** Returns to the note underneath. */
export function closeTasksHub(): void {
  if (view === null) return;
  view = null;
  // The room's Back marker leaves with the room.
  if (hubBackSurface) {
    popBackSurface(hubBackSurface);
    hubBackSurface = null;
  }
  searchQuery = '';
  editingId = null;
  closePopovers();
  closeDrawer();
  const hub = hubEl();
  if (hub) hub.hidden = true;
  document.body.classList.remove(HUB_BODY_CLASS);
  const input = sidebarSearchInput();
  if (input) input.value = '';
  const manager = getTabManager();
  if (manager) {
    // The note the user left is still selected — put the caret back.
    manager.focusEditor();
  }
  // The doors' aria-expanded follows the page state (renderHub syncs on
  // open; a close has no render of its own — sync here).
  renderSidebar();
  emit();
}

/** Opens a note (list rows, origin chips, the calendar, reminder
 * toasts) — closing the page first, then landing on the DATED ROW when
 * the gesture named a task (D1(c)): the note opens centered on the
 * reminder's row, bloomed once, instead of at its top for the user to
 * scan. */
export function openNoteFromTasks(noteId: string, taskId?: string): void {
  closeTasksHub();
  getTabManager()?.switchTo(noteId);
  if (taskId) {
    revealTaskRowOnLivePage(noteId, taskId);
  }
}

export function isTasksHubOpen(): boolean {
  return view !== null;
}

export function currentTasksHubView(): HubView | null {
  return view;
}

export function onTasksHubChanged(listener: HubListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The shared Ctrl+F door: opens the page on its Search view and hands
 * the typing to the sidebar's filter field — the chord every other
 * note kind spends on the find bar, spent on the surface the task list
 * already searches with (its body is rows, not prose).
 */
export function openTasksSearch(): void {
  openTasksHub('search');
  const input = sidebarSearchInput();
  if (input) {
    input.focus();
    input.select();
  }
}

/** The sidebar's filter field drives this — typing lives in the search view. */
export function setTasksHubSearch(query: string): void {
  if (!hubEl()) return; // the editor floats — this window has no page
  searchQuery = query;
  if (query.trim() === '') {
    // Clearing the field goes BACK, not out: the view the user searched
    // from is still the context (the old close-on-clear read as the
    // page vanishing under the typing).
    if (view === 'search') {
      view = preSearchView;
      renderHub();
      emit();
    }
    return;
  }
  const wasOpen = view !== null;
  if (view !== 'search') preSearchView = view ?? 'today';
  view = 'search';
  const hub = hubEl();
  if (!hub) return;
  hub.hidden = false;
  if (!wasOpen) {
    document.body.classList.add(HUB_BODY_CLASS);
    if (!hubBackSurface) {
      const surface: BackSurface = {
        close: () => {
          closeTasksHub();
        },
      };
      hubBackSurface = surface;
      pushBackSurface(surface);
    }
    editingId = null;
    completedExpanded = false;
  }
  renderHub();
  emit();
}

/** Re-render the open view (the aggregate moved). */
export function refreshTasksHub(): void {
  if (view !== null) {
    renderHub();
  }
}

// ---------------------------------------------------------------------------
// Init + binding
// ---------------------------------------------------------------------------

export function initTasksHub(): void {
  if (initialized) return;
  initialized = true;

  for (const pop of [whenPop, movePop, targetMenu]) {
    pop.className = pop === whenPop ? 'tk-when' : 'tk-menu';
    pop.hidden = true;
  }

  // The page is a dismissable layer: Escape/outside closes it — unless
  // an inner consumer (editor, popover) is open, which own their
  // Escape. The sidebar's close button and the topbar calendar doors
  // are the page's TRIGGERS: they must count as inside the region,
  // because the registry's outside-click sweep runs AFTER opener
  // handlers — a trigger outside the region would close the page its
  // own click had just opened (the sweep and the open race on the same
  // bubbling click). The portal counts too: a popover inside it is
  // part of the page.
  const triggerElements = [
    hubEl(),
    document.getElementById('tkhPortal'),
    // Every calendar door — the notes rail's head AND the topbar's
    // corner. A door missing here gets its opening click swept closed
    // the moment the page opens.
    ...document.querySelectorAll<HTMLElement>('[data-rail-calendar]'),
  ].filter((el): el is HTMLElement => el !== null);
  registerLayer({
    elements: triggerElements,
    isOpen: () => {
      // Null while the editor floats in a PiP window — a page that is
      // not in this document can never read as open (the sweep
      // consults this on every pointerdown).
      const hub = hubEl();
      return hub !== null && !hub.hidden && innerConsumersClosed();
    },
    setOpen: (open) => {
      if (!open) closeTasksHub();
    },
  });

  bindSidebar();
  bindRows();
  bindQuickAdd();
  bindPopovers();
  initTasksCalendar({ quickAddOnDay });

  // Delegated: every close affordance inside the page (the sidebar's
  // close button, the head's back arrow) — the markup re-renders.
  hubEl()?.addEventListener('click', (event) => {
    const through = event.target as HTMLElement | null;
    if (through?.closest('[data-hub-close]')) closeTasksHub();
  });

  // Escape while an inner consumer is open never reaches the layer
  // sweep (its isOpen is false): popovers first, then the editor, then
  // the drawer, then the calendar's add field.
  hubEl()?.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!innerConsumersClosed()) {
      if (!popoverClosed()) {
        closePopovers();
      } else if (editingId) {
        closeEditor(false);
      } else if (drawerOpen()) {
        closeDrawer();
      } else {
        closeCalendarQuickAdd();
      }
      event.stopPropagation();
    }
  });

  // Outside clicks close open popovers (the layer sweep handles the page).
  document.addEventListener('click', (event) => {
    if (popoverClosed()) return;
    const target = event.target instanceof Element ? event.target : null;
    // A click whose target the click itself destroyed (the popover
    // re-rendered its grid mid-bubble) is not an outside click.
    if (target && !target.isConnected) return;
    if (
      target &&
      (whenPop.contains(target) ||
        movePop.contains(target) ||
        targetMenu.contains(target) ||
        target.closest('[data-quickadd],.tk-editor-chips,.tk-rowtools,#tkhTarget'))
    ) {
      return;
    }
    closePopovers();
  });

  // The aggregate moves → the open view re-renders (unless an inner
  // consumer holds the DOM: the inline editor mid-edit, or a when-
  // popover over a task row — a day pick must not rebuild the view out
  // from under the open grid; the close re-syncs).
  taskNotes.onChange(() => {
    if (editingId === null && whenTarget === null) refreshTasksHub();
  });
}

function innerConsumersClosed(): boolean {
  // The calendar's add field counts too — Escape puts it away before
  // the page may close.
  return popoverClosed() && editingId === null && !calendarQuickAddOpen() && !drawerOpen();
}

function hubEl(): HTMLElement | null {
  // Nullable on purpose: the page rides the editor column, and a PiP
  // float moves that column (page inside) into another document — every
  // entry point must tolerate the markup being absent from THIS one.
  return document.getElementById('tasksHub');
}

function composerInput(): HTMLInputElement {
  const el = hubEl()?.querySelector<HTMLInputElement>('.tkh-quickadd [data-composer-input]');
  if (!el) throw new Error('Tasks hub markup missing [data-composer-input]');
  return el;
}

function sidebarSearchInput(): HTMLInputElement | null {
  return hubEl()?.querySelector<HTMLInputElement>('#tkhSearchInput') ?? null;
}

// ---------------------------------------------------------------------------
// The sidebar
// ---------------------------------------------------------------------------

function bindSidebar(): void {
  const hub = hubEl();
  if (!hub) return;

  // The calendar doors — the topbar's corner button AND the notes
  // rail's head chip — open the page on its calendar view (or close it
  // when that view is already showing). The doors are registered layer
  // triggers (initTasksHub), so their click never gets swept shut.
  document.querySelectorAll<HTMLButtonElement>('[data-rail-calendar]').forEach((door) => {
    door.addEventListener('click', () => {
      if (isTasksHubOpen() && currentTasksHubView() === 'calendar') {
        closeTasksHub();
        return;
      }
      // Phones reach this door through the notes drawer — the page
      // takes the whole stage, so the drawer (and its backdrop) stands
      // down with it.
      closeTabRailDrawer();
      openTasksHub('calendar');
      closeDrawer();
    });
  });

  // Destination rows.
  hub.querySelector('#tkhSideNav')?.addEventListener('click', (event) => {
    const item = (event.target as Element).closest<HTMLElement>('[data-view]');
    if (!item) return;
    const next = item.dataset.view as HubView;
    if (isTasksHubOpen() && currentTasksHubView() === next) {
      closeTasksHub();
    } else {
      openTasksHub(next);
    }
    closeDrawer();
  });

  // The calendar card (same door semantics as the topbar's).
  hub.querySelector('.tkh-nav-calendar')?.addEventListener('click', (event) => {
    const item = (event.target as Element).closest<HTMLElement>('[data-view]');
    if (!item) return;
    if (isTasksHubOpen() && currentTasksHubView() === 'calendar') {
      closeTasksHub();
    } else {
      openTasksHub('calendar');
    }
    closeDrawer();
  });

  // A list opens its note (on nothing in particular — the note IS the
  // list page).
  hub.querySelector('#tkhSideLists')?.addEventListener('click', (event) => {
    const row = (event.target as Element).closest<HTMLElement>('[data-list-open]');
    if (!row) return;
    openNoteFromTasks(row.dataset.listOpen ?? '');
  });

  // The no-lists rescue (+ the empty view's create button): the first
  // list is born and the editor opens on it for naming.
  hub.addEventListener('click', (event) => {
    if ((event.target as Element).closest('[data-action="create-list"]')) {
      void createFirstList();
    }
  });

  // Search.
  const input = sidebarSearchInput();
  const clear = hub.querySelector<HTMLElement>('#tkhSearchClear');
  input?.addEventListener('input', () => {
    if (clear) clear.hidden = input.value === '';
    setTasksHubSearch(input.value);
  });
  clear?.addEventListener('click', () => {
    if (input) {
      input.value = '';
      input.focus();
    }
    if (clear) clear.hidden = true;
    setTasksHubSearch('');
  });
  input?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && input.value) {
      event.stopPropagation();
      input.value = '';
      clear?.setAttribute('hidden', 'true');
      setTasksHubSearch('');
    }
  });

  // The phone drawer: the head's menu button + the backdrop.
  hub.querySelector('#tkhSideButton')?.addEventListener('click', () => {
    setDrawerOpen(!drawerOpen());
  });
  hub.querySelector('#tkhDrawerBackdrop')?.addEventListener('click', () => closeDrawer());
}

function drawerOpen(): boolean {
  return document.body.classList.contains(DRAWER_BODY_CLASS);
}

function setDrawerOpen(open: boolean): void {
  document.body.classList.toggle(DRAWER_BODY_CLASS, open);
  const hub = hubEl();
  const backdrop = hub?.querySelector<HTMLElement>('#tkhDrawerBackdrop');
  if (backdrop) backdrop.hidden = !open;
  const button = hub?.querySelector<HTMLButtonElement>('#tkhSideButton');
  button?.setAttribute('aria-expanded', String(open));
}

function closeDrawer(): void {
  if (drawerOpen()) setDrawerOpen(false);
}

/** Re-renders the sidebar's truth: counts, lists, the active view. */
function renderSidebar(): void {
  const hub = hubEl();
  if (!hub) return;
  const now = new Date();
  const counts = taskNotes.smartCounts(now);

  hub.querySelectorAll<HTMLElement>('.tkh-nav-count').forEach((badge) => {
    const key = badge.dataset.count;
    if (key === 'calendar') {
      // The calendar card's badge: today's date number.
      badge.textContent = String(now.getDate());
      badge.hidden = false;
      return;
    }
    const value = counts[key as keyof typeof counts] ?? 0;
    badge.textContent = value > 0 ? String(value) : '';
    badge.hidden = value === 0;
  });

  hub.querySelectorAll<HTMLElement>('.tkh-nav-item[data-view]').forEach((item) => {
    const active = item.dataset.view === view;
    item.classList.toggle('is-active', active);
    item.setAttribute('aria-selected', String(active));
  });

  const rowsEl = hub.querySelector<HTMLElement>('#tkhSideLists');
  if (rowsEl) {
    const lists = taskNotes.lists();
    const listCounts = taskNotes.listCounts();
    rowsEl.innerHTML = lists
      .map(
        (list) =>
          `<button type="button" class="tkh-nav-item tkh-list-row tk-c-${list.color}" data-list-open="${escapeHtml(
            list.id,
          )}" title="Open ${escapeHtml(list.name)}"><span class="tk-dot" aria-hidden="true"></span><span class="tkh-nav-label">${escapeHtml(
            list.name,
          )}</span><span class="tkh-nav-count">${listCounts.get(list.id) ?? 0}</span></button>`,
      )
      .join('');
    hub.querySelector('.tkh-side-lists')?.classList.toggle('is-empty', lists.length === 0);
  }

  // The topbar doors' badge: how much needs attention today.
  document.querySelectorAll<HTMLElement>('[data-rail-calendar-dot]').forEach((calendarDot) => {
    const todayCount = counts.today;
    calendarDot.textContent = todayCount > 0 ? String(todayCount) : '';
    calendarDot.hidden = todayCount === 0;
  });
  document.querySelectorAll<HTMLButtonElement>('[data-rail-calendar]').forEach((calendarButton) => {
    const todayCount = counts.today;
    calendarButton.classList.toggle('has-attention', todayCount > 0);
    calendarButton.setAttribute('aria-expanded', String(view === 'calendar'));
    calendarButton.setAttribute(
      'aria-label',
      todayCount > 0
        ? `Open the reminders calendar — ${todayCount} due today`
        : 'Open the reminders calendar',
    );
  });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderHub(): void {
  const now = new Date();
  const hub = hubEl();
  if (!hub) return; // the editor floats — nothing to paint here
  const title = hub.querySelector<HTMLElement>('#tkhTitle')!;
  const subtitle = hub.querySelector<HTMLElement>('#tkhSubtitle');
  const count = hub.querySelector<HTMLElement>('#tkhCount')!;
  const actions = hub.querySelector<HTMLElement>('#tkhActions')!;
  const listPage = hub.querySelector<HTMLElement>('#tkhListPage')!;
  const calPage = hub.querySelector<HTMLElement>('#tkhCalendar')!;
  const sectionsEl = hub.querySelector<HTMLElement>('#tkhSections')!;
  const emptyEl = hub.querySelector<HTMLElement>('#tkhEmpty')!;
  const targetChip = hub.querySelector<HTMLElement>('#tkhTarget')!;

  renderSidebar();

  const searching = view === 'search';
  if (view === 'calendar') {
    // The calendar is a PAGE, not a subview: the hub's own title/count
    // stand down (the page paints its own toolbar — back arrow, the big
    // month label, the Day/Week/Month/Year modes, prev/Today/next), and
    // .is-calendar lets the CSS give the grid the full height instead of
    // a scrolling document — and keeps the composer bar off the page
    // (the day pane's inline add is how reminders land on a day). The
    // page carries its own sidebar (lists, the day inspector, the mini
    // month), so the hub sidebar stands down on desktop too — one
    // sidebar per screen, the old rail's rule.
    hub.classList.add('is-calendar');
    listPage.hidden = true;
    calPage.hidden = false;
    title.textContent = 'Calendar';
    if (subtitle) subtitle.textContent = '';
    count.textContent = String(taskNotes.smartCounts(now).today);
    actions.innerHTML = '';
    // The calendar owns its empty states (the day pane's, the zero-list
    // sidebar copy) — the hub's must stand down, or a view that rendered
    // it empty earlier (Today with nothing due) leaves its "Nothing due
    // today" panel parked under the grid, squeezing every row.
    emptyEl.hidden = true;
    emptyEl.innerHTML = '';
    renderTasksCalendar();
    renderTargetChip(targetChip);
    return;
  }

  hub.classList.remove('is-calendar');
  listPage.hidden = false;
  calPage.hidden = true;

  const result = searching
    ? taskNotes.search(searchQuery)
    : taskNotes.sectionsFor((view ?? 'today') as HubViewId, now);
  const sections: AggSection[] = result.sections;
  const completed = view === 'completed' ? [] : result.completed;
  const activeTotal = sections.reduce((sum, entry) => sum + entry.rows.length, 0);
  const listFor = (row: AggTask): ListRef => row.note;

  title.textContent = searching
    ? 'Search'
    : view === 'today'
      ? 'Today'
      : view === 'scheduled'
        ? 'Scheduled'
        : view === 'all'
          ? 'All'
          : view === 'flagged'
            ? 'Flagged'
            : 'Completed';
  count.textContent = activeTotal > 0 ? `${activeTotal}` : '';
  if (subtitle) {
    if (searching) {
      subtitle.textContent = searchQuery.trim() ? `Matching “${searchQuery.trim()}”` : '';
    } else if (view === 'today') {
      const dateStr = new Intl.DateTimeFormat(undefined, {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
      }).format(now);
      subtitle.textContent =
        completed.length > 0 ? `${dateStr} · ${completed.length} done today` : dateStr;
    } else if (view === 'scheduled') {
      subtitle.textContent = 'Timeline across your lists';
    } else if (view === 'all') {
      const listTotal = taskNotes.lists().length;
      subtitle.textContent =
        listTotal > 0 ? `${listTotal} list${listTotal === 1 ? '' : 's'}` : 'All active reminders';
    } else if (view === 'flagged') {
      subtitle.textContent = 'High-priority reminders';
    } else {
      subtitle.textContent = 'Recently finished reminders';
    }
  }

  actions.innerHTML = '';
  if (view === 'completed') {
    const done = taskNotes.smartCounts(now).completed;
    if (done > 0) {
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'tkh-action is-danger';
      clear.dataset.action = 'clear-completed';
      clear.textContent = `Clear ${done}`;
      actions.appendChild(clear);
    }
  }

  // A lone section whose heading repeats the page title says it twice —
  // "Today" over "TODAY". The head already names the view, so a single
  // same-named section renders headless; the grouping logic (Overdue vs
  // Today, per-list in All) is untouched.
  const painted =
    sections.length === 1 && sections[0]!.title === title.textContent
      ? [{ ...sections[0]!, title: '' }]
      : sections;

  sectionsEl.innerHTML = painted
    .map((entry) =>
      sectionMarkup(
        {
          title: entry.title,
          tone: entry.tone,
          color: entry.color,
          tasks: entry.rows.map((row) => row.task),
        },
        now,
        (task) => colorOf(task),
        false,
        // The list chip rides a row only where the section head doesn't
        // already name the list. All + Search group BY list (the head is
        // the list) — a chip under every title just says it twice.
        view === 'all' || searching ? undefined : (task) => listFor({ task, note: noteOf(task) }),
      ),
    )
    .join('');

  // Search results scan on the match: the query's letters light up
  // inside every title. Text-node surgery on the already-escaped DOM —
  // the raw query never reaches a template, so nothing can ride in.
  if (searching) highlightSearchHits(sectionsEl, searchQuery);

  if (completed.length > 0) {
    const doneRows = completed
      .map((row) => taskRow(row.task, now, row.note.color, false, row.note))
      .join('');
    sectionsEl.insertAdjacentHTML(
      'beforeend',
      completedToggle(completed.length, completedExpanded, doneRows),
    );
  }

  const noNotesAtAll = taskNotes.lists().length === 0;
  const empty = activeTotal === 0 && completed.length === 0;
  emptyEl.hidden = !empty;
  if (empty) {
    emptyEl.innerHTML = noNotesAtAll
      ? `${ICONS.done}<p class="tk-empty-title">No task lists yet</p><p class="tk-empty-sub">A task list is a note — checkboxes, dates, reminders and flags, living beside your other notes.</p><button type="button" class="tk-chip-btn" data-action="create-list">${ICONS.plus} New Task List</button>`
      : emptyStateFor(searching ? 'search' : (view ?? 'today'));
  }

  renderTargetChip(targetChip);
}

/**
 * Wraps the query's case-insensitive matches inside `root`'s row titles
 * in <mark class="tk-hl">. The walk happens on the rendered DOM's text
 * nodes — the raw query is never interpolated into markup, so a query
 * like "<img onerror>" can only ever match letters, never ride in.
 */
function highlightSearchHits(root: HTMLElement, query: string): void {
  const needle = query.trim().toLowerCase();
  if (!needle) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (node.parentElement?.closest('.tk-title')) nodes.push(node);
  }
  for (const node of nodes) {
    const text = node.textContent ?? '';
    const lower = text.toLowerCase();
    if (!lower.includes(needle)) continue;
    const frag = document.createDocumentFragment();
    let cursor = 0;
    for (let index = lower.indexOf(needle); index !== -1; index = lower.indexOf(needle, cursor)) {
      if (index > cursor) frag.append(text.slice(cursor, index));
      const mark = document.createElement('mark');
      mark.className = 'tk-hl';
      mark.textContent = text.slice(index, index + needle.length);
      frag.append(mark);
      cursor = index + needle.length;
    }
    if (cursor < text.length) frag.append(text.slice(cursor));
    node.replaceWith(frag);
  }
}

/** The composer's target list: the dot + name new reminders file into. */
function renderTargetChip(chip: HTMLElement): void {
  const lists = taskNotes.lists();
  if (lists.length === 0) {
    chip.hidden = true;
    return;
  }
  const targetId = taskNotes.targetListId() ?? lists[0]!.id;
  const target = lists.find((list) => list.id === targetId) ?? lists[0]!;
  chip.hidden = false;
  for (const cls of [...chip.classList]) {
    if (cls.startsWith('tk-c-')) chip.classList.remove(cls);
  }
  chip.classList.add(`tk-c-${target.color}`);
  chip.title = `New reminders land in ${target.name} — click to change`;
  chip.innerHTML = `<span class="tk-dot" aria-hidden="true"></span><span class="tkh-target-name">${escapeHtml(
    target.name,
  )}</span><svg class="tkh-target-caret" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>`;
}

function colorOf(task: Task): string {
  return taskNotes.taskById(task.id)?.note.color ?? 'none';
}

function noteOf(task: Task): ListRef {
  return taskNotes.taskById(task.id)?.note ?? { id: '', name: '', color: 'none' };
}

function wrapFor(id: string): HTMLElement | null {
  return hubEl()?.querySelector<HTMLElement>(`.tk-task-wrap[data-id="${CSS.escape(id)}"]`) ?? null;
}

// ---------------------------------------------------------------------------
// Rows: complete, editor, origin, move
// ---------------------------------------------------------------------------

function bindRows(): void {
  // The view pane carries the rows in both shapes (list views + the
  // calendar's day pane) — one delegated binding serves both.
  const body = hubEl()?.querySelector<HTMLElement>('#tkhBody');
  if (!body) return;

  body.addEventListener('click', (event) => {
    const target = event.target as Element;
    const wrap = target.closest<HTMLElement>('.tk-task-wrap');
    const id = wrap?.dataset.id ?? null;

    // The origin chip opens the task's note — on the task's row.
    const origin = target.closest<HTMLElement>('[data-list-open]');
    if (origin && origin.dataset.listOpen) {
      openNoteFromTasks(origin.dataset.listOpen, id ?? undefined);
      return;
    }

    if (target.closest('.tk-check')) {
      if (id) toggleComplete(id);
      return;
    }
    if (target.closest('.tk-done-toggle')) {
      completedExpanded =
        (target.closest<HTMLElement>('.tk-done-toggle')?.getAttribute('aria-expanded') ??
          'false') !== 'true';
      renderHub();
      return;
    }
    if (target.closest('[data-action="clear-completed"]')) {
      void clearCompletedFlow();
      return;
    }
    if (wrap && target.closest('.tk-editor-chips')) {
      const when = target.closest<HTMLElement>('[data-editor-when]');
      if (when && id) {
        openWhen(
          { kind: 'task', id },
          when.dataset.editorWhen === 'remind' ? 'remind' : 'date',
          when,
        );
        return;
      }
      if (target.closest('[data-editor-flag]') && id) {
        toggleFlag(id);
        return;
      }
      if (target.closest('[data-editor-move]') && id) {
        openMoveMenu(id);
        return;
      }
      if (target.closest('[data-editor-delete]') && id) {
        deleteTask(id);
        return;
      }
      if (target.closest('[data-editor-done]')) {
        closeEditor(true);
        return;
      }
      return;
    }
    // The row's hover tools: date + flag without opening the accordion.
    if (wrap && target.closest('[data-row-when]') && id) {
      openWhen({ kind: 'task', id }, 'date', target.closest('[data-row-when]'));
      return;
    }
    if (wrap && target.closest('[data-row-flag]') && id) {
      toggleFlag(id);
      return;
    }
    if (wrap && target.closest('.tk-task-main')) {
      toggleEditor(id!);
    }
  });

  // Editor commit when focus leaves the form (popover interactions stay
  // inside — the popovers render in the portal, not the form).
  body.addEventListener('focusout', (event) => {
    const form = (event.target as Element).closest('.tk-editor');
    if (!form) return;
    const next = event.relatedTarget;
    if (next instanceof Node && form.contains(next)) return;
    if (
      next instanceof Node &&
      (whenPop.contains(next) || movePop.contains(next) || targetMenu.contains(next))
    ) {
      return;
    }
    closeEditor(true);
  });

  body.addEventListener('keydown', (event) => {
    if (!(event.target instanceof HTMLElement)) return;
    const titleInput = event.target.closest<HTMLInputElement>('.tk-editor-title');
    const notesArea = event.target.closest<HTMLTextAreaElement>('.tk-editor-notes');
    if (!titleInput && !notesArea) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      closeEditor(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeEditor(false);
    }
  });
}

function toggleComplete(id: string): void {
  taskNotes.toggleComplete(id);
  const done = taskNotes.taskById(id)?.task.completed ?? false;
  if (!done) {
    renderHub();
    return;
  }
  const taskEl = wrapFor(id)?.querySelector('.tk-task');
  if (taskEl) {
    taskEl.classList.add('is-done');
    taskEl.querySelector('.tk-check')?.setAttribute('aria-checked', 'true');
  }
  // Let the row sink before the view repaints around it — but re-check
  // the guard WHEN the timer fires, exactly like the change listener
  // above: an inline editor opened inside the 460 ms sink window used
  // to be rebuilt out from under (removing the focused node fires no
  // focusout, so closeEditor(true) never committed — the typed title
  // and notes simply vanished).
  window.setTimeout(() => {
    if (editingId === null && whenTarget === null) {
      renderHub();
    }
  }, 460);
}

function toggleEditor(id: string): void {
  if (editingId === id) {
    closeEditor(true);
    return;
  }
  if (editingId) closeEditor(true);
  const found = taskNotes.taskById(id);
  const wrap = wrapFor(id);
  if (!found || !wrap) return;

  editingId = id;
  wrap.classList.add('is-editing');
  const holder = wrap.querySelector<HTMLElement>('.tk-editor')!;
  const lists = taskNotes.lists().filter((list) => list.id !== found.note.id);
  holder.innerHTML = editorMarkup(found.task, new Date(), lists);
  holder.hidden = false;
  const title = holder.querySelector<HTMLInputElement>('.tk-editor-title');
  title?.focus();
  title?.select();
}

function closeEditor(commit: boolean): void {
  const id = editingId;
  editingId = null;
  const wrap = id ? wrapFor(id) : null;
  if (wrap) {
    wrap.classList.remove('is-editing');
    const holder = wrap.querySelector<HTMLElement>('.tk-editor');
    if (commit && holder && id) {
      const title = holder.querySelector<HTMLInputElement>('.tk-editor-title');
      const notes = holder.querySelector<HTMLTextAreaElement>('.tk-editor-notes');
      const original = taskNotes.taskById(id);
      if (original && (title || notes)) {
        const nextTitle = (title?.value ?? original.task.title).trim();
        const nextNotes = notes?.value ?? original.task.notes;
        if (nextTitle !== original.task.title || nextNotes !== original.task.notes) {
          taskNotes.updateTask(id, {
            title: nextTitle || original.task.title,
            notes: nextNotes,
          });
        }
      }
    }
    if (holder) {
      holder.hidden = true;
      holder.innerHTML = '';
    }
  }
  renderHub();
}

function toggleFlag(id: string): void {
  const found = taskNotes.taskById(id);
  if (!found) return;
  taskNotes.updateTask(id, { flagged: !found.task.flagged });
  refreshEditorFlag(id);
  refreshRowChips(id);
}

/** Replaces a row's chips in place inside .tk-title-line (an open editor must not die). */
function refreshRowChips(id: string): void {
  const found = taskNotes.taskById(id);
  const titleLine = wrapFor(id)?.querySelector<HTMLElement>('.tk-task-main .tk-title-line');
  if (!found || !titleLine) return;
  const current = titleLine.querySelector<HTMLElement>('.tk-chips');
  const fresh = rowChips(found.task, new Date());
  if (!fresh) {
    current?.remove();
  } else if (current) {
    current.innerHTML = fresh;
  } else {
    titleLine.insertAdjacentHTML('beforeend', `<span class="tk-chips">${fresh}</span>`);
  }
  // The hover tools' flag icon rides the state too.
  const flagTool = wrapFor(id)?.querySelector<HTMLElement>('[data-row-flag]');
  if (flagTool) {
    flagTool.innerHTML = found.task.flagged ? ICONS.flagFilled : ICONS.flag;
  }
}

function refreshEditorFlag(id: string): void {
  const found = taskNotes.taskById(id);
  const button = wrapFor(id)?.querySelector<HTMLButtonElement>('[data-editor-flag]');
  if (!found || !button) return;
  button.classList.toggle('is-set', found.task.flagged);
  button.setAttribute('aria-pressed', String(found.task.flagged));
  button.innerHTML = `${found.task.flagged ? ICONS.flagFilled : ICONS.flag}<span>Flag</span>`;
}

function deleteTask(id: string): void {
  taskNotes.deleteTask(id);
  dismissReminderToasts(id);
  editingId = null;
  renderHub();
  showToast('Reminder deleted');
}

async function clearCompletedFlow(): Promise<void> {
  const confirmed = await confirmDialog({
    title: 'Clear completed reminders?',
    text: 'Every checked-off reminder, across every list, will be removed.',
    danger: true,
    confirm: 'Clear',
  });
  if (!confirmed) return;
  const now = new Date();
  for (const row of taskNotes.sectionsFor('completed', now).sections) {
    for (const entry of row.rows) {
      taskNotes.deleteTask(entry.task.id);
    }
  }
  dismissReminderToasts();
  renderHub();
  showToast('Completed reminders cleared');
}

async function createFirstList(): Promise<void> {
  const manager = getTabManager();
  if (!manager) return;
  // focusEditor=true lands the caret in the fresh list's title (the
  // surface's focusTarget rule) — name it right away.
  manager.addTab(true, 'tasks');
  closeTasksHub();
  showToast('New task list created — name it in its title bar');
}

// ---------------------------------------------------------------------------
// The composer
// ---------------------------------------------------------------------------

/**
 * The calendar day pane's quick-add hands us a typed title and the day
 * and this files it, exactly like the view composer does (last-used
 * target list, the create-first-list rescue when none exist).
 * Deliberately outside the shared composer `draft`: the day pane has no
 * chips, and a date leaked into the draft would surface as a stale
 * chip on the next view that shows the bar.
 *
 * The no-lists rescue is the QA "hijack" finding's fix (D1(c)): the
 * first list is born in the BACKGROUND — the editor view stays where
 * the user put it, the calendar keeps the stage, and the new row in
 * the day pane is the whole visible outcome.
 */
function quickAddOnDay(title: string, iso: string): void {
  if (taskNotes.lists().length === 0) {
    const manager = getTabManager();
    if (!manager) return;
    const note = manager.addBackgroundNote('', 'tasks', '');
    if (!note) return;
    taskNotes.addTaskToNote(note.id, { title, dueDate: iso });
    taskNotes.rememberTargetList(note.id);
    showToast('Task list created with your first reminder');
    renderHub();
    return;
  }
  const lists = taskNotes.lists();
  const targetId = taskNotes.targetListId() ?? lists[0]!.id;
  const target = lists.find((list) => list.id === targetId) ?? lists[0]!;
  const added = taskNotes.addTaskToNote(target.id, { title, dueDate: iso });
  taskNotes.rememberTargetList(target.id);
  if (added) showToast(`Added to ${target.name}`);
  renderHub();
}

function bindQuickAdd(): void {
  const hub = hubEl();
  if (!hub) return;
  const input = composerInput();

  // The live natural-language preview: typing "dentist tomorrow 9am"
  // lights the when-chip up as you type — no popover, no fields.
  input.addEventListener('input', () => renderQuickAddLive());
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submitQuickAdd();
    }
  });

  hub.querySelector('[data-composer-when="date"]')?.addEventListener('click', () => {
    openWhen({ kind: 'draft' }, 'date', hub.querySelector('[data-composer-when="date"]'));
  });
  const flag = hub.querySelector<HTMLButtonElement>('[data-composer-flag]');
  flag?.addEventListener('click', () => {
    draft.flagged = !draft.flagged;
    renderQuickAddChips();
  });
  hub.querySelector('[data-composer-submit]')?.addEventListener('click', () => {
    submitQuickAdd();
  });

  // The target-list chip menu.
  hub.querySelector('#tkhTarget')?.addEventListener('click', () => openTargetMenu());
}

function submitQuickAdd(): void {
  const input = composerInput();
  const raw = input.value.trim();
  if (!raw) {
    input.focus();
    return;
  }
  // The natural language speaks first: when-words at the end of the
  // line become dates; the explicit draft chips override them.
  const parsed = parseQuickAdd(raw, new Date());
  const title = parsed.matched.length > 0 ? parsed.title : raw;
  const dueDate = draft.dueDate || parsed.dueDate;
  const reminderAt = parsed.reminderAt;
  const lists = taskNotes.lists();
  if (lists.length === 0) {
    // No lists yet: the first one is created for the task to land in —
    // in the BACKGROUND (D1(c)): no editor switch, no page close, the
    // view the user is in keeps the stage and the new row is right
    // there in it.
    const manager = getTabManager();
    if (!manager) return;
    const note = manager.addBackgroundNote('', 'tasks', '');
    if (!note) return;
    const flagged = draft.flagged;
    input.value = '';
    draft = { ...DEFAULT_DRAFT };
    renderQuickAddChips();
    taskNotes.addTaskToNote(note.id, {
      title,
      dueDate,
      reminderAt,
      flagged,
    });
    taskNotes.rememberTargetList(note.id);
    showToast('Task list created with your first reminder');
    renderHub();
    input.focus();
    return;
  }
  const targetId = taskNotes.targetListId() ?? lists[0]!.id;
  const target = lists.find((list) => list.id === targetId) ?? lists[0]!;
  const added = taskNotes.addTaskToNote(target.id, {
    title,
    dueDate,
    reminderAt,
    flagged: draft.flagged,
  });
  taskNotes.rememberTargetList(target.id);
  input.value = '';
  draft = { ...DEFAULT_DRAFT };
  renderQuickAddChips();
  if (added) {
    showToast(`Added to ${target.name}`);
  }
  renderHub();
  input.focus();
}

/** The live NL chip: what the parse reads in the current input. */
function renderQuickAddLive(): void {
  const hub = hubEl();
  if (!hub) return;
  const live = hub.querySelector<HTMLElement>('.tkh-quickadd [data-quickadd-live]');
  const input = composerInput();
  if (!live) return;
  const parsed = input.value.trim() ? parseQuickAdd(input.value, new Date()) : null;
  const now = new Date();
  const label = parsed
    ? parsed.dueDate
      ? formatDueChip(parsed.dueDate, now)
      : parsed.reminderAt
        ? `Reminds ${formatReminderChip(parsed.reminderAt, now)}`
        : ''
    : '';
  if (!label || parsed?.matched.length === 0) {
    live.hidden = true;
    live.textContent = '';
    return;
  }
  live.textContent = label;
  live.hidden = false;
}

function renderQuickAddChips(): void {
  const hub = hubEl();
  if (!hub) return;
  const now = new Date();
  const date = hub.querySelector<HTMLButtonElement>('.tkh-quickadd [data-composer-when="date"]')!;
  const flag = hub.querySelector<HTMLButtonElement>('.tkh-quickadd [data-composer-flag]')!;
  setChip(date, draft.dueDate !== '', draft.dueDate ? formatDueChip(draft.dueDate, now) : 'Date');
  flag.classList.toggle('is-set', draft.flagged);
  flag.setAttribute('aria-pressed', String(draft.flagged));
}

function setChip(button: HTMLButtonElement, isSet: boolean, label: string): void {
  button.classList.toggle('is-set', isSet);
  const span = button.querySelector('span');
  if (span) span.textContent = label;
}

// ---------------------------------------------------------------------------
// Popovers: when / move / target — the portal renders them all
// ---------------------------------------------------------------------------

function bindPopovers(): void {
  whenPop.addEventListener('click', (event) => {
    const target = event.target as Element;
    const preset = target.closest<HTMLElement>('[data-when-preset]')?.dataset.whenPreset;
    if (preset) {
      const timeInput = whenPop.querySelector<HTMLInputElement>('[data-when-time]');
      const time = timeInput?.value || (whenMode === 'remind' ? '09:00' : currentWhenTime());
      applyWhen(
        quickPresetIso(preset as 'today' | 'tomorrow' | 'weekend' | 'nextWeek', new Date(), time),
      );
      closePopovers();
      return;
    }
    // The grid's day buttons: pick the day and close — the decisive
    // flow (a time can follow through a reopen; the picked day stays
    // selected and the time field carries over).
    const day = target.closest<HTMLElement>('[data-when-day]')?.dataset.whenDay;
    if (day) {
      applyWhen(dateAndTimeToIso(day, currentWhenTime()));
      closePopovers();
      return;
    }
    // Prev/next walks the grid's month without touching the value.
    const nav = target.closest<HTMLElement>('[data-when-nav]')?.dataset.whenNav;
    if (nav) {
      whenView = {
        year:
          whenView.year +
          (whenView.month + Number(nav) < 0 ? -1 : whenView.month + Number(nav) > 11 ? 1 : 0),
        month: (whenView.month + Number(nav) + 12) % 12,
      };
      rerenderWhenPopover();
      return;
    }
    if (target.closest('[data-when-clear]')) {
      applyWhen('');
      closePopovers();
    }
  });
  whenPop.addEventListener('change', (event) => {
    const input = event.target as HTMLInputElement;
    if (!input.matches('[data-when-time]')) return;
    // The grid's selected day (or today) carries the typed time.
    const selected = whenPop.querySelector<HTMLElement>('.tk-wgrid-day.is-selected');
    const day = selected?.getAttribute('data-when-day') ?? isoDayKey(new Date().toISOString());
    const effectiveTime = whenMode === 'remind' && !input.value ? '09:00' : input.value;
    applyWhen(dateAndTimeToIso(day, effectiveTime));
  });

  movePop.addEventListener('click', (event) => {
    const item = (event.target as Element).closest<HTMLElement>('[data-move-to]');
    const id = moveTargetId;
    if (!item || !id) return;
    // The editor's live title/notes travel with the task.
    const wrap = wrapFor(id);
    const titleEl = wrap?.querySelector<HTMLInputElement>('.tk-editor-title');
    const notesEl = wrap?.querySelector<HTMLTextAreaElement>('.tk-editor-notes');
    const found = taskNotes.taskById(id);
    if (found && titleEl?.value.trim()) {
      taskNotes.updateTask(id, {
        title: titleEl.value.trim(),
        notes: notesEl?.value ?? found.task.notes,
      });
    }
    taskNotes.moveTask(id, item.dataset.moveTo ?? '');
    editingId = null;
    closePopovers();
    renderHub();
    showToast('Moved');
  });

  targetMenu.addEventListener('click', (event) => {
    const item = (event.target as Element).closest<HTMLElement>('[data-move-to]');
    if (!item) return;
    taskNotes.rememberTargetList(item.dataset.moveTo ?? '');
    closePopovers();
    renderHub();
  });
}

function currentWhenTime(): string {
  const iso = currentWhenIso();
  return iso ? isoToDateAndTime(iso).time : '';
}

function currentWhenIso(): string {
  if (!whenTarget) return '';
  if (whenTarget.kind === 'draft') {
    return whenMode === 'date' ? draft.dueDate : '';
  }
  const found = taskNotes.taskById(whenTarget.id);
  if (!found) return '';
  return whenMode === 'date' ? found.task.dueDate : found.task.reminderAt;
}

function openWhen(
  target: { kind: 'draft' } | { kind: 'task'; id: string },
  mode: 'date' | 'remind',
  anchor?: Element | null,
): void {
  closePopovers();
  whenTarget = target;
  whenMode = mode;
  const selected = currentWhenIso();
  const parsed = selected ? new Date(selected) : new Date();
  const base = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  whenView = { year: base.getFullYear(), month: base.getMonth() };
  whenPop.innerHTML = whenPopover(mode, whenView, selected, new Date());
  if (!anchor) {
    anchor =
      target.kind === 'draft'
        ? hubEl()?.querySelector('.tkh-quickadd [data-composer-when="date"]')
        : wrapFor(target.id)?.querySelector('[data-row-when]');
  }
  if (!anchor) {
    whenTarget = null;
    return;
  }
  // The portal renders it FIXED against the trigger — an anchored
  // popover here paints itself out of existence (the overflow-hidden
  // hosts clip it; the old bug that read as a dead Date button).
  portalPopoverToAnchor(whenPop, anchor);
  if (mode === 'remind') {
    whenPop.querySelector<HTMLInputElement>('[data-when-time]')?.focus();
  }
}

/** Repaints the whole popover body after a month walk (keeps the time). */
function rerenderWhenPopover(): void {
  const timeInput = whenPop.querySelector<HTMLInputElement>('[data-when-time]');
  const time = timeInput?.value ?? '';
  const selected = whenPop.querySelector<HTMLElement>('.tk-wgrid-day.is-selected');
  const selectedKey = selected?.getAttribute('data-when-day') ?? currentWhenIso();
  whenPop.innerHTML = whenPopover(whenMode, whenView, selectedKey, new Date());
  const fresh = whenPop.querySelector<HTMLInputElement>('[data-when-time]');
  if (fresh && time) fresh.value = time;
}

function applyWhen(value: string): void {
  if (!whenTarget) return;
  if (whenTarget.kind === 'draft') {
    if (whenMode === 'date') draft.dueDate = value;
    renderQuickAddChips();
    return;
  }
  const id = whenTarget.id;
  taskNotes.updateTask(id, whenMode === 'date' ? { dueDate: value } : { reminderAt: value });
  const button = wrapFor(id)?.querySelector<HTMLButtonElement>(`[data-editor-when="${whenMode}"]`);
  const now = new Date();
  if (button) {
    if (whenMode === 'date') {
      setChip(button, value !== '', value ? formatDueChip(value, now) : 'Date');
    } else {
      setChip(button, value !== '', value ? formatReminderChip(value, now) : 'Remind');
    }
  }
  refreshRowChips(id);
}

function openMoveMenu(id: string): void {
  const found = taskNotes.taskById(id);
  if (!found) return;
  const lists = taskNotes.lists().filter((list) => list.id !== found.note.id);
  if (lists.length === 0) return;
  closePopovers();
  moveTargetId = id;
  movePop.innerHTML = moveMenu(lists, found.note.id);
  const anchor = wrapFor(id)?.querySelector('[data-editor-move]');
  if (!anchor) {
    moveTargetId = null;
    return;
  }
  portalPopoverToAnchor(movePop, anchor);
  movePop.querySelector<HTMLElement>('.tk-menu-item')?.focus();
}

function openTargetMenu(): void {
  const lists = taskNotes.lists();
  if (lists.length === 0) return;
  closePopovers();
  const current = taskNotes.targetListId();
  targetMenu.innerHTML =
    `<div class="tk-menu-label">Add to list</div>` +
    lists
      .map(
        (list) =>
          `<button type="button" class="tk-menu-item${list.id === current ? ' is-on' : ''}" data-move-to="${escapeHtml(list.id)}"><span class="tk-dot tk-c-${list.color}" aria-hidden="true"></span><span class="tk-menu-label">${escapeHtml(list.name)}</span></button>`,
      )
      .join('');
  const anchor = hubEl()?.querySelector('#tkhTarget');
  if (!anchor) return;
  portalPopoverToAnchor(targetMenu, anchor);
  targetMenu.querySelector<HTMLElement>('.tk-menu-item')?.focus();
}

function closePopovers(): void {
  const heldTask = whenTarget?.kind === 'task';
  const active = document.activeElement;
  if (
    active instanceof Node &&
    (whenPop.contains(active) || movePop.contains(active) || targetMenu.contains(active))
  ) {
    const editorTitle = editingId
      ? wrapFor(editingId)?.querySelector<HTMLElement>('.tk-editor-title')
      : null;
    (editorTitle ?? composerInput()).focus();
  }
  for (const pop of [whenPop, movePop, targetMenu]) {
    pop.remove();
    pop.hidden = true;
  }
  whenTarget = null;
  moveTargetId = null;
  // The change guard held the view while a task popover was open — sync
  // it now (a draft popover never touched the aggregate, no sync due).
  if (heldTask) refreshTasksHub();
}

function popoverClosed(): boolean {
  return whenPop.hidden && movePop.hidden && targetMenu.hidden;
}
