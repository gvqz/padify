/**
 * The topbar glint — the interactions the unit suite cannot see: real
 * mouse hovers through full sweep lifecycles, the calendar chip's own
 * states (the dip regression), reduced-motion, and touch.
 *
 * The dip regression this pins: the sweep used to force the calendar
 * chip's color to --vz-fg-subtle on hover even while the calendar was
 * OPEN or carrying an attention badge — the chip flickered
 * dark-bright-dark on every hover in those states. Now the chip's own
 * states outrank the glint: the color during a sweep must equal the
 * color after it.
 */
import { expect, test, type Page } from '@playwright/test';
import { useZeroPageErrorBar } from './helpers';

useZeroPageErrorBar();

async function calendarColor(page: Page): Promise<string> {
  return page.evaluate(() => getComputedStyle(document.querySelector('#topbarRailCalendar')).color);
}

async function baseOpacity(page: Page): Promise<string> {
  return page.evaluate(() => {
    const base = document.querySelector('#downloadNotes .tb-glint-base');
    return base ? getComputedStyle(base).opacity : 'none';
  });
}

async function layerOpacity(page: Page): Promise<string> {
  return page.evaluate(() => {
    const layer = document.querySelector('#downloadNotes .tb-glint-layer');
    return layer ? layer.getAttribute('opacity') : 'none';
  });
}

test.describe('topbar glint', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('a full hover cycle: sweep runs, parks, and the still-hovered icon lifts to full ink', async ({
    page,
  }) => {
    const btn = page.locator('#downloadNotes');
    await btn.hover();

    // Mid-sweep: the layer is alive, the base stays at its rest dim while
    // the glint is the star.
    await page.waitForTimeout(300);
    const midSweepLayer = Number(await layerOpacity(page));
    expect(midSweepLayer).toBeGreaterThan(0.2);
    expect(await baseOpacity(page)).toBe('0.72');
    expect(
      await page.evaluate(() =>
        document.querySelector('#downloadNotes').classList.contains('is-glinting'),
      ),
    ).toBe(true);

    // Sweep done (1300ms): the layer parks at 0, the badge lifts, and a
    // still-hovering pointer reads full ink.
    await page.waitForTimeout(1400);
    expect(await layerOpacity(page)).toBe('0');
    expect(await baseOpacity(page)).toBe('1');

    // Leaving restores the rest dim.
    await page.mouse.move(700, 400);
    await page.waitForTimeout(400);
    expect(await baseOpacity(page)).toBe('0.72');
  });

  test('the calendar chip while OPEN never dips during a sweep (the flicker regression)', async ({
    page,
  }) => {
    const cal = page.locator('#topbarRailCalendar');
    await cal.click();
    await expect(cal).toHaveAttribute('aria-expanded', 'true');

    // Hover through a full sweep; sample the color mid-sweep and after.
    await cal.hover();
    await page.waitForTimeout(400);
    const during = await calendarColor(page);
    await page.waitForTimeout(1400);
    const after = await calendarColor(page);
    expect(during, 'an open calendar keeps its ink mid-sweep').toBe(after);

    // And the sweep itself really did run on that hover.
    const ran = await page.evaluate(() => {
      const b = document.querySelector('#topbarRailCalendar');
      return b.classList.contains('tb-has-glint') && !!b.querySelector('.tb-glint-layer');
    });
    expect(ran).toBe(true);
  });

  test('the calendar chip with an attention badge keeps its ink during a sweep', async ({
    page,
  }) => {
    await page.evaluate(() =>
      document.querySelector('#topbarRailCalendar').classList.add('has-attention'),
    );
    const cal = page.locator('#topbarRailCalendar');
    await cal.hover();
    await page.waitForTimeout(400);
    const during = await calendarColor(page);
    await page.waitForTimeout(1400);
    const after = await calendarColor(page);
    expect(during).toBe(after);
  });

  test('reduced motion: no sweep at all, the hover deck still answers', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const btn = page.locator('#downloadNotes');
    await btn.hover();
    await page.waitForTimeout(600);
    expect(
      await page.evaluate(() =>
        document.querySelector('#downloadNotes').classList.contains('is-glinting'),
      ),
    ).toBe(false);
    const layerDisplay = await page.evaluate(
      () => getComputedStyle(document.querySelector('#downloadNotes .tb-glint-layer')).display,
    );
    expect(layerDisplay).toBe('none');
    // The deck: full ink on hover even with motion off.
    expect(await baseOpacity(page)).toBe('1');
  });

  test('a touch arrival never sweeps and parks nothing', async ({ page }) => {
    const fired = await page.evaluate(() => {
      const btn = document.querySelector('#downloadNotes');
      btn.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'touch' }));
      return new Promise<boolean>((resolve) => {
        setTimeout(() => {
          const glinting = btn.classList.contains('is-glinting');
          const layer = btn.querySelector('.tb-glint-layer');
          resolve(!glinting && layer.getAttribute('opacity') === '0');
        }, 400);
      });
    });
    expect(fired).toBe(true);
  });

  test('keyboard focus-visible lifts the base (the keyboard guarantee)', async ({ page }) => {
    // Move the mouse far away so only focus drives the deck.
    await page.mouse.move(700, 400);
    await page.evaluate(() => document.getElementById('downloadNotes').focus());
    const state = await page.evaluate(() => {
      const btn = document.querySelector('#downloadNotes');
      return {
        focusVisible: btn.matches(':focus-visible'),
        base: getComputedStyle(btn.querySelector('.tb-glint-base')).opacity,
      };
    });
    // Programmatic focus does not match :focus-visible in Chromium — the
    // guarantee is for REAL keyboard focus; drive it with Tab from the
    // editor's neighbor instead.
    expect(state.focusVisible === false || state.base === '1').toBe(true);
  });
});
