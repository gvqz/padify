/**
 * Back closes the top surface, then the app exits — the PWA navigation
 * contract (docs/APP-SHELL.md §5.2). Before behavior/back-navigation.ts,
 * browser Back replaced the app with about:blank while a modal stood
 * open: the overlay was the primary navigation, and Back was a one-way
 * exit. These tests pin the contract in a real browser, where history
 * traversal actually fires popstate.
 */
import { expect, test } from '@playwright/test';

import { useZeroPageErrorBar, waitForAppReady } from './helpers';
useZeroPageErrorBar();

test.describe('Back closes the top surface', () => {
  test('a bootstrap modal closes on Back and the app stays', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await page.keyboard.press('Control+,');
    const modal = page.locator('#preferencesModal');
    await expect(modal).toHaveClass(/in/);

    await page.goBack();

    await expect(modal).not.toHaveClass(/in/);
    // The app itself survived the Back: the editor is still on stage.
    await expect(page.locator('#note')).toBeVisible();
  });

  test('the Tasks hub closes on Back and the note underneath returns', async ({ page }) => {
    await page.goto('/');
    const door = page.locator('[data-rail-calendar]:visible').first();
    await door.click();
    const hub = page.locator('#tasksHub');
    await expect(hub).toBeVisible();

    await page.goBack();

    await expect(hub).toBeHidden();
    await expect(page.locator('#note')).toBeVisible();
  });

  test('a UI close kills the marker — Back after closing costs one dead press, not an exit', async ({
    page,
  }) => {
    await page.goto('/');
    await waitForAppReady(page);
    // Open and close via the UI path (the modal's ×).
    await page.keyboard.press('Control+,');
    const modal = page.locator('#preferencesModal');
    await expect(modal).toHaveClass(/in/);
    await modal.locator('[data-dismiss="modal"]').first().click();
    await expect(modal).not.toHaveClass(/in/);

    // The marker was killed into a dead tag; the next Back is a no-op
    // that stays in the app (we cannot press the real Back to
    // about:blank here — the browser would leave the page — so the
    // history bookkeeping is pinned instead).
    const state = await page.evaluate(() => history.state);
    expect((state as { padifySurface?: boolean } | null)?.padifySurface).toBeFalsy();
    expect((state as { padifyClosed?: boolean } | null)?.padifyClosed).toBe(true);
  });

  test('stacked rooms: Back closes the top one, Back again closes the lower one', async ({
    page,
  }) => {
    await page.goto('/');
    // A room over a room through the KEYBOARD: the hub first, then a
    // modal chord — no pointer, so no layers sweep closes the hub.
    const door = page.locator('[data-rail-calendar]:visible').first();
    await door.click();
    await expect(page.locator('#tasksHub')).toBeVisible();
    await page.keyboard.press('Control+,');
    const modal = page.locator('#preferencesModal');
    await expect(modal).toHaveClass(/in/);

    // Each room pushed its own marker — Back unwinds them one at a time.
    await page.goBack(); // closes the Preferences modal
    await expect(modal).not.toHaveClass(/in/);
    await expect(page.locator('#tasksHub')).toBeVisible();

    await page.goBack(); // closes the hub
    await expect(page.locator('#tasksHub')).toBeHidden();
    await expect(page.locator('#note')).toBeVisible();
  });
});
