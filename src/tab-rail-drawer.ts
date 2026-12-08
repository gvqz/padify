import { $ } from './lib/q';
import type { TabManager } from './tabs';

/**
 * Left note rail drawer — on phones the note rail slides in over the
 * editor behind a backdrop; picking a note, adding one, tapping the
 * backdrop or pressing Escape closes it.
 */

/** Closes the phone drawer from anywhere (e.g. the calendar door). */
export function closeTabRailDrawer(): void {
  const rail = document.getElementById('tabRail');
  const railBackdrop = document.getElementById('tabRailBackdrop');
  const railToggle = document.getElementById('tabRailToggle');
  if (!rail || !rail.classList.contains('open')) return;
  rail.classList.remove('open');
  railBackdrop?.classList.remove('show');
  railToggle?.setAttribute('aria-expanded', 'false');
}

export function initTabRailDrawer(tabManager: TabManager): void {
  const rail = document.getElementById('tabRail');
  const railBackdrop = document.getElementById('tabRailBackdrop');
  const railToggle = document.getElementById('tabRailToggle');

  if (!rail || !railBackdrop || !railToggle) {
    return;
  }

  const setRailOpen = function (open: boolean) {
    rail.classList.toggle('open', open);
    railBackdrop.classList.toggle('show', open);
    railToggle.setAttribute('aria-expanded', String(open));
  };

  // The note list's scrollbar shows itself only while it earns its
  // place: hover and focus are CSS (:hover / :focus-within on #tabStrip),
  // and this relay covers the one case CSS cannot see — the list being
  // scrolled by wheel, touch or keyboard WITHOUT the pointer resting on
  // it. One bound-once listener (the singleton-page rule): each scroll
  // arms a trailing timer that drops .is-scrolling a beat after the
  // scrolling stops, so the thumb fades the way overlay scrollbars do.
  const tabStrip = document.getElementById('tabStrip');
  if (tabStrip) {
    let scrollRevealTimer: number | null = null;
    tabStrip.addEventListener(
      'scroll',
      function () {
        tabStrip.classList.add('is-scrolling');
        if (scrollRevealTimer !== null) window.clearTimeout(scrollRevealTimer);
        scrollRevealTimer = window.setTimeout(function () {
          scrollRevealTimer = null;
          tabStrip.classList.remove('is-scrolling');
        }, 800);
      },
      { passive: true },
    );
  }

  railToggle.addEventListener('click', function () {
    setRailOpen(!rail.classList.contains('open'));
  });
  railBackdrop.addEventListener('click', function () {
    setRailOpen(false);
  });

  // Picking a note (or adding one) closes the drawer on phones.
  tabManager.addPersistListener(function () {
    if (rail.classList.contains('open') && window.matchMedia('(max-width: 820px)').matches) {
      setRailOpen(false);
    }
  });
  $(document).on('keydown', function (event) {
    if (event.key === 'Escape' && rail.classList.contains('open')) {
      setRailOpen(false);
    }
  });
  document.getElementById('unifiedSearchModal')?.addEventListener('show.bs.modal', function () {
    setRailOpen(false);
  });
}
