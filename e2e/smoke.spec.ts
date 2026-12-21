import { expect, test, type Page } from '@playwright/test';

/**
 * Padify smoke suite — the flows a human checks by hand after touching
 * anything. Runs against the Vite dev server (see playwright.config.ts).
 *
 * The app has had a zero-console-error bar all along; every test below
 * collects uncaught page errors and fails if any were thrown, so refactors
 * (editor revamp included) can't silently regress that.
 */

const pageErrors = new WeakMap<Page, string[]>();

test.beforeEach(({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on('pageerror', (error) => errors.push(String(error)));
});

test.afterEach(async ({ page }) => {
  expect(pageErrors.get(page) ?? [], 'uncaught page errors').toEqual([]);
});

test.describe('editor core', () => {
  test('boots into a blank note and a live word pill', async ({ page }) => {
    await page.goto('/');

    // The welcome prose left: a fresh install starts on an empty note.
    const editor = page.locator('#note');
    await expect(editor).toBeVisible();
    await expect(editor).toHaveText('');

    // The pill reads the blank page as zero and the button describes it
    // (words lead, characters follow).
    const pill = page.locator('#wordCount');
    await expect(pill.locator('[data-wc="words"]')).toHaveText('0');
    await expect(pill.locator('[data-wc="chars"]')).toHaveText('0');
    // The empty note reads as words only — the characters segment stands
    // down with it, and the aria keeps the statistics pointer.
    await expect(pill).toHaveAttribute('aria-label', /^0 words\. View note statistics$/);

    // And the pill is live: typing makes the counts follow the words.
    await editor.click();
    await page.keyboard.type('hello world');
    await expect(pill.locator('[data-wc="words"]')).toHaveText('2');
    await expect(pill).toHaveAttribute('aria-label', /2 words, 11 characters/);
  });

  test('typing updates the pill and survives a reload (IndexedDB autosave)', async ({ page }) => {
    await page.goto('/');
    const editor = page.locator('#note');
    await expect(editor).toBeVisible();

    await editor.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' persistence probe');

    // Debounced autosave is 400ms — give it room, then reload.
    await page.waitForTimeout(900);
    await page.reload();
    await expect(page.locator('#note')).toContainText('persistence probe');
  });

  test('add tab empties the editor; switching back restores the first note', async ({ page }) => {
    await page.goto('/');
    const editor = page.locator('#note');
    await expect(editor).toHaveText('');

    // The first note earns its words before the second one blanks the
    // stage.
    await editor.click();
    await page.keyboard.type('First note words');

    await page.locator('#addTab').click();
    await expect(editor).toHaveText('');

    // Back to the first tab through the strip.
    await page.locator('#tabStripTabs .tab-strip-tab').first().click();
    await expect(editor).toContainText('First note words');
  });
});

