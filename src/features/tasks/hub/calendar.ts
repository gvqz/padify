/**
 * The Reminders calendar — the hub's calendar VIEW (month + agenda).
 *
 * One screen: a ruled month grid on the left, the selected day's
 * agenda on the right. Every dated reminder (due date or reminder
 * time) chips its cell; adjacent-month cells keep their events too,
 * painted muted — a task due Jan 1 must not vanish because December is
 * on the glass (the old grid dropped them). A cell click selects the
 * day; the agenda lists that day's reminders as the same real rows
 * every view wears (completing and the inline editor work right on
 * them), and its quick-add files a reminder into the target list DATED
 * to the day — a background note birth at most, never an editor
 * hijack.
 *
 * The Day/Week/Year hour pages of the previous design are retired with
 * the page that hosted them: three ruled grids, a drag plane and a
 * second sidebar for what a month + agenda say in one screen.
 *
 * The module owns its own state (the cursor month, the selected day);
 * the hub calls renderTasksCalendar on open/change and delegates the
 * view's clicks here. Pure rendering + delegated events, no lookups
 * beyond the aggregate.
 */

import { escapeHtml } from '../../../lib/escape';
import { ICONS } from '../note/icons';
import { taskRow } from '../note/rows';
import { parseQuickAdd } from '../note/nl-dates';
import { dateAndTimeToIso, parseWhen, startOfDay, hasTime } from '../note/dates';
import type { Task } from '../note/content';
import { taskNotes, type AggTask } from './aggregate';

/** The month the grid shows. */
let cursorMonth = firstOfMonth(new Date());
/** The day the agenda reads. */
let selectedDay = startOfDay(new Date());

export interface CalendarHooks {
  /** The day pane's quick-add: (typed title, the day's 9:00 ISO). */
  quickAddOnDay: (title: string, iso: string) => void;
  /** Opens a reminder's note centered on its row (chip clicks). */
  openNote: (noteId: string, taskId?: string) => void;
}

let hooks: CalendarHooks | null = null;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function initTasksCalendar(next: CalendarHooks): void {
  hooks = next;
  const host = calendarEl();
  if (!host) return;

  // The view's clicks, delegated once (the markup re-renders wholesale).
  host.addEventListener('click', (event) => {
    const target = event.target as Element;

    // A chip opens the reminder's note on its row — the cell's select
    // must not fire underneath it.
    const chip = target.closest<HTMLElement>('[data-cal-task]');
    if (chip) {
      event.stopPropagation();
      const noteId = chip.dataset.listOpen ?? '';
      if (noteId) hooks?.openNote(noteId, chip.dataset.calTask ?? undefined);
      return;
    }

    const cell = target.closest<HTMLElement>('[data-cal-day]');
    if (cell) {
      selectDay(cell.dataset.calDay ?? '');
    }
  });

  // Escape inside the pane's add field clears + blurs it — the hub's
  // Escape chain consults calendarQuickAddOpen() before closing itself.
  host.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const input = host.querySelector<HTMLInputElement>('[data-cal-add-input]');
    if (document.activeElement === input) {
      event.preventDefault();
      event.stopPropagation();
      if (input) input.value = '';
      input?.blur();
    }
  });
}

/** True when the day pane's add field holds the focus (Escape is its own). */
export function calendarQuickAddOpen(): boolean {
  const input = calendarEl()?.querySelector<HTMLInputElement>('[data-cal-add-input]');
  return input !== null && document.activeElement === input;
}

/** The pane add field's Escape: clear + blur (the hub's chain calls this). */
export function closeCalendarQuickAdd(): void {
  const input = calendarEl()?.querySelector<HTMLInputElement>('[data-cal-add-input]');
  if (input) input.value = '';
  input?.blur();
}

/** Walks the cursor month (the hub head's prev/next/Today buttons). */
export function stepCalendarMonth(delta: number): void {
  const month = cursorMonth.month + delta;
  cursorMonth = {
    year: cursorMonth.year + (month < 0 ? -1 : month > 11 ? 1 : 0),
    month: (month + 12) % 12,
  };
  const inMonth = sameMonth(selectedDay, cursorMonth);
  if (!inMonth) selectedDay = new Date(cursorMonth.year, cursorMonth.month, 1);
  render();
}

