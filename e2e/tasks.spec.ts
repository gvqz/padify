import { expect, test, type Locator, type Page } from '@playwright/test';
import { seedSettings } from './helpers';
import { useZeroPageErrorBar } from './helpers';

useZeroPageErrorBar();

/**
 * Reminders — task lists as notes, pinned end to end.
 *
 * The pure logic (view math, sanitization, the sweep's once-guard) is
 * unit-tested in src/features/tasks/note/*.test.ts and src/features/tasks/hub/
 * aggregate.test.ts; what only a browser can prove is the wiring: the
 * type menu creates a task list NOTE, its page composes tasks that
 * persist through the real notes storage, the Reminders PAGE (one
 * sidebar + the views) opens from the calendar doors and from the
 * sidebar's own destinations, aggregated views span notes with origin
 * chips that open the note, the calendar view lays every dated task on
 * one month grid beside the day's agenda, and the modal-era data
 * migrates into notes once.
 *
 * Zero-console-error bar, same as the rest of the suite.
 */

/** Creates a task list note through the type menu — the user's door. */
async function newTaskList(page: Page): Promise<void> {
  await page.locator('#addTabTypeMenu').click();
  await page
    .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Task list' })
    .click();
}

/**
 * The calendar door's two seats: the topbar's notes corner at tablet
 * widths up (the 2026-12-20 Concept A moved it out of the rail head),
 * the notes drawer's head on phones. One door is visible per viewport —
 * :visible picks it, so the spec tests the door the user actually
 * touches instead of an id that only one width can show.
 */
function calendarDoor(page: Page): Locator {
  return page.locator('[data-rail-calendar]:visible');
}

/** The visible door's today-count badge (the same two seats, same rule). */
function calendarDot(page: Page): Locator {
  return page.locator('[data-rail-calendar-dot]:visible');
}

/** A sidebar destination opens its view (the page's whole navigation).
 * The sidebar lives INSIDE the page — a closed page opens first, the
 * same door the user uses. */
async function openHubView(page: Page, view: string): Promise<void> {
  const hub = page.locator('#tasksHub');
  if (!(await hub.isVisible())) {
    await calendarDoor(page).click();
    await expect(hub).toBeVisible();
  }
  await page.locator(`#tkhSideNav [data-view="${view}"]`).click();
  await expect(hub).toBeVisible();
}

