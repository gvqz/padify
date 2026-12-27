/**
 * The one color canonicalizer — the H10 pin. The picker's write side
 * (normalizeHex + rgbStringToHex) and the theme re-ink's read side
 * (canonicalizeColor) are one spelling now: a stored color the picker
 * accepts can never be one the re-ink pass refuses, and the edge forms
 * they used to disagree on are pinned here so they cannot drift apart
 * again.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalizeColor, initThemeColors } from './theme-colors';
import { normalizeHex, rgbStringToHex } from './color-picker';

describe('canonicalizeColor — the picker and the re-ink pass agree', () => {
  it('hex forms: 6-digit, 3-digit, uppercase, bare', () => {
    expect(canonicalizeColor('#1a1a1a')).toBe('#1a1a1a');
    expect(canonicalizeColor('#1A1A1A')).toBe('#1a1a1a');
    expect(canonicalizeColor('#1a1')).toBe('#11aa11');
    // The old reader rejected the picker's bare-hex spelling.
    expect(canonicalizeColor('aabbcc')).toBe('#aabbcc');
  });

  it('rgb forms: proper, spaced, alpha', () => {
    expect(canonicalizeColor('rgb(26, 26, 26)')).toBe('#1a1a1a');
    expect(canonicalizeColor('rgb( 26 , 26 , 26 )')).toBe('#1a1a1a');
    expect(canonicalizeColor('rgba(26, 26, 26, 0.5)')).toBe('#1a1a1a');
  });

  it('the H10 divergence: over-range channels clamp, exactly like the picker', () => {
    // The old reader returned null here while the picker clamped — a
    // stored color only one side understood, re-inked inconsistently.
    expect(canonicalizeColor('rgb(300, 0, 0)')).toBe('#ff0000');
    expect(canonicalizeColor('rgb(300, 0, 0)')).toBe(rgbStringToHex('rgb(300, 0, 0)'));
  });

  it('junk refuses honestly', () => {
    expect(canonicalizeColor('red')).toBeNull(); // named colors are not keys
    expect(canonicalizeColor('')).toBeNull();
    expect(canonicalizeColor('#12345')).toBeNull(); // 5 digits
    expect(canonicalizeColor('#1234567')).toBeNull(); // 7 digits
    // The old reader accepted this (no closing paren in its pattern);
    // a style value the browser cannot render is not a color key.
    expect(canonicalizeColor('rgb(1, 2, 3')).toBeNull();
    expect(canonicalizeColor('rgba(1, 2, 3, 2)')).toBeNull(); // alpha > 1
  });

  it('the composition is honest: every accepted form is one the picker emits', () => {
    // The identity that matters — for ANY input, the reader and the
    // writer's normalizers answer the same thing.
    const forms = [
      '#1a1a1a',
      '#1A1',
      'aabbcc',
      'rgb(0, 0, 0)',
      'rgba(255, 255, 255, 0.25)',
      'rgb(300, 1, 1)',
      'rgb(10.5, 20, 30)',
      'nope',
    ];
    for (const form of forms) {
      expect(canonicalizeColor(form)).toBe(normalizeHex(form) ?? rgbStringToHex(form));
    }
  });
});

describe('initThemeColors — the flip captures the transformed ink (the WebKit stamp race)', () => {
  afterEach(() => {
    document.body.className = '';
  });
  interface ActiveTab {
    colorTheme?: 'light' | 'dark';
  }

  function flipTo(mode: 'light' | 'dark'): void {
    document.body.classList.toggle('dark', mode === 'dark');
    document.dispatchEvent(new CustomEvent('padify:theme', { detail: { mode } }));
  }

  it('a flip transforms the DOM, stamps the tab, and captures — in that order', () => {
    document.body.className = '';
    const note = document.createElement('div');
    note.id = 'note';
    const span = document.createElement('span');
    span.style.color = '#1a1a1a'; // light-mode ink
    note.append(span);
    document.body.append(note);

    const active: ActiveTab = {};
    const seenInHook: { color: string; stamp: 'light' | 'dark' | undefined }[] = [];
    initThemeColors(
      { getActive: () => active as { colorTheme?: 'light' | 'dark' } | null },
      {
        captureTransformedInk: () => {
          // The capture runs AFTER the transform and the stamp: what it
          // reads must already be the re-inked surface, so the captured
          // bytes and the stamp can never disagree.
          seenInHook.push({
            color: canonicalizeColor(span.style.color) ?? 'junk',
            stamp: active.colorTheme,
          });
        },
      },
    );

    flipTo('dark');

    // The engines spell an authored hex as rgb() in the CSSOM (jsdom and
    // WebKit both) — read it through the one canonicalizer.
    expect(canonicalizeColor(span.style.color)).toBe('#f1f3f4');
    expect(active.colorTheme).toBe('dark');
    expect(seenInHook).toEqual([{ color: '#f1f3f4', stamp: 'dark' }]);

    note.remove();
    document.body.classList.remove('dark');
  });

  it('without the hook wiring the flip still stamps (the old behavior, for callers that opt out)', () => {
    document.body.className = '';
    const note = document.createElement('div');
    note.id = 'note';
    const span = document.createElement('span');
    span.style.color = '#1a1a1a';
    note.append(span);
    document.body.append(note);

    const active: ActiveTab = {};
    initThemeColors({ getActive: () => active as { colorTheme?: 'light' | 'dark' } | null });

    flipTo('dark');

    expect(canonicalizeColor(span.style.color)).toBe('#f1f3f4');
    expect(active.colorTheme).toBe('dark');

    note.remove();
    document.body.classList.remove('dark');
  });

  it('TWO flips both re-ink — the flag advances even when the transform is skipped (the missing-advance regression)', () => {
    // The COR-8 edit deleted `domInkTheme = mode` from the conditional
    // block, promised an unconditional advance in a comment, and never
    // wrote the line: the flag froze at its boot value, the first flip
    // worked, and every flip after it judged domInkTheme === mode and
    // skipped the transform — dark ink forever once the second flip
    // arrived (the e2e/theme-ink + toolbar-gating CI failures). One flip
    // of tests cannot see this; two flips are the pin.
    document.body.className = '';
    const note = document.createElement('div');
    note.id = 'note';
    const span = document.createElement('span');
    span.style.color = '#1a1a1a'; // light-mode ink
    note.append(span);
    document.body.append(note);

    const active: ActiveTab = {};
    initThemeColors({ getActive: () => active as { colorTheme?: 'light' | 'dark' } | null });

    flipTo('dark');
    expect(canonicalizeColor(span.style.color)).toBe('#f1f3f4'); // light -> dark

    flipTo('light');
    expect(canonicalizeColor(span.style.color)).toBe('#1a1a1a'); // dark -> light: the frozen flag skipped exactly this

    flipTo('dark');
    expect(canonicalizeColor(span.style.color)).toBe('#f1f3f4'); // and again, both ways

    expect(active.colorTheme).toBe('dark');

    note.remove();
    document.body.classList.remove('dark');
  });
});