/** The calendar comes home: the cursor month becomes this month and
 * the selection becomes today (the hub head's Today button). */
export function calendarGoToday(): void {
  const today = new Date();
  cursorMonth = firstOfMonth(today);
  selectedDay = startOfDay(today);
  render();
}

/** The hub head's title while the calendar view is open. */
export function calendarTitle(): string {
  return new Date(cursorMonth.year, cursorMonth.month, 1).toLocaleString(undefined, {
    month: 'long',
    year: 'numeric',
  });
}

/** Renders the whole view into #tkhCalendar. */
export function renderTasksCalendar(): void {
  // A month walk may have moved the cursor; the selection follows it
  // when it left the visible month (done in stepCalendarMonth), but a
  // render after data changes must not move it — keep it.
  render();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function render(): void {
  const host = calendarEl();
  if (!host) return;
  host.innerHTML = `
    <div class="tkcal-month">${monthGridHtml()}</div>
    ${dayPaneHtml()}`;
}

function calendarEl(): HTMLElement | null {
  return document.getElementById('tkhCalendar');
}

function monthGridHtml(): string {
  const now = new Date();
  const today = startOfDay(now);
  const weeks = monthWeeks(cursorMonth);
  const byDay = collectByDay(now);
  // The grid owns exactly as many rows as the month spans — a fixed six
  // would paint an empty band under a five-week month.
  const rowsStyle = `style="grid-template-rows: repeat(${weeks.length}, 1fr)"`;

  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    .map((d) => `<span class="tkcal-weekday">${d}</span>`)
    .join('');

  const cells = weeks
    .flat()
    .map((day) => {
      const key = dayKey(day);
      const rows = byDay.get(key) ?? [];
      const outside = sameMonth(day, cursorMonth) ? '' : ' is-outside';
      const isToday = day.getTime() === today.getTime() ? ' is-today' : '';
      const isSelected = day.getTime() === selectedDay.getTime() ? ' is-selected' : '';
      const events = rows
        .slice(0, 3)
        .map((row) => chipHtml(row))
        .join('');
      const more = rows.length > 3 ? `<span class="tkcal-more">+${rows.length - 3}</span>` : '';
      return `
        <button type="button" class="tkcal-cell${outside}${isToday}${isSelected}" data-cal-day="${key}" aria-label="${escapeHtml(
          new Intl.DateTimeFormat(undefined, {
            weekday: 'long',
            month: 'long',
            day: 'numeric',
          }).format(day),
        )}${rows.length > 0 ? `, ${rows.length} reminders` : ''}">
          <span class="tkcal-num">${day.getDate()}</span>
          <span class="tkcal-events">${events}${more}</span>
        </button>`;
    })
    .join('');

  return `<div class="tkcal-weekdays">${weekdays}</div><div class="tkcal-cells"${rowsStyle}>${cells}</div>`;
}

function chipHtml(row: AggTask): string {
  const time = timedAnchorOn(row.task);
  const label = time
    ? time.toLocaleString(undefined, {
        hour: 'numeric',
        minute: time.getMinutes() === 0 ? undefined : 'numeric',
      })
    : '';
  return `<span class="tkcal-chip tk-c-${row.note.color}" draggable="false" data-cal-task="${escapeHtml(
    row.task.id,
  )}" data-list-open="${escapeHtml(row.note.id)}" title="${escapeHtml(
    label ? `${label} · ${row.task.title}` : row.task.title,
  )}"><span class="tkcal-chip-dot" aria-hidden="true"></span>${
    label ? `<span class="tkcal-chip-time">${escapeHtml(label)}</span>` : ''
  }<span class="tkcal-chip-title">${escapeHtml(row.task.title)}</span></span>`;
}

function dayPaneHtml(): string {
  const now = new Date();
  const today = startOfDay(now);
  const rows = dayTasks(selectedDay, now);
  const isToday = selectedDay.getTime() === today.getTime();
  const wordFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
  const dateFmt = new Intl.DateTimeFormat(undefined, { month: 'long', day: 'numeric' });

  const head = `
    <header class="tkcal-pane-head">
      <div class="tkcal-pane-date">
        <span class="tkcal-pane-num${isToday ? ' is-today' : ''}">${selectedDay.getDate()}</span>
        <span class="tkcal-pane-words">
          <span class="tkcal-pane-word${isToday ? ' is-today' : ''}">${escapeHtml(wordFmt.format(selectedDay))}</span>
          <span class="tkcal-pane-sub">${escapeHtml(dateFmt.format(selectedDay))}${isToday ? ' · Today' : ''}</span>
        </span>
      </div>
      <span class="tkcal-pane-count">${rows.length === 1 ? '1 reminder' : `${rows.length} reminders`}</span>
    </header>`;

  const add = `
    <div class="tk-quickadd tkcal-pane-add" data-quickadd>
      <input type="text" data-cal-add-input placeholder="Add to this day — “9am” works" autocomplete="off" aria-label="New reminder on this day" />
      <button type="button" class="tk-quickadd-submit" data-cal-add-submit aria-label="Add reminder">Add</button>
    </div>`;

  const list = rows.length
    ? `<div class="tk-rows tkcal-pane-rows" role="list">${rows
        .map((row) => taskRow(row.task, now, row.note.color, false, row.note))
        .join('')}</div>`
    : `<div class="tk-empty tkcal-pane-empty">${ICONS.done}<p class="tk-empty-title">Nothing on this day</p><p class="tk-empty-sub">Add one above, or pick another day.</p></div>`;

  return `<aside class="tkcal-daypane">${head}${add}${list}</aside>`;
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

function selectDay(key: string): void {
  const parsed = parseWhen(`${key}T00:00:00`) ?? parseWhen(key);
  if (!parsed) return;
  selectedDay = startOfDay(parsed);
  render();
}

/** Every active task with its note, per day key (due date or reminder). */
function collectByDay(now: Date): Map<string, AggTask[]> {
  const byDay = new Map<string, AggTask[]>();
  for (const row of allActiveTasks()) {
    for (const iso of [row.task.dueDate, row.task.reminderAt]) {
      if (!iso) continue;
      const date = parseWhen(iso);
      if (!date) continue;
      const key = dayKey(date);
      const rows = byDay.get(key) ?? [];
      if (!rows.some((candidate) => candidate.task.id === row.task.id)) {
        rows.push(row);
        byDay.set(key, rows);
      }
    }
  }
  for (const rows of byDay.values()) {
    rows.sort((a, b) => anchorTime(a.task, now) - anchorTime(b.task, now));
  }
  return byDay;
}

/** The selected day's tasks: due that day or reminding that day, by time. */
function dayTasks(day: Date, now: Date): AggTask[] {
  return allActiveTasks()
    .filter((row) => {
      for (const iso of [row.task.dueDate, row.task.reminderAt]) {
        if (!iso) continue;
        const date = parseWhen(iso);
        if (
          date &&
          date.getFullYear() === day.getFullYear() &&
          date.getMonth() === day.getMonth() &&
          date.getDate() === day.getDate()
        ) {
          return true;
        }
      }
      return false;
    })
    .sort((a, b) => anchorTime(a.task, now) - anchorTime(b.task, now));
}

function allActiveTasks(): AggTask[] {
  const out: AggTask[] = [];
  for (const list of taskNotes.lists()) {
    const entry = taskNotes.noteById(list.id);
    if (!entry) continue;
    for (const task of entry.model.tasks) {
      if (!task.completed) out.push({ task, note: list });
    }
  }
  return out;
}

/** The stamp that times a reminder inside its day — the first of the
 * reminder time and the due date that carries a real time. */
function timedAnchorOn(task: Task): Date | null {
  for (const iso of [task.reminderAt, task.dueDate]) {
    if (!iso) continue;
    const date = parseWhen(iso);
    if (date && hasTime(date)) return date;
  }
  return null;
}

function anchorTime(task: Task, now: Date): number {
  const timed = timedAnchorOn(task);
  if (timed) return timed.getTime();
  for (const iso of [task.dueDate, task.reminderAt]) {
    if (!iso) continue;
    const date = parseWhen(iso);
    if (date) return date.getTime();
  }
  return now.getTime();
}

// ---------------------------------------------------------------------------
// Date helpers (local — the month math only)
// ---------------------------------------------------------------------------

interface MonthCursor {
  year: number;
  month: number;
}

function firstOfMonth(day: Date): MonthCursor {
  return { year: day.getFullYear(), month: day.getMonth() };
}

function sameMonth(day: Date, cursor: MonthCursor): boolean {
  return day.getFullYear() === cursor.year && day.getMonth() === cursor.month;
}

/** The weeks (Sun-led) the month spans, 5 or 6 of them, adjacent-month
 * days included — the grid always fills its rectangle. */
function monthWeeks(cursor: MonthCursor): Date[][] {
  const first = new Date(cursor.year, cursor.month, 1);
  const start = startOfDay(first);
  start.setDate(start.getDate() - start.getDay());
  const total = new Date(cursor.year, cursor.month + 1, 0).getDate();
  const lead = first.getDay();
  const cells = Math.ceil((lead + total) / 7) * 7;
  const weeks: Date[][] = [];
  for (let index = 0; index < cells; index += 7) {
    const week: Date[] = [];
    for (let day = 0; day < 7; day += 1) {
      const date = new Date(start);
      date.setDate(start.getDate() + index + day);
      week.push(date);
    }
    weeks.push(week);
  }
  return weeks;
}

function dayKey(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// ---------------------------------------------------------------------------
// The pane's quick-add (bound once, delegated)
// ---------------------------------------------------------------------------

/** Wires the pane's add row: Enter or the button files the reminder.
 * Called by the hub's init (once — the delegation survives re-renders
 * because it reads the input live from the DOM). */
export function bindCalendarQuickAdd(): void {
  const host = calendarEl();
  if (!host) return;
  host.addEventListener('click', (event) => {
    if (!(event.target as Element).closest('[data-cal-add-submit]')) return;
    submitPaneAdd();
  });
  host.addEventListener('keydown', (event) => {
    const input = (event.target as Element).closest<HTMLInputElement>('[data-cal-add-input]');
    if (!input || event.key !== 'Enter') return;
    event.preventDefault();
    submitPaneAdd();
  });
}

function submitPaneAdd(): void {
  const input = calendarEl()?.querySelector<HTMLInputElement>('[data-cal-add-input]');
  if (!input || !hooks) return;
  const raw = input.value.trim();
  if (!raw) {
    input.focus();
    return;
  }
  // The day pane's contract: the picked day owns the date unless the
  // line itself names one ("friday 3pm" while Thursday is picked files
  // to Friday). The natural-language speaks first, the day fills in.
  const parsed = parseQuickAdd(raw, new Date());
  const title = parsed.matched.length > 0 ? parsed.title : raw;
  const dueDate =
    // OR, not ??: the parser returns '' for "no date words" and '' is a
    // value, not an absence — the picked day must fill in.
    parsed.dueDate || dateAndTimeToIso(dayKey(selectedDay), timeOf(parsed.reminderAt) ?? '09:00');
  input.value = '';
  hooks.quickAddOnDay(title, dueDate);
  // The add re-rendered the view — quickAddOnDay lands in renderHub,
  // which rebuilds the pane's DOM wholesale. The node `input` points at
  // is detached now, and focusing a detached node is a silent no-op:
  // focus falls to body and the type-Enter-next rhythm dies. Re-query
  // the LIVE field and hand the caret to it.
  calendarEl()?.querySelector<HTMLInputElement>('[data-cal-add-input]')?.focus();
}

/** A reminder stamp's time half, when it carries one. */
function timeOf(iso: string): string | null {
  const date = parseWhen(iso);
  if (!date || !hasTime(date)) return null;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Kept for the hub's view-switch: the calendar owns no shared draft. */
export function clearCalendarAdd(): void {
  const input = calendarEl()?.querySelector<HTMLInputElement>('[data-cal-add-input]');
  if (input) input.value = '';
}