test.describe('task list notes', () => {
  test('the type menu creates a task list note with its page and composer', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);

    // The strip badges the note with the list's colored circle.
    const activeTab = page.locator('#tabStripTabs .tab-strip-tab.active');
    await expect(activeTab.locator('.tab-strip-list-dot')).toBeVisible();

    // The page paints in the editor host: title input, count, quick-add.
    await expect(page.locator('#note .tkp')).toBeVisible();
    await expect(page.locator('.tkp-title')).toBeFocused();
    await expect(page.locator('.tkp [data-composer-input]')).toHaveAttribute(
      'placeholder',
      'Add a reminder — “dentist tomorrow 9am” works',
    );
    await expect(page.locator('.tkp .tk-empty')).toBeVisible();
    // The rich toolbar is for rich notes — not this surface.
    await expect(page.locator('#richToolbar')).toBeHidden();
  });

  test('adding, completing and uncompleting through the real notes storage', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);

    // Type a task into the quick-add; the chips ride the row itself.
    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('Water the fern');
    await expect(page.locator('.tkp .tk-quickadd')).toBeVisible();
    await input.press('Enter');

    // It lands on the page and the header count says one.
    const row = page.locator('.tk-task-wrap', { hasText: 'Water the fern' }).first();
    await expect(row).toBeVisible();
    await expect(page.locator('.tkp-count')).toHaveText('1');

    // Complete it: the circle fills, the row sinks to the completed trailer.
    await row.locator('.tk-check').click();
    await expect(page.locator('.tk-done-toggle')).toBeVisible();
    await expect(page.locator('.tk-done-toggle')).toHaveText(/1 Completed/);
    await expect(page.locator('.tkp-count')).toHaveText('0');

    // Uncomplete it from the trailer: back to active.
    await page.locator('.tk-done-toggle').click();
    await page.locator('.tk-done-rows .tk-check').first().click();
    await expect(page.locator('.tkp-count')).toHaveText('1');

    // Reload — the note, its task and its state all come back.
    await page.reload();
    await expect(page.locator('#note .tkp')).toBeVisible();
    await expect(page.locator('.tk-task-wrap', { hasText: 'Water the fern' })).toBeVisible();
    await expect(page.locator('.tkp-count')).toHaveText('1');
  });

  test('the inline editor renames, flags, and deletes — and the popover-focus regression stays fixed', async ({
    page,
  }) => {
    await page.goto('/');
    await newTaskList(page);

    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('Buy oat milk');
    await input.press('Enter');

    const row = page.locator('.tk-task-wrap', { hasText: 'Buy oat milk' }).first();
    await row.locator('.tk-task-main').click();

    const editor = row.locator('.tk-editor');
    await expect(editor).toBeVisible();
    await editor.locator('.tk-editor-title').fill('Buy OAT milk (the good one)');
    await editor.locator('.tk-editor-notes').fill('the barista edition');
    await editor.locator('.tk-editor-title').press('Enter');

    const updated = page
      .locator('.tk-task-wrap', { hasText: 'Buy OAT milk (the good one)' })
      .first();
    await expect(updated).toBeVisible();
    await expect(updated.locator('.tk-notes')).toHaveText('the barista edition');

    // Reopen: choosing a date preset from the anchored popover used to
    // close the editor (the #144 regression — pinned here for the note
    // page too; the flag chip covers the same "menu inside the editor"
    // ground the priority chip once did).
    await updated.locator('.tk-task-main').click();
    await expect(editor).toBeVisible();
    await editor.locator('[data-editor-flag]').click();
    await editor.locator('.tk-editor-title').click();
    await expect(editor).toBeVisible();
    await expect(updated.locator('.tk-flag')).toBeVisible();

    // Same for a date preset from the when-popover.
    await editor.locator('[data-editor-when="date"]').click();
    await page.locator('[data-when-preset="tomorrow"]').click();
    await expect(editor).toBeVisible();
    await expect(updated.locator('.tk-chip-due')).toContainText('Tomorrow');

    // The editor still commits normally afterwards.
    await editor.locator('.tk-editor-title').press('Enter');
    await expect(editor).toBeHidden();

    // Delete it; the page empties again.
    await updated.locator('.tk-task-main').click();
    await page.locator('[data-editor-delete]').click();
    await expect(page.locator('.tkp .tk-empty')).toBeVisible();
  });

  test('renaming the page title renames the note (the strip is the lists home)', async ({
    page,
  }) => {
    await page.goto('/');
    await newTaskList(page);

    await page.locator('.tkp-title').fill('Groceries');
    await page.locator('.tkp-title').press('Enter');
    const activeTab = page.locator('#tabStripTabs .tab-strip-tab.active');
    await expect(activeTab).toContainText('Groceries');
    // The Reminders page's sidebar is the lists' second face — renamed
    // live, from the same note name.
    await calendarDoor(page).click();
    await expect(page.locator('#tasksHub')).toBeVisible();
    await expect(page.locator('#tkhSideLists .tkh-list-row').first()).toContainText('Groceries');
    await page.keyboard.press('Escape');
  });

  test('the list color menu repaints the circle', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);

    await page.locator('.tkp-color').click();
    await page.locator('[data-list-color="green"]').click();
    await expect(page.locator('.tkp')).toHaveClass(/tk-c-green/);
    await expect(
      page.locator('#tabStripTabs .tab-strip-tab.active .tab-strip-list-dot'),
    ).toHaveAttribute('data-color', 'green');
  });

  test('the quick-add wears two chips, the editor four — no priority anywhere', async ({
    page,
  }) => {
    await page.goto('/');
    await newTaskList(page);

    // The quick-add's chips: Date, Flag. No Priority, no Remind (the
    // natural language speaks "at 9" now).
    await page.locator('.tkp [data-composer-input]').click();
    await expect(page.locator('.tkp [data-composer-priority]')).toHaveCount(0);
    await expect(page.locator('.tkp [data-composer-flag]')).toBeVisible();
    await expect(page.locator('.tkp .tk-quickadd-tools .tk-chip-btn')).toHaveCount(2);

    // A task lands; its editor wears Date / Remind / Flag / Delete only,
    // and the row paints no ! marks even though the model still carries
    // the field for old notes.
    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('Priorities are not a feature');
    await input.press('Enter');
    const row = page.locator('.tk-task-wrap', { hasText: 'Priorities are not a feature' });
    await row.locator('.tk-task-main').click();
    await expect(row.locator('.tk-editor')).toBeVisible();
    await expect(page.locator('[data-editor-priority]')).toHaveCount(0);
    await expect(page.locator('.tk-editor-chips .tk-chip-btn')).toHaveCount(4);
    await expect(page.locator('[data-editor-delete]')).toBeVisible();
    await expect(row.locator('.tk-prio')).toHaveCount(0);
  });
});

