/**
 * The per-tab viewport memory — issue #163's switch carry.
 *
 * "Switching tabs loses your place": the model kept a note's content
 * but not its viewport — switching back landed at the top (caret 0,
 * scroll 0). This module owns what the switch now carries: the caret
 * (or selection) and the pane's scroll, captured from the OUTGOING
 * surface while it is still live and replayed into the freshly painted
 * incoming one.
 *
 * The memory is per-manager, in-session only, never persisted — and it
 * lives HERE rather than in any surface so a surface re-mount (switch
 * away → switch back → another note → back) can never lose it.
 *
 * Participation is per-surface and opt-in via the NoteSurface contract
 * (editor/surface.ts): the html surface speaks stream offsets and the
 * editor host's scrollTop; the markdown surface speaks the textarea's
 * selectionStart/End and both split panes. Tasks and drawing own their
 * state — their surfaces never answer, and there is simply no entry
 * for them.
 */

import { noteSurfaceFor, type SurfaceViewport } from '../editor/surface';
import type { NoteTab } from './domain';

/** The model's read seam — exactly what the memory needs, nothing more
 *  (the model's own spellings answer structurally). */
export interface ViewportModel {
  activeTab(): NoteTab | null | undefined;
  tabOf(id: string): NoteTab | null | undefined;
}

/** Carries viewports across switches and purges. Owned by TabManager. */
export class ViewportMemory {
  private readonly viewports = new Map<string, SurfaceViewport>();
  private readonly model: ViewportModel;

  constructor(model: ViewportModel) {
    this.model = model;
  }

  /**
   * Captures the OUTGOING note's viewport while its surface is still
   * live. Call at the top of the switch, before anything repaints.
   */
  captureOutgoing(host: HTMLElement | null): void {
    const outgoing = this.model.activeTab();
    if (!outgoing || !host) {
      return;
    }
    const surface = noteSurfaceFor(outgoing);
    if (!surface.captureViewport) {
      return;
    }
    const viewport = surface.captureViewport(host);
    if (viewport) {
      this.viewports.set(outgoing.id, viewport);
    }
  }

  /** Replays a note's remembered viewport after its surface painted. */
  restoreInto(tabId: string, host: HTMLElement | null): void {
    const viewport = this.viewports.get(tabId);
    if (!viewport || !host) {
      return;
    }
    const tab = this.model.tabOf(tabId);
    if (!tab) {
      return;
    }
    noteSurfaceFor(tab).restoreViewport?.(host, viewport);
  }

  /** A note that leaves forever takes its memory with it. */
  forget(tabId: string): void {
    this.viewports.delete(tabId);
  }
}
