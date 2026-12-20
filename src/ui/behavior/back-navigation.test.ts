import { afterEach, describe, expect, it, vi } from 'vitest';
import { popBackSurface, pushBackSurface, type BackSurface } from './back-navigation';

// The coordinator's laws, pinned without a real browser:
//  1. a genuine popstate (the user pressed Back) closes the TOP surface
//     and only the top — and never touches history;
//  2. at most ONE marker entry exists beyond the page's own entry: an
//     open on a marked current reuses it, a close that empties the
//     stack kills the marker into a dead tag instead of calling back();
//  3. the dead tag is inert — a popstate landing on it closes nothing.
//
// jsdom does not traverse on history.back() — and this module never
// calls it (that discipline is the whole point; see the header). The
// tests drive popstate by dispatching the event.

const firePopstate = (): void => {
  window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
};

const marked = (): boolean =>
  (history.state as { padifySurface?: boolean } | null)?.padifySurface === true;

describe('the Back-button coordinator', () => {
  const surfaces: { close: ReturnType<typeof vi.fn> }[] = [];

  afterEach(() => {
    for (const s of surfaces.splice(0).reverse()) {
      popBackSurface(s as unknown as BackSurface);
    }
  });

  it('an open on an unmarked entry pushes a marker; a room over a room pushes ANOTHER', () => {
    const lower = { close: vi.fn() };
    const top = { close: vi.fn() };
    surfaces.push(lower, top);
    pushBackSurface(lower as unknown as BackSurface);
    const len = history.length;
    expect(marked()).toBe(true);
    // A room over a room gets its OWN entry — Back unwinds them one at
    // a time (the top room's Back must not consume the lower's).
    pushBackSurface(top as unknown as BackSurface);
    expect(marked()).toBe(true);
    expect(history.length).toBe(len + 1);
  });

  it('a genuine popstate closes the top surface, and only the top', () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    // A passthrough spy (no mockImplementation): it observes without
    // breaking the state transitions the later tests read.
    const replace = vi.spyOn(history, 'replaceState');
    const lower = { close: vi.fn() };
    const top = { close: vi.fn() };
    surfaces.push(lower, top);
    pushBackSurface(lower as unknown as BackSurface);
    pushBackSurface(top as unknown as BackSurface);
    // The pushes may churn history (that is their job); what must NOT
    // churn is the popstate handling itself.
    back.mockClear();
    replace.mockClear();

    firePopstate();

    expect(top.close).toHaveBeenCalledTimes(1);
    expect(lower.close).not.toHaveBeenCalled();
    // The browser already moved — no history churn of our own.
    expect(back).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('a close emptying the stack kills the marker into a dead tag — never back()', () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    const surface = { close: vi.fn() };
    surfaces.push(surface);
    pushBackSurface(surface as unknown as BackSurface);
    expect(marked()).toBe(true);

    popBackSurface(surface as unknown as BackSurface);
    expect(back).not.toHaveBeenCalled();
    expect(marked()).toBe(false);
    expect((history.state as { padifyClosed?: boolean } | null)?.padifyClosed).toBe(true);
  });

  it('a close leaving rooms standing keeps the marker alive', () => {
    const lower = { close: vi.fn() };
    const top = { close: vi.fn() };
    surfaces.push(lower, top);
    pushBackSurface(lower as unknown as BackSurface);
    pushBackSurface(top as unknown as BackSurface);

    popBackSurface(top as unknown as BackSurface);
    expect(marked()).toBe(true);
  });

  it('an open on a dead tag reuses it — the list stays bounded across sessions', () => {
    const first = { close: vi.fn() };
    surfaces.push(first);
    pushBackSurface(first as unknown as BackSurface);
    popBackSurface(first as unknown as BackSurface); // kills the marker into a dead tag
    const len = history.length;
    expect((history.state as { padifyClosed?: boolean } | null)?.padifyClosed).toBe(true);

    // The dead tag is inert: a popstate landing on it closes nothing.
    firePopstate();
    expect(first.close).not.toHaveBeenCalled();

    const second = { close: vi.fn() };
    surfaces.push(second);
    pushBackSurface(second as unknown as BackSurface);
    expect(marked()).toBe(true);
    expect(history.length).toBe(len); // reused, not grown
  });

  it('popping an unknown surface is a no-op', () => {
    const back = vi.spyOn(history, 'back').mockImplementation(() => {});
    const stranger = { close: vi.fn() };
    popBackSurface(stranger as unknown as BackSurface);
    expect(back).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