test.describe('the Reminders page — one sidebar, the views', () => {
  test('the door opens the page from any note, and closing hands the stage back', async ({
    page,
  }) => {
    await page.goto('/');

    // No task notes yet — the door still opens the page (its views are
    // the feature's whole navigation).
    await calendarDoor(page).click();
    await expect(page.locator('#tasksHub')).toBeVisible();
    // The notes rail stands down so the page spans the app…
    await expect(page.locator('#tabRail')).toBeHidden();
    await expect(page.locator('body')).toHaveClass(/tasks-hub-open/);
    // …and the door reflects its open state.
    await expect(calendarDoor(page)).toHaveAttribute('aria-expanded', 'true');

    // Escape hands the stage back: the rail returns, the door relaxes.
    await page.keyboard.press('Escape');
    await expect(page.locator('#tasksHub')).toBeHidden();
    await expect(page.locator('#tabRail')).toBeVisible();
    await expect(calendarDoor(page)).toHaveAttribute('aria-expanded', 'false');
  });

  test('the sidebar navigates: destinations open their views with counts', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);
    const input = page.locator('.tkp [data-composer-input]');
    // The date chip belongs to the DRAFT: set it before submitting, so
    // the task is born dated (Today's whole business).
    await input.fill('Buy milk');
    await page.locator('.tkp [data-composer-when="date"]').click();
    await page.locator('[data-when-preset="today"]').click();
    await input.press('Enter');

    // The page opens on the calendar (the door's view); the sidebar's
    // destinations walk from there.
    await calendarDoor(page).click();
    await expect(page.locator('#tkhTitle')).toContainText(/\w+ \d{4}/u); // "December 2026"

    await openHubView(page, 'today');
    await expect(page.locator('#tkhTitle')).toHaveText('Today');
    // The dated task is Today's whole business.
    await expect(page.locator('#tkhSections .tk-task-wrap', { hasText: 'Buy milk' })).toBeVisible();
    await expect(page.locator('#tkhSections .tk-task-wrap')).toHaveCount(1);

    await openHubView(page, 'all');
    await expect(page.locator('#tkhTitle')).toHaveText('All');

    // The fresh list shows in My Lists; opening it is opening the note.
    const listRow = page.locator('#tkhSideLists .tkh-list-row').first();
    await expect(listRow).toContainText('Untitled list');
    await listRow.click();
    await expect(page.locator('#tasksHub')).toBeHidden();
    await expect(page.locator('.tkp-title')).toBeVisible();
  });

  test('the hub aggregates across notes with origin chips that open the note', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);
    await page.locator('.tkp-title').fill('Travel');
    await page.locator('.tkp-title').press('Enter');
    let input = page.locator('.tkp [data-composer-input]');
    await input.fill('Book ryokan');
    await input.press('Enter');

    // A second list, with a task due today.
    await newTaskList(page);
    await page.locator('.tkp-title').fill('Home');
    await page.locator('.tkp-title').press('Enter');
    input = page.locator('.tkp [data-composer-input]');
    // The date chip belongs to the DRAFT: set it before submitting, so
    // the task is born with its due date (the composer's quick-add).
    await input.fill('Buy milk');
    await page.locator('.tkp [data-composer-when="date"]').click();
    await page.locator('[data-when-preset="today"]').click();
    await input.press('Enter');

    // Today (via the sidebar, while the task note is active) shows only
    // the dated task, with its origin chip naming the owning note.
    await openHubView(page, 'today');
    await expect(page.locator('#tkhTitle')).toHaveText('Today');
    const milk = page.locator('#tkhSections .tk-task-wrap', { hasText: 'Buy milk' }).first();
    await expect(milk).toBeVisible();
    await expect(milk.locator('.tk-origin')).toContainText('Home');
    await expect(
      page.locator('#tkhSections .tk-task-wrap', { hasText: 'Book ryokan' }),
    ).toHaveCount(0);

    // The origin chip opens that note — and lands ON the task's row
    // (D1(c): the dated row is the answer, bloomed once, not a cold
    // note top the user must scan).
    await milk.locator('.tk-origin').click();
    await expect(page.locator('#tasksHub')).toBeHidden();
    await expect(page.locator('.tkp-title')).toHaveValue('Home');
    const milkRow = page.locator('#note .tk-task-wrap', { hasText: 'Buy milk' });
    await expect(milkRow).toHaveClass(/is-revealed/);
  });

  test('an origin chip lands a below-the-fold row centered in the editor', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);
    await page.locator('.tkp-title').fill('Deep list');
    await page.locator('.tkp-title').press('Enter');
    const input = page.locator('.tkp [data-composer-input]');

    // Fifteen dated tasks. The first-created lands LAST in the page
    // (newest first) — far below the fold of a 800px-tall editor.
    await input.fill('The bottom row today');
    await input.press('Enter');
    for (let i = 1; i <= 14; i++) {
      await input.fill(`Filler number ${i} today`);
      await input.press('Enter');
    }

    // Today lists them all, each with its origin chip.
    await openHubView(page, 'today');
    await expect(page.locator('#tkhTitle')).toHaveText('Today');
    await expect(page.locator('#tkhSections .tk-task-wrap')).toHaveCount(15);

    // Open the OLDEST task's note from its chip: the reveal must scroll
    // the row into the editor's view (it started far outside it).
    const bottom = page
      .locator('#tkhSections .tk-task-wrap', { hasText: 'The bottom row' })
      .first();
    await expect(bottom).toBeVisible();
    await bottom.locator('.tk-origin').click();
    await expect(page.locator('#tasksHub')).toBeHidden();
    await expect(page.locator('.tkp-title')).toHaveValue('Deep list');

    const row = page.locator('#note .tk-task-wrap', { hasText: 'The bottom row' });
    await expect(row).toHaveClass(/is-revealed/);
    const rowBox = await row.boundingBox();
    const editorBox = await page.locator('#textareaContainer').boundingBox();
    expect(rowBox).not.toBeNull();
    expect(editorBox).not.toBeNull();
    expect(rowBox!.y).toBeGreaterThanOrEqual(editorBox!.y);
    expect(rowBox!.y + rowBox!.height).toBeLessThanOrEqual(editorBox!.y + editorBox!.height);
  });

  test("the All view's heads name the lists; the rows don't repeat them", async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);
    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('First chore');
    await input.press('Enter');
    await input.fill('Second chore');
    await input.press('Enter');

    await openHubView(page, 'all');
    await expect(page.locator('#tkhTitle')).toHaveText('All');

    // The section head carries the list (dot + name); the active rows
    // carry NO origin chip — the head already said it.
    const section = page.locator('#tkhSections .tk-section').first();
    await expect(section.locator('.tk-section-head h5')).toContainText('Untitled list');
    await expect(section.locator('.tk-origin')).toHaveCount(0);
    await expect(section.locator('.tk-task-wrap')).toHaveCount(2);
  });

  test('completing from the page writes through to the note', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);
    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('Sweep write-through');
    await input.press('Enter');

    await openHubView(page, 'all');
    // The All view carries the dateless task (Today would not).
    const row = page
      .locator('#tkhSections .tk-task-wrap', { hasText: 'Sweep write-through' })
      .first();
    await expect(row).toBeVisible();
    await row.locator('.tk-check').click();
    // The completion sinks the row into the collapsed trailer — open it
    // to reach the row's origin chip.
    const trailer = page.locator('#tkhSections .tk-done-toggle');
    await expect(trailer).toBeVisible();
    await trailer.click();

    // The note behind the page reflects the write (open it to check).
    await page.locator('#tkhSections .tk-done-rows .tk-task-wrap .tk-origin').first().click();
    await expect(page.locator('#tasksHub')).toBeHidden();
    // The note's own page carries the trailer (scope matters: the hidden
    // page still holds its own DOM, trailer and all)…
    await expect(page.locator('#note .tk-done-toggle')).toBeVisible();
    // …and the reveal lands on the COMPLETED row: the trailer stood
    // itself open for it and the row wears the bloom (D1(c) — even a
    // sunk row is the answer, not a note top to dig through).
    await expect(page.locator('#note .tk-done-rows .tk-task-wrap').first()).toHaveClass(
      /is-revealed/,
    );
  });

  test('search spans notes from the sidebar, and clearing goes back', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);
    await page.locator('.tkp-title').fill('Travel');
    await page.locator('.tkp-title').press('Enter');
    await page.locator('.tkp [data-composer-input]').fill('Find me by name');
    await page.locator('.tkp [data-composer-input]').press('Enter');

    await openHubView(page, 'today');
    await page.locator('#tkhSearchInput').fill('find me');
    await expect(page.locator('#tkhTitle')).toHaveText('Search');
    await expect(
      page.locator('#tkhSections .tk-task-wrap', { hasText: 'Find me by name' }),
    ).toBeVisible();
    await expect(page.locator('#tkhSections .tk-task-wrap')).toHaveCount(1);

    // Clearing goes BACK, not out: the view the user searched from is
    // still the context.
    await page.locator('#tkhSearchClear').click();
    await expect(page.locator('#tkhTitle')).toHaveText('Today');
    await expect(page.locator('#tasksHub')).toBeVisible();
  });
});

