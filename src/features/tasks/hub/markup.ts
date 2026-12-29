/**
 * The tasks feature's mounted markup — the Reminders PAGE (the hub).
 *
 * One feature root, two layers: note/ is the task note KIND; hub/ is
 * the cross-note feature (this file's layer). The page is the feature's
 * whole navigation: a two-pane shell — the sidebar (search, the smart
 * views with counts, My Lists, the calendar card) and the view pane
 * (list views + the calendar view). It takes over the editor column
 * while open (`body.tasks-hub-open` also stands the notes rail down, so
 * the page spans the app), mounted at boot (boot.ts calls
 * mountTasksMarkup before app init), hidden until the first opening.
 *
 * The skeleton is static; the sidebar's counts/lists and every view's
 * body are (re)rendered by the controllers (hub.ts, calendar.ts).
 * Popovers render into a BODY-level portal (#tkhPortal) — a popover
 * that opens downward from the top of the page inside an
 * overflow-hidden host paints itself out of existence (the old bug);
 * the portal + fixed positioning cannot clip.
 *
 * Pure markup: the controllers own behavior.
 */

import { quickAddRow } from '../note/rows';

const tasksHubHtml = `
<section id="tasksHub" class="tk-scope tkh" hidden aria-label="Reminders">
  <aside class="tkh-side" id="tkhSide" aria-label="Reminders navigation">
    <div class="tkh-side-head">
      <span class="tkh-side-brand">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="m8.5 12.2 2.4 2.4 4.6-5" /></svg>
        <span>Reminders</span>
      </span>
      <button type="button" class="tkh-side-close" data-hub-close title="Close Reminders" aria-label="Close Reminders">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </div>
    <div class="tkh-side-search" id="tkhSideSearch">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
      <input type="search" id="tkhSearchInput" class="tkh-side-search-input" placeholder="Search reminders…" autocomplete="off" spellcheck="false" aria-label="Search reminders" />
      <button type="button" class="tkh-side-search-clear" id="tkhSearchClear" aria-label="Clear search" hidden>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </div>
    <nav class="tkh-side-nav" id="tkhSideNav" aria-label="Reminders views">
      <div class="tkh-nav-grid">
        <button type="button" class="tkh-nav-item tkh-nav-tile" data-view="today" aria-selected="false" title="Today">
          <span class="tkh-tile-top">
            <span class="tkh-nav-icon is-today"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="2.5" /><path d="M8 3v4M16 3v4M3.5 10h17" /><circle cx="12" cy="14.6" r="1.3" fill="currentColor" stroke="none" /></svg></span>
            <span class="tkh-nav-count" data-count="today"></span>
          </span>
          <span class="tkh-nav-label">Today</span>
        </button>
        <button type="button" class="tkh-nav-item tkh-nav-tile" data-view="scheduled" aria-selected="false" title="Scheduled">
          <span class="tkh-tile-top">
            <span class="tkh-nav-icon is-scheduled"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></svg></span>
            <span class="tkh-nav-count" data-count="scheduled"></span>
          </span>
          <span class="tkh-nav-label">Scheduled</span>
        </button>
        <button type="button" class="tkh-nav-item tkh-nav-tile" data-view="all" aria-selected="false" title="All reminders">
          <span class="tkh-tile-top">
            <span class="tkh-nav-icon is-all"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 13h4l2 4.5h5l2-4.5h4" /><path d="M5.3 7.5 3.5 13v4.5a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2V13l-1.8-5.5a2 2 0 0 0-1.9-1.4H7.2a2 2 0 0 0-1.9 1.4z" /></svg></span>
            <span class="tkh-nav-count" data-count="all"></span>
          </span>
          <span class="tkh-nav-label">All</span>
        </button>
        <button type="button" class="tkh-nav-item tkh-nav-tile" data-view="flagged" aria-selected="false" title="Flagged">
          <span class="tkh-tile-top">
            <span class="tkh-nav-icon is-flagged"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 21V4.5C7 3 9 3 11 4.5s4 1.5 6 0V14c-2 1.5-4 1.5-6 0s-4-1.5-6 0" /></svg></span>
            <span class="tkh-nav-count" data-count="flagged"></span>
          </span>
          <span class="tkh-nav-label">Flagged</span>
        </button>
      </div>
      <button type="button" class="tkh-nav-item tkh-nav-completed" data-view="completed" aria-selected="false" title="Completed">
        <span class="tkh-nav-icon"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="m8.3 12.4 2.5 2.5 5-5.4" /></svg></span>
        <span class="tkh-nav-label">Completed</span>
        <span class="tkh-nav-count" data-count="completed"></span>
      </button>
    </nav>
    <div class="tkh-side-lists" id="tkhSideListsWrap">
      <span class="tkh-side-eyebrow">My lists</span>
      <div class="tkh-side-list-rows" id="tkhSideLists"></div>
      <button type="button" class="tkh-nav-item tkh-nav-newlist" data-action="create-list" title="New list">
        <span class="tkh-nav-icon"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 8.5v7M8.5 12h7" /></svg></span>
        <span class="tkh-nav-label">New list</span>
      </button>
    </div>
    <div class="tkh-side-foot">
      <button type="button" class="tkh-nav-item tkh-nav-calendar" data-view="calendar" aria-selected="false" title="The calendar — every dated reminder, one grid">
        <span class="tkh-nav-icon"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="2.5" /><path d="M8 3v4M16 3v4M3.5 10h17" /></svg></span>
        <span class="tkh-nav-label">Calendar</span>
        <span class="tkh-nav-count is-date" data-count="calendar"></span>
      </button>
    </div>
  </aside>
  <div class="tkh-main">
    <header class="tkh-head">
      <button type="button" class="tkh-menu" id="tkhSideButton" title="Reminders views" aria-label="Reminders views" aria-expanded="false">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6.5h16M4 12h16M4 17.5h16" /></svg>
      </button>
      <button type="button" class="tkh-back" data-hub-close title="Back to the note" aria-label="Back to the note">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 12H5M11 18l-6-6 6-6" /></svg>
      </button>
      <div class="tkh-head-titles">
        <div class="tkh-head-line">
          <h4 class="tkh-title" id="tkhTitle">Today</h4>
          <span class="tkh-count" id="tkhCount"></span>
        </div>
        <span class="tkh-subtitle" id="tkhSubtitle"></span>
      </div>
      <span class="tkh-actions" id="tkhActions"></span>
    </header>
    <div class="tkh-body" id="tkhBody">
      <div class="tkh-listpage" id="tkhListPage">
        <div class="tk-quickadd-wrap tkh-quickadd">${quickAddRow({ withTarget: true })}</div>
        <div class="tk-scroll tkh-scroll" id="tkhScroll">
          <div class="tk-sections" id="tkhSections"></div>
          <div class="tk-empty" id="tkhEmpty" hidden></div>
        </div>
      </div>
      <div class="tkh-cal" id="tkhCalendar" hidden></div>
    </div>
  </div>
  <div class="tkh-drawer-backdrop" id="tkhDrawerBackdrop" hidden></div>
</section>`;

/**
 * Mounts the hub container inside the editor column, after the note
 * surface (before .starter-template), plus the body-level popover
 * portal. Called by boot.ts before app init.
 */
export function mountTasksMarkup(): void {
  const container = document.getElementById('textareaContainer');
  if (container && !document.getElementById('tasksHub')) {
    const anchor = container.querySelector('.starter-template');
    if (anchor && anchor.nextSibling) {
      container.insertBefore(createFragment(), anchor.nextSibling);
    } else {
      container.append(createFragment());
    }
  }
  if (!document.getElementById('tkhPortal')) {
    const holder = document.createElement('template');
    // The portal carries .tk-scope: it sits at body level, OUTSIDE the
    // page, so the popovers it hosts would otherwise resolve every
    // --tk-* token to nothing — a transparent surface with no border
    // (light mode "vanished popover", dark mode unreadable text). The
    // class is the token root, not layout: it paints nothing itself.
    holder.innerHTML = '<div id="tkhPortal" class="tk-scope"></div>';
    document.body.append(holder.content);
  }
}

function createFragment(): DocumentFragment {
  const holder = document.createElement('template');
  holder.innerHTML = tasksHubHtml;
  return holder.content;
}
