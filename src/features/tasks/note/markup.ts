/**
 * Task list notes — the NOTE layer's markup (pure HTML string).
 *
 * One feature root, two layers: note/ is the task note KIND (the model,
 * the surface, this page markup); hub/ is the cross-note feature (the
 * rail, the views, the calendar). This file is the note layer's.
 *
 * The page that paints inside the editor host when a task list note is
 * open: a header (list color + inline-editable title + count), the
 * quick-add row at the top of the list (desktop's add affordance), the
 * rows scroll, and the completed tail. No ids: the page is scoped markup
 * the controller queries from its own root.
 */

import { quickAddRow } from './rows';

export function taskListPageMarkup(): string {
  return `
  <div class="tk-scope tkp" data-tasks-page>
    <header class="tkp-head">
      <button type="button" class="tkp-color" data-action="list-color" title="List color" aria-label="List color" aria-haspopup="menu"><span class="tk-dot"></span></button>
      <input type="text" class="tkp-title" maxlength="80" placeholder="Untitled list" aria-label="List name" spellcheck="false">
      <span class="tkp-meta">
        <span class="tkp-count" aria-live="polite"></span>
        <span class="tkp-summary" aria-hidden="true"></span>
      </span>
      <span class="tkp-actions">
        <button type="button" class="tk-chip-btn tk-chip-danger" data-action="clear-completed" hidden>Clear completed</button>
      </span>
    </header>
    <div class="tkp-progress" data-tkp-progress hidden aria-hidden="true"><span class="tkp-progress-fill" data-tkp-progress-fill></span></div>
    <div class="tk-quickadd-wrap tkp-quickadd">${quickAddRow()}</div>
    <div class="tk-scroll tkp-scroll">
      <div class="tk-sections"></div>
      <div class="tk-empty" hidden></div>
    </div>
  </div>`;
}