test.describe('navbar & chrome', () => {
  test('the fixed navbar stays a single row on desktop', async ({ page }) => {
    await page.goto('/');
    const box = await page.locator('nav.navbar').boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height, 'navbar height at 1280px').toBeLessThanOrEqual(60);
  });

  test('the fixed navbar stays a single row on mobile', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    const box = await page.locator('nav.navbar').boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height, 'navbar height at 390px').toBeLessThanOrEqual(60);
  });

  test('the notes-corner tools share one center with the desktop icon row', async ({ page }) => {
    await page.goto('/');
    const hasPip = await page.evaluate(() => 'documentPictureInPicture' in window);
    test.skip(!hasPip, 'Document Picture-in-Picture is not exposed in this browser');

    // The PiP chip is shown by pip-window.ts only once the module boots.
    await expect(page.locator('#pip')).toBeVisible();

    // Regression: jQuery .show() painted the wrapper as a block, so the
    // inline-flex anchor baseline-aligned at the top of the 50px stage and
    // the PiP glyph rode 9px above History, Unicode and Full screen.
    const row = await page.evaluate(() => {
      const centerY = (selector: string): number => {
        const svg = document.querySelector(selector)!.getBoundingClientRect();
        return svg.top + svg.height / 2;
      };
      const pipContainer = document.getElementById('pipContainer')!;
      return {
        containerDisplay: getComputedStyle(pipContainer).display,
        pip: centerY('#pip svg'),
        history: centerY('#snapshotsButton .snapshots-icon-clock'),
        unicode: centerY('#unicodePickerTrigger svg'),
        fullscreen: centerY('#fullScreenButton svg'),
      };
    });
    expect(row.containerDisplay).toBe('flex');
    expect(Math.abs(row.pip - row.history), 'PiP vs History center').toBeLessThan(0.6);
    expect(Math.abs(row.pip - row.unicode), 'PiP vs Unicode center').toBeLessThan(0.6);
    expect(Math.abs(row.pip - row.fullscreen), 'PiP vs Full screen center').toBeLessThan(0.6);
  });

  test('desktop rail search keeps its breathing room and right edge under the notes corner', async ({
    page,
  }) => {
    await page.goto('/');
    // Regression: a margin-top in the notes-corner media block sat before
    // the base search rule's `margin` shorthand, so the shorthand reset it
    // to 0 and the field hugged the topbar hairline.
    const geometry = await page.evaluate(() => {
      const box = (selector: string) => {
        const rect = document.querySelector(selector)!.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
      };
      return {
        topbar: box('.navbar.navbar-fixed-top'),
        brandZone: box('.brand-menu-wrap'),
        search: box('.tab-rail-search'),
        calendar: box('#topbarRailCalendar'),
        noteTools: box('.topbar-note-tools'),
        searchMarginTop: getComputedStyle(document.querySelector('.tab-rail-search')!).marginTop,
      };
    });
    expect(geometry.searchMarginTop).toBe('12px');
    expect(geometry.search.top - geometry.topbar.bottom).toBeGreaterThanOrEqual(10);
    expect(geometry.search.top - geometry.topbar.bottom).toBeLessThanOrEqual(13);
    // Right-aligned inside the brand cell, flush with the search's edge.
    expect(Math.abs(geometry.noteTools.right - geometry.search.right)).toBeLessThan(0.6);
    expect(Math.abs(geometry.calendar.right - geometry.search.right)).toBeLessThan(0.6);
    expect(geometry.search.right).toBeLessThanOrEqual(geometry.brandZone.right);
  });

  test('the editor surface is borderless even in dark mode with Easy Read off', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem('mode', 'dark');
      localStorage.setItem('userChosenOptimalLineLengthSelected', 'No');
    });
    await page.goto('/');
    await expect(page.locator('body')).toHaveClass(/dark/);
    await expect(page.locator('body')).not.toHaveClass(/easy-read/);
    // The style attribute is written by editor-preferences once boot settles.
    await expect(page.locator('#note')).toHaveAttribute('style', /font-size/);

    // Regression: the body.dark #note rule recoloured the old side
    // hairlines to --vz-border, so turning the theme dark or disabling
    // Easy Read brought the card frame back. The surface is borderless in
    // every theme and reading mode now.
    const border = await page.locator('#note').evaluate((el) => {
      const cs = getComputedStyle(el);
      return [cs.borderTopStyle, cs.borderRightStyle, cs.borderBottomStyle, cs.borderLeftStyle];
    });
    expect(border).toEqual(['none', 'none', 'none', 'none']);
    await expect(page.locator('#note')).toHaveCSS('border-top-width', '0px');
    await expect(page.locator('#note')).toHaveCSS('border-right-width', '0px');
    await expect(page.locator('#note')).toHaveCSS('border-bottom-width', '0px');
    await expect(page.locator('#note')).toHaveCSS('border-left-width', '0px');
  });

  test('brand menu opens and its items launch the shortcuts modal', async ({ page }) => {
    await page.goto('/');
    await page.locator('#brandMenuButton').click();
    await expect(page.locator('#brandMenu')).toHaveClass(/show/);

    await page.locator('#brandMenu .brand-menu-item', { hasText: 'Keyboard shortcuts' }).click();
    await expect(page.locator('#keyboardShortcutsModal')).toHaveClass(/in/);
  });
});

test.describe('modals', () => {
  test('statistics modal opens with real numbers', async ({ page }) => {
    await page.goto('/');
    // The whole pill is the statistics button now (the old layout buried
    // a 10px icon link at the end of the count sentence).
    await page.locator('#wordCount').click();
    const modal = page.locator('#statisticsModal');
    await expect(modal).toHaveClass(/in/);
    await expect(modal).toContainText(/word/i);
  });

  test('preferences dark toggle flips the theme and sticks across reload', async ({ page }) => {
    await page.goto('/');
    await page.keyboard.press('Control+,');
    const modal = page.locator('#preferencesModal');
    await expect(modal).toHaveClass(/in/);

    await modal.locator('label', { hasText: 'Dark' }).first().click();
    await expect(page.locator('body')).toHaveClass(/dark/);

    // The kv layer mirrors to localStorage synchronously but coalesces the
    // IndexedDB write on a 150ms timer; give it room so the reload can't
    // abort the flush mid-transaction.
    await page.waitForTimeout(400);
    await page.keyboard.press('Escape');
    await page.reload();
    await expect(page.locator('body')).toHaveClass(/dark/);
  });
});
