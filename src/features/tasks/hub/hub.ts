/**
 * The tasks hub — the aggregated Reminders pages.
 *
 * The rail's destinations (Today / Scheduled / All / Flagged /
 * Completed / Search) open HERE: a page that takes over the editor
 * area while a note stays selected underneath. Every row belongs to a
 * task note, so the hub is a VIEWER with teeth — completing, the inline
 * editor, moving between lists and deleting all write through the
 * aggregate into their notes; clicking a row's origin (its list dot)
 * closes the hub and opens that note.
 *
 * The hub is singleton markup (markup.ts mounts it at boot); this
 * controller binds it once. Registered as a dismissable LAYER: Escape
 * and outside clicks close it — except while an inner consumer (the
 * inline editor, a popover) is open, which consume Escape themselves.
 */

import { registerLayer } from '../../../ui/behavior/layers';
import {
  popBackSurface,
  pushBackSurface,
  type BackSurface,
} from '../../../ui/behavior/back-navigation';
import { getTabManager } from '../../../tabs';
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

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let initialized = false;
let view: HubView | null = null;
let searchQuery = '';
let editingId: string | null = null;
/** The open hub's Back-button presence (behavior/back-navigation.ts);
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

/** Opens the hub on a view (or switches views). */
export function openTasksHub(next: HubView): void {
  const hub = hubEl();
  // The hub rides the editor column (#textareaContainer) — while the
  // editor floats in a PiP window the markup is in the other document,
  // and this window has nothing to open. No-op beats a throw.
  if (!hub) return;
  view = next;
  if (next !== 'search') searchQuery = '';
  hub.hidden = false;
  document.body.classList.add(HUB_BODY_CLASS);
  // The hub is a room — Back closes it before Back ever leaves the app.
  // A view SWITCH through the same door is not a second room: the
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
  const hub = hubEl();
  if (hub) hub.hidden = true;
  document.body.classList.remove(HUB_BODY_CLASS);
  const manager = getTabManager();
  if (manager) {
    // The note the user left is still selected — put the caret back.
    manager.focusEditor();
  }
  emit();
}

/** Opens a note (origin chips, the calendar, reminder toasts) — closing
 *  the hub first, then landing on the DATED ROW when the gesture named a
 *  task (D1(c)): the note opens centered on the reminder's row, bloomed
 *  once, instead of at its top for the user to scan. */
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

/** The rail's search box drives this — typing lives in the search view. */
export function setTasksHubSearch(query: string): void {
  if (!hubEl()) return; // the editor floats — this window has no hub
  searchQuery = query;
  if (query.trim() === '') {
    if (view === 'search') closeTasksHub();
    return;
  }
  const wasOpen = view !== null;
  view = 'search';
  const hub = hubEl();
  if (!hub) return;
  hub.hidden = false;
  if (!wasOpen) {
    document.body.classList.add(HUB_BODY_CLASS);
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

  // The hub is a dismissable layer: Escape/outside closes it — unless an
  // inner consumer (editor, popover) is open, which own their Escape.
  // The rail and the topbar button are the hub's TRIGGERS: they must
  // count as inside the region, because the registry's outside-click
  // sweep runs AFTER opener handlers — a trigger outside the region
  // would close the hub its own click had just opened (the sweep and
  // the open race on the same bubbling click).
  const triggerElements = [
    hubEl(),
    document.getElementById('taskRail'),
    // Every calendar door — the rail head's chip AND the topbar's notes
    // corner (2026-12-20 Concept A). The layer sweep reads "outside" off
    // this list: a door missing here gets its own opening click swept
    // closed the moment the hub opens (the capture+bubble pair in
    // layers.ts judge the click against these elements).
    ...document.querySelectorAll<HTMLElement>('[data-rail-calendar]'),
  ].filter((el): el is HTMLElement => el !== null);
  registerLayer({
    elements: triggerElements,
    isOpen: () => {
      // Null while the editor floats in a PiP window — a hub that is
      // not in this document can never read as open (the sweep consults
      // this on every pointerdown).
      const hub = hubEl();
      return hub !== null && !hub.hidden && innerConsumersClosed();
    },
    setOpen: (open) => {
      if (!open) closeTasksHub();
    },
  });

  bindRows();
  bindQuickAdd();
  bindPopovers();
  initTasksCalendar();

  // Delegated, not direct-bound: the calendar page renders its own back
  // arrow inside the toolbar row on every re-render, and a boot-time
  // querySelectorAll would never reach the fresh nodes.
  hubEl()?.addEventListener('click', (event) => {
    const through = event.target as HTMLElement | null;
    if (through?.closest('[data-hub-close]')) closeTasksHub();
  });

  // Escape while an inner consumer is open never reaches the layer
  // sweep (its isOpen is false): popovers first, then the editor, then
  // the calendar's inline add row.
  hubEl()?.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!innerConsumersClosed()) {
      if (!popoverClosed()) {
        closePopovers();
      } else if (editingId) {
        closeEditor(false);
      } else {
        closeCalendarQuickAdd();
      }
      event.stopPropagation();
    }
  });

  // Outside clicks close open popovers (the layer sweep handles the hub).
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
  // The calendar's inline quick-add row counts too — Escape puts the
  // row away before it may close the page.
  return popoverClosed() && editingId === null && !calendarQuickAddOpen();
}