test.describe('the calendar view', () => {
  test('the door opens it from any note, and the month grid rules the page', async ({ page }) => {
    await page.goto('/');

    // The calendar icon sits in the topbar's notes corner; clicking it
    // opens the one calendar even while a plain note is active.
    await expect(calendarDoor(page)).toBeVisible();
    await calendarDoor(page).click();
    await expect(page.locator('#tasksHub')).toBeVisible();
    await expect(page.locator('.tkcal-cells .tkcal-cell')).toHaveCount(35);
    // The head's title IS the month.
    await expect(page.locator('#tkhTitle')).toContainText(/\w+ \d{4}/u);

    // The door reflects its open state; Escape closes both.
    await expect(calendarDoor(page)).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(page.locator('#tasksHub')).toBeHidden();
    await expect(calendarDoor(page)).toHaveAttribute('aria-expanded', 'false');
  });

  test('adds from the day pane — chip on the cell, row in the pane', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);
    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('Water the fern');
    await input.press('Enter');

    await calendarDoor(page).click();

    // The calendar view's list composer stands down — adding happens in
    // the day pane.
    await expect(page.locator('#tkhListPage .tk-quickadd-wrap')).toBeHidden();

    // The pane's field is always there: type, Enter, next.
    const quick = page.locator('[data-cal-add-input]');
    await quick.fill('Feed the fern');
    await quick.press('Enter');

    // It lands as a chip on today's cell and a row in the pane — and
    // the field keeps the caret for the next one.
    await expect(
      page.locator('.tkcal-cell.is-today .tkcal-chip', { hasText: 'Feed the fern' }),
    ).toBeVisible();
    await expect(
      page.locator('.tkcal-pane-rows .tk-task-wrap', { hasText: 'Feed the fern' }),
    ).toBeVisible();
    await expect(page.locator('[data-cal-add-input]')).toBeFocused();

    // Escape clears the field without leaving the view.
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-cal-add-input]')).not.toBeFocused();
    await expect(page.locator('#tasksHub')).toBeVisible();
  });

  test("the calendar's FIRST quick-add creates its list in the background — no editor hijack", async ({
    page,
  }) => {
    await page.goto('/');

    // No task lists exist yet — the state the QA finding lived in. The
    // calendar opens from the topbar door with the blank boot note (a
    // plain note) as the active editor view underneath.
    await calendarDoor(page).click();
    await expect(page.locator('#tasksHub')).toBeVisible();

    const quick = page.locator('[data-cal-add-input]');
    await quick.fill('Renew the passport');
    await quick.press('Enter');

    // The reminder lands: a row in the day pane…
    await expect(
      page.locator('.tkcal-pane-rows .tk-task-wrap', { hasText: 'Renew the passport' }),
    ).toBeVisible();

    // …and THE HIJACK IS GONE: the calendar keeps the stage (no page
    // close, no switch to a brand-new "Untitled list" note)…
    await expect(page.locator('#tasksHub')).toBeVisible();

    // …the editor underneath is still the note the user left it on, and
    // the first list was born in the BACKGROUND — a second strip tab,
    // never an editor takeover.
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator('#tasksHub')).toBeHidden();
    await expect(page.locator('#tabStripTabs .tab-strip-tab')).toHaveCount(2);
    await expect(page.locator('#tabStripTabs .tab-strip-tab.active')).toContainText(/Untitled/i);

    // The background list is real: it carries the reminder.
    await page.locator('#tabStripTabs .tab-strip-tab', { hasText: /Task list/i }).click();
    await expect(
      page.locator('#note .tk-task-wrap', { hasText: 'Renew the passport' }),
    ).toBeVisible();
  });

  test('dated tasks chip their day and the day panel lists them', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);
    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('Ship the letters');
    await input.press('Enter');
    // Give the fresh task a due date of TODAY via the editor's popover.
    const row = page.locator('.tk-task-wrap', { hasText: 'Ship the letters' }).first();
    await row.locator('.tk-task-main').click();
    await page.locator('[data-editor-when="date"]').click();
    await page.locator('[data-when-preset="today"]').click();
    await page.locator('.tk-editor-title').press('Enter');

    // Open the calendar from the door.
    await calendarDoor(page).click();

    // Today's cell is selected by default and carries the task as a
    // chip (tinted with the list's color).
    const todayCell = page.locator('.tkcal-cell.is-today');
    await expect(todayCell).toHaveClass(/is-selected/);
    await expect(todayCell.locator('.tkcal-chip')).toHaveCount(1);
    await expect(todayCell.locator('.tkcal-chip')).toHaveText(/Ship the letters/u);

    // …and the day panel lists the task with its due chip.
    const pane = page.locator('.tkcal-daypane');
    await expect(pane.locator('.tk-task-wrap', { hasText: 'Ship the letters' })).toBeVisible();
    await expect(pane.locator('.tk-chip-due')).toContainText('Today');

    // The today count also badges the door.
    await expect(calendarDot(page)).toHaveText('1');
  });

  test('picking a day moves the agenda; Today walks the selection home', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);
    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('Future thing');
    await input.press('Enter');
    const row = page.locator('.tk-task-wrap', { hasText: 'Future thing' }).first();
    await row.locator('.tk-task-main').click();
    await page.locator('[data-editor-when="date"]').click();
    await page.locator('[data-when-preset="nextWeek"]').click();
    await page.locator('.tk-editor-title').press('Enter');

    await calendarDoor(page).click();

    // "Next Week" can land in the NEXT month, and a month's grid only
    // carries its own leading/trailing days — walk forward until the
    // chip is on stage, then pick its cell.
    const key = await page.evaluate(() => {
      const d = new Date();
      d.setDate(d.getDate() + 7);
      const pad = (v: number): string => String(v).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    });
    for (let hop = 0; hop < 2; hop++) {
      const onStage = await page.locator(`.tkcal-cell[data-cal-day="${key}"] .tkcal-chip`).count();
      if (onStage > 0) break;
      await page.locator('[data-cal-nav="1"]').click();
    }
    // The day NUMERAL is the select gesture — a busy cell's chip is the
    // open-the-note gesture, and a dated cell always carries its chip.
    await page.locator(`.tkcal-cell[data-cal-day="${key}"] .tkcal-num`).click();

    // The agenda moved to the picked day: the row is there, today's
    // is not.
    const pane = page.locator('.tkcal-daypane');
    await expect(pane.locator('.tk-task-wrap', { hasText: 'Future thing' })).toBeVisible();
    await expect(page.locator('.tkcal-cell.is-today')).not.toHaveClass(/is-selected/);

    // The Today button walks the selection home from any month.
    await page.locator('[data-cal-today]').click();
    await expect(page.locator('.tkcal-cell.is-today')).toHaveClass(/is-selected/);
    await expect(pane.locator('.tk-empty')).toBeVisible();
  });

  test('month navigation walks the grid and Today comes home', async ({ page }) => {
    await page.goto('/');
    await calendarDoor(page).click(); // the page on the calendar

    const title = page.locator('#tkhTitle');
    const first = await title.textContent();
    await page.locator('[data-cal-nav="1"]').click();
    await expect(title).not.toHaveText(first!);
    await page.locator('[data-cal-nav="-1"]').click();
    await page.locator('[data-cal-nav="-1"]').click();
    await expect(title).not.toHaveText(first!);
    // The Today button is always at hand, and it walks the month home.
    await page.locator('[data-cal-today]').click();
    await expect(page.locator('.tkcal-cell.is-today')).toHaveClass(/is-selected/);
  });

  test('adjacent-month cells keep their events — a task never vanishes off the glass', async ({
    page,
  }) => {
    await page.goto('/');
    await newTaskList(page);
    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('Edge of the month');
    await input.press('Enter');
    const row = page.locator('.tk-task-wrap', { hasText: 'Edge of the month' }).first();
    await row.locator('.tk-task-main').click();
    // Due the 1st of NEXT month: the popover walks a month and picks
    // its first day.
    await page.locator('[data-editor-when="date"]').click();
    await page.locator('[data-when-nav="1"]').click();
    await page.locator('.tk-wgrid-day:not(.is-blank)').first().click();
    await page.locator('.tk-editor-title').press('Enter');

    await calendarDoor(page).click();

    // The first of next month always rides THIS month's trailing week —
    // and its cell keeps the chip, painted muted (is-outside), instead
    // of dropping the reminder because the month moved on.
    const key = await page.evaluate(() => {
      const d = new Date();
      const next = new Date(d.getFullYear(), d.getMonth() + 1, 1);
      const pad = (v: number): string => String(v).padStart(2, '0');
      return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-01`;
    });
    const edgeCell = page.locator(`.tkcal-cell.is-outside[data-cal-day="${key}"]`);
    await expect(edgeCell).toHaveCount(1);
    await expect(edgeCell.locator('.tkcal-chip', { hasText: 'Edge of the month' })).toBeVisible();
  });

  test('the day pane files timed reminders — the chip wears its hour', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);
    await calendarDoor(page).click();

    // The pane's natural-language: "9am" rides the line into a time.
    const quick = page.locator('[data-cal-add-input]');
    await quick.fill('Standup 9am');
    await quick.press('Enter');

    // Today's cell carries the chip with its hour; the pane's row wears
    // the full stamp on its due chip.
    const chip = page.locator('.tkcal-cell.is-today .tkcal-chip', { hasText: 'Standup' });
    await expect(chip).toBeVisible();
    await expect(chip.locator('.tkcal-chip-time')).toContainText(/AM/u);
    const paneRow = page.locator('.tkcal-pane-rows .tk-task-wrap', { hasText: 'Standup' });
    await expect(paneRow.locator('.tk-chip-due')).toContainText('9:00 AM');
  });

  test('completing from the agenda empties the day into its friendly copy', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);
    await page.locator('.tkp-title').fill('Personal');
    await page.locator('.tkp-title').press('Enter');
    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('Day pane thing today');
    await input.press('Enter');

    await calendarDoor(page).click();

    // The reminder is in the agenda as a REAL row — completing writes
    // through and the day empties into its copy.
    const paneRow = page.locator('.tkcal-pane-rows .tk-task-wrap', { hasText: 'Day pane thing' });
    await expect(paneRow).toBeVisible();
    await expect(paneRow.locator('.tk-origin')).toContainText('Personal');
    await paneRow.locator('.tk-check').click();
    await expect(page.locator('.tkcal-pane-empty')).toBeVisible();
  });
});

test.describe('the migration', () => {
  test('modal-era lists become notes exactly once', async ({ page }) => {
    const now = new Date().toISOString();
    const store = {
      lists: [
        { id: 'l1', name: 'Groceries', color: 'green', createdAt: now, sortOrder: 0 },
        { id: 'l2', name: 'Travel', color: 'teal', createdAt: now, sortOrder: 1 },
      ],
      tasks: [
        {
          id: 'g1',
          title: 'Milk',
          notes: '',
          listId: 'l1',
          completed: false,
          completedAt: '',
          dueDate: '',
          reminderAt: '',
          reminderNotifiedAt: '',
          flagged: false,
          priority: 'none',
          createdAt: now,
          updatedAt: now,
          sortOrder: 0,
        },
        {
          id: 't1',
          title: 'Visa',
          notes: '',
          listId: 'l2',
          completed: true,
          completedAt: now,
          dueDate: '',
          reminderAt: '',
          reminderNotifiedAt: '',
          flagged: false,
          priority: 'none',
          createdAt: now,
          updatedAt: now,
          sortOrder: 0,
        },
      ],
      view: 'all',
    };
    // The helper's first boot stamps the migration flag on an empty
    // store — clear it so the seeded data actually migrates.
    await seedSettings(page, { 'padify-tasks': JSON.stringify(store) }, [
      'padify-tasks-notes-migrated',
    ]);
    await page.goto('/');

    // Both lists are notes now — the note strip is their one home.
    const groceries = page.locator('#tabStripTabs .tab-strip-tab', { hasText: 'Groceries' });
    const travel = page.locator('#tabStripTabs .tab-strip-tab', { hasText: 'Travel' });
    await expect(groceries).toBeVisible();
    await expect(travel).toBeVisible();

    // The tasks rode along (Groceries' page carries its active task).
    await groceries.click();
    await expect(page.locator('.tk-task-wrap', { hasText: 'Milk' })).toBeVisible();

    // Completed history survives too.
    await travel.click();
    await expect(page.locator('.tk-done-toggle')).toHaveText(/1 Completed/);
    await expect(page.locator('.tk-done-toggle')).toBeVisible();

    // And the old data never migrates twice: reload keeps one of each.
    await page.reload();
    await expect(
      page.locator('#tabStripTabs .tab-strip-tab', { hasText: 'Groceries' }),
    ).toHaveCount(1);
    await expect(page.locator('#tabStripTabs .tab-strip-tab', { hasText: 'Travel' })).toHaveCount(
      1,
    );
  });
});

test.describe('the desktop rework — quick-add, tools, popover, destinations', () => {
  test('the quick-add speaks natural language: live chip, date words stripped on submit', async ({
    page,
  }) => {
    await page.goto('/');
    await newTaskList(page);

    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('Call the dentist tomorrow 9am');
    // The live read: the parse sees a date while you type.
    await expect(page.locator('.tkp [data-quickadd-live]')).toHaveText(/Tomorrow\s*9:00 AM/u);
    await input.press('Enter');

    // The when-words went into the date, not the title.
    const row = page.locator('.tk-task-wrap', { hasText: 'Call the dentist' }).first();
    await expect(row).toBeVisible();
    await expect(page.locator('.tk-title', { hasText: 'tomorrow' })).toHaveCount(0);
    await expect(row.locator('.tk-chip-due')).toContainText(/Tomorrow\s*9:00 AM/u);

    // A line without when-words files as plain text, no chip.
    await input.fill('Just a plain note to self');
    await input.press('Enter');
    const plain = page.locator('.tk-task-wrap', { hasText: 'Just a plain note to self' }).first();
    await expect(plain).toBeVisible();
    await expect(plain.locator('.tk-chip-due')).toHaveCount(0);
  });

  test('the row tools set a date and a flag without opening the editor', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);
    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('Hover tools target');
    await input.press('Enter');

    const row = page.locator('.tk-task-wrap', { hasText: 'Hover tools target' }).first();
    // The tools exist on the row (hover-revealed on fine pointers).
    await expect(row.locator('[data-row-when]')).toBeAttached();
    await expect(row.locator('[data-row-flag]')).toBeAttached();

    // The when tool opens the month-grid popover anchored to the row.
    await row.hover();
    await row.locator('[data-row-when]').click();
    const grid = page.locator('.tk-when .tk-wgrid');
    await expect(grid).toBeVisible();
    await grid.locator('.tk-wgrid-day:not(.is-blank)').first().click();
    // The day lands on the row without any accordion ever opening.
    await expect(row.locator('.tk-chip-due')).toBeVisible();
    await expect(row.locator('.tk-editor')).toBeHidden();

    // The flag tool flips the row's flag in one click.
    await row.hover();
    await row.locator('[data-row-flag]').click();
    await expect(row.locator('.tk-flag')).toBeVisible();
  });

  test('the when-popover walks months and picks a far day', async ({ page }) => {
    await page.goto('/');
    await newTaskList(page);
    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('Far away thing');
    await input.press('Enter');
    const row = page.locator('.tk-task-wrap', { hasText: 'Far away thing' }).first();

    await row.hover();
    await row.locator('[data-row-when]').click();
    const grid = page.locator('.tk-when .tk-wgrid');
    const label = grid.locator('.tk-wgrid-month');
    const first = await label.textContent();

    // Next month walks the grid; the value stays untouched so far.
    await grid.locator('[data-when-nav="1"]').click();
    await expect(label).not.toHaveText(first!);
    // …and a day in THAT month lands as the due date.
    await grid.locator('.tk-wgrid-day:not(.is-blank)').first().click();
    await expect(row.locator('.tk-chip-due')).toBeVisible();
    // The popover closed; the grid is gone; the row carries the date.
    await expect(grid).toHaveCount(0);
  });

  test('desktop navigation lives in the sidebar; the close button hands the stage back', async ({
    page,
  }) => {
    await page.goto('/');
    await newTaskList(page);
    const input = page.locator('.tkp [data-composer-input]');
    await input.fill('Visible from everywhere');
    await input.press('Enter');

    // Desktop page heads carry no back arrow — the sidebar navigates,
    // the sidebar's own close button leaves. The door opens the page.
    await calendarDoor(page).click();
    await page.locator('#tkhSideNav [data-view="all"]').click();
    await expect(page.locator('#tkhTitle')).toHaveText('All');
    await expect(page.locator('#tasksHub .tkh-back')).toBeHidden();

    // The sidebar's close button is the way out; the note is right back
    // underneath.
    await page.locator('.tkh-side-close').click();
    await expect(page.locator('#tasksHub')).toBeHidden();
    await expect(
      page.locator('#note .tk-task-wrap', { hasText: 'Visible from everywhere' }),
    ).toBeVisible();
  });

  test('the quick-add lives at the top of the page views with its target chip', async ({
    page,
  }) => {
    await page.goto('/');
    await newTaskList(page);
    await calendarDoor(page).click();
    await page.locator('#tkhSideNav [data-view="all"]').click();
    await expect(page.locator('#tkhTitle')).toHaveText('All');

    // The quick-add sits above the sections, target chip present.
    const quick = page.locator('#tkhListPage .tk-quickadd');
    await expect(quick).toBeVisible();
    await expect(quick.locator('#tkhTarget')).toBeVisible();
    const box = await quick.boundingBox();
    const sectionsBox = await page.locator('#tkhSections').boundingBox();
    expect(box!.y).toBeLessThan(sectionsBox!.y);

    // Filing from the hub lands in the target list and re-renders the view.
    await page.locator('#tasksHub [data-composer-input]').fill('Filed from the hub');
    await page.locator('#tasksHub [data-composer-input]').press('Enter');
    await expect(
      page.locator('#tkhSections .tk-task-wrap', { hasText: 'Filed from the hub' }),
    ).toBeVisible();
  });
});