function hubEl(): HTMLElement | null {
  // Nullable on purpose: the hub rides the editor column, and a PiP
  // float moves that column (hub inside) into another document — every
  // entry point must tolerate the markup being absent from THIS one.
  return document.getElementById('tasksHub');
}

function composerInput(): HTMLInputElement {
  const el = hubEl()?.querySelector<HTMLInputElement>('[data-composer-input]');
  if (!el) throw new Error('Tasks hub markup missing [data-composer-input]');
  return el;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderHub(): void {
  const now = new Date();
  const hub = hubEl();
  if (!hub) return; // the editor floats — nothing to paint here
  const title = hub.querySelector<HTMLElement>('#tkhTitle')!;
  const count = hub.querySelector<HTMLElement>('#tkhCount')!;
  const actions = hub.querySelector<HTMLElement>('#tkhActions')!;
  const sectionsEl = hub.querySelector<HTMLElement>('#tkhSections')!;
  const emptyEl = hub.querySelector<HTMLElement>('#tkhEmpty')!;
  const targetChip = hub.querySelector<HTMLElement>('#tkhTarget')!;

  const searching = view === 'search';
  if (view === 'calendar') {
    // The calendar is a PAGE, not a subpage: the hub's own title/count
    // stand down (the month title is the page's), and .is-calendar lets
    // the CSS give the grid the full height instead of a scrolling doc
    // — and keeps the composer bar off the page (the day pane's inline
    // add is how reminders land on a day).
    hub.classList.add('is-calendar');
    title.textContent = 'Calendar';
    count.textContent = String(taskNotes.smartCounts(now).today);
    actions.innerHTML = '';
    // The calendar owns its empty states (the day pane's, the zero-list
    // sidebar copy) — the hub's must stand down, or a view that rendered
    // it empty earlier (Today with nothing due) leaves its "Nothing due
    // today" panel parked under the grid, squeezing every row.
    emptyEl.hidden = true;
    emptyEl.innerHTML = '';
    renderTasksCalendar(quickAddOnDay);
    renderTargetChip(targetChip);
    return;
  }
  hub.classList.remove('is-calendar');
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
  count.textContent = activeTotal + completed.length > 0 ? `${activeTotal + completed.length}` : '';

  actions.innerHTML = '';
  if (view === 'completed') {
    const done = taskNotes.smartCounts(now).completed;
    if (done > 0) {
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'tk-chip-btn tk-chip-danger';
      clear.dataset.action = 'clear-completed';
      clear.textContent = `Clear ${done}`;
      actions.appendChild(clear);
    }
  }

  sectionsEl.innerHTML = sections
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
  chip.classList.add(`tk-c-${target.color}`);
  chip.title = `New reminders land in ${target.name} — click to change`;
  chip.innerHTML = `<span class="tk-dot" aria-hidden="true"></span><span class="tkh-target-name">${escapeText(
    target.name,
  )}</span><svg class="tkh-target-caret" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;
}

function escapeText(value: string): string {
  const holder = document.createElement('span');
  holder.textContent = value;
  return holder.innerHTML;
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
  const sectionsEl = hubEl()?.querySelector<HTMLElement>('#tkhSections');
  if (!sectionsEl) return;

  sectionsEl.addEventListener('click', (event) => {
    const target = event.target as Element;
    const wrap = target.closest<HTMLElement>('.tk-task-wrap');
    const id = wrap?.dataset.id ?? null;

    // The origin chip opens the task's note — on the task's row.
    const origin = target.closest<HTMLElement>('[data-list-open]');
    if (origin) {
      const noteId = origin.dataset.listOpen ?? '';
      if (noteId) openNoteFromTasks(noteId, id ?? undefined);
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
    if (target.closest('[data-action="create-list"]')) {
      void createFirstList();
      return;
    }
    if (wrap && target.closest('.tk-editor-chips')) {
      const when = target.closest<HTMLElement>('[data-editor-when]');
      if (when && id) {
        openWhen(
          { kind: 'task', id },
          when.dataset.editorWhen === 'remind' ? 'remind' : 'date',
          when.closest('.tk-editor-chips') ?? wrap,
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
      openWhen({ kind: 'task', id }, 'date', target.closest('.tk-rowtools') ?? wrap);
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

  // Editor commit when focus leaves the form.
  sectionsEl.addEventListener('focusout', (event) => {
    const form = (event.target as Element).closest('.tk-editor');
    if (!form) return;
    const next = event.relatedTarget;
    if (next instanceof Node && form.contains(next)) return;
    closeEditor(true);
  });

  sectionsEl.addEventListener('keydown', (event) => {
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
 * The calendar page's quick-add — the day pane's inline row hands us a
 * typed title and the day (9:00 ISO) and this files it, exactly like
 * the bottom composer does for the other views (last-used target list,
 * the create-first-list rescue when none exist). Deliberately outside
 * the shared composer `draft`: the bottom bar is hidden on the calendar
 * page, and a date leaked into the draft would surface as a stale chip
 * on the next view that shows the bar.
 *
 * The no-lists rescue is the QA "hijack" finding's fix (D1(c)): the
 * first list is born in the BACKGROUND — the editor view stays where
 * the user put it, the calendar keeps the stage, and the dated row on
 * the day pane is the whole visible outcome. Reminders stay note-bound
 * (the model is untouched); it is only the view that stopped moving.
 */
function quickAddOnDay(title: string, iso: string): void {
  let targetId: string | null;
  if (taskNotes.lists().length === 0) {
    // No lists yet: the first one is created for the task to land in —
    // without stealing the editor or closing the calendar.
    const manager = getTabManager();
    if (!manager) return;
    const note = manager.addBackgroundNote('', 'tasks', '');
    if (!note) return;
    targetId = note.id;
    taskNotes.addTaskToNote(note.id, { title, dueDate: iso });
    taskNotes.rememberTargetList(note.id);
    showToast('Task list created with your first reminder');
    renderHub();
    return;
  }
  const lists = taskNotes.lists();
  targetId = taskNotes.targetListId() ?? lists[0]!.id;
  const target = lists.find((list) => list.id === targetId) ?? lists[0]!;
  const added = taskNotes.addTaskToNote(target.id, { title, dueDate: iso });
  taskNotes.rememberTargetList(target.id);
  if (added) showToast(`Added to ${target.name}`);
  renderHub();
}

function bindQuickAdd(): void {
  const input = composerInput();
  const hub = hubEl();
  if (!hub) return;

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
    openWhen({ kind: 'draft' }, 'date');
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
    // in the BACKGROUND (D1(c), same as the calendar's quick-add): no
    // editor switch, no hub close, the view the user is in keeps the
    // stage and the new row is right there in it.
    const manager = getTabManager();
    if (!manager) return;
    const note = manager.addBackgroundNote('', 'tasks', '');
    if (!note) return;
    input.value = '';
    draft = { ...DEFAULT_DRAFT };
    renderQuickAddChips();
    taskNotes.addTaskToNote(note.id, {
      title,
      dueDate,
      reminderAt,
      flagged: draft.flagged,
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
  const live = hub.querySelector<HTMLElement>('[data-quickadd-live]');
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
  const date = hub.querySelector<HTMLButtonElement>('[data-composer-when="date"]')!;
  const flag = hub.querySelector<HTMLButtonElement>('[data-composer-flag]')!;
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
// Popovers: when / move / target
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
  const base = selected ? new Date(selected) : new Date();
  whenView = { year: base.getFullYear(), month: base.getMonth() };
  whenPop.innerHTML = whenPopover(mode, whenView, selected, new Date());
  if (!anchor) {
    anchor =
      target.kind === 'draft'
        ? hubEl()?.querySelector('[data-quickadd]')
        : wrapFor(target.id)?.querySelector('.tk-rowtools');
  }
  if (!anchor) return;
  anchor.appendChild(whenPop);
  whenPop.hidden = false;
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
  const anchor = wrapFor(id)?.querySelector('.tk-editor-chips');
  if (!anchor) return;
  anchor.appendChild(movePop);
  movePop.hidden = false;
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
          `<button type="button" class="tk-menu-item${list.id === current ? ' is-on' : ''}" data-move-to="${list.id}"><span class="tk-dot tk-c-${list.color}" aria-hidden="true"></span><span class="tk-menu-label">${escapeText(list.name)}</span></button>`,
      )
      .join('');
  const anchor = hubEl()?.querySelector('#tkhTarget');
  if (!anchor) return;
  anchor.appendChild(targetMenu);
  targetMenu.hidden = false;
  targetMenu.querySelector<HTMLElement>('.tk-menu-item')?.focus();
}

function closePopovers(): void {
  const heldTask = whenTarget?.kind === 'task';
  const active = document.activeElement;
  if (
    active instanceof Node &&
    (whenPop.contains(active) || movePop.contains(active) || targetMenu.contains(active))
  ) {
    const form = active instanceof Element ? active.closest<HTMLElement>('.tk-editor') : null;
    (form?.querySelector<HTMLElement>('.tk-editor-title') ?? composerInput()).focus();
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
