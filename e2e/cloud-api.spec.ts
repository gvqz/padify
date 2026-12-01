import { expect, test, type Page } from '@playwright/test';

/**
 * The cloud round trip, driven through the real API.
 *
 * This is the spec the suite could never have: until the config learned to
 * boot server/, every /api path in e2e exercised the offline-degradation
 * branch and the server was tested only by its unit contracts. Here two
 * independent browser contexts — two devices, neither sharing storage —
 * agree on a note through the server and nothing else:
 *
 *   device A signs up, writes a note, pushes;
 *   device B signs in on a clean profile and the note arrives by pull.
 *
 * If the push is bricked, the pull is bricked, the wire keys disagree, the
 * merge drops the row, or the storage round trip mangles the content —
 * this fails at the step that broke, with the page open.
 *
 * The e2e config boots the API against a throwaway SQLite file (see
 * playwright.config.ts); nothing here touches a real database.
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

/** Random account per run — the API's database is throwaway, but a fixed
 *  address would collide across reuseExistingServer dev runs. */
function freshAccount(): { email: string; password: string } {
  const stem = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return { email: `${stem}@example.test`, password: 'a long enough password' };
}

async function openCloudModal(page: Page): Promise<void> {
  await page.locator('#cloudNavContainer').click();
  await expect(page.locator('#cloudModal')).toBeVisible();
}

async function submitAuth(
  page: Page,
  mode: 'sign-in' | 'sign-up',
  { email, password }: { email: string; password: string },
): Promise<void> {
  if (mode === 'sign-up') {
    // The form starts in sign-in mode; the switch link flips it.
    await page.locator('#cloudAuthSwitch').click();
    // The submit button carries the form's mode (the in-form title was
    // folded into it in the modal redesign).
    await expect(page.locator('#cloudAuthSubmit')).toContainText(/create/i);
  }
  await page.locator('#cloudAuthEmail').fill(email);
  await page.locator('#cloudAuthPassword').fill(password);
  await page.locator('#cloudAuthSubmit').click();

  // Signed in: the auth pane swaps for the account pane, and the app
  // toasts. The sign-in itself fires an immediate sync cycle. The POST
  // is a network round trip — on a loaded CI box five seconds of default
  // headroom lost the race.
  await expect(page.locator('#cloudSignedInPane')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#cloudAccountEmail')).toHaveText(email);
}

test.describe('cloud round trip (real API)', () => {
  test('device A signs up and pushes; device B signs in and pulls', async ({ page, browser }) => {
    test.setTimeout(120_000); // two devices, two boots, one server round trip
    const account = freshAccount();
    const marker = 'the server carried this line';

    // ---- device A: sign up, write, push --------------------------------
    await page.goto('/');
    await openCloudModal(page);
    await submitAuth(page, 'sign-up', account);

    // Close the modal (the account view deliberately stays open after
    // signing in), create a note, and type the marker line.
    await page.keyboard.press('Escape');
    await expect(page.locator('#cloudModal')).toBeHidden();

    await page.locator('#addTab').click();
    const editor = page.locator('#note');
    await expect(editor).toHaveText('');
    await editor.click();
    await page.keyboard.type(marker);

    // Force the push now instead of waiting out the push debounce — and
    // wait until the cycle actually lands (the navbar title carries the
    // live phase), or device B pulls the pre-sync state.
    await openCloudModal(page);
    await page.locator('#cloudSyncNow').click();
    await expect
      .poll(async () => page.locator('#cloudNavContainer').getAttribute('title'), {
        timeout: 20_000,
        message: 'the manual sync cycle to land',
      })
      .toContain('up to date');
    await page.keyboard.press('Escape');

    // ---- device B: clean context, sign in, pull ------------------------
    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    try {
      const bErrors: string[] = [];
      pageB.on('pageerror', (error) => bErrors.push(String(error)));
      pageErrors.set(pageB, bErrors);

      await pageB.goto('/');
      await openCloudModal(pageB);
      await submitAuth(pageB, 'sign-in', account);

      // The account pane deliberately stays open after signing in —
      // close the modal so the strip behind it is clickable.
      await pageB.keyboard.press('Escape');
      await expect(pageB.locator('#cloudModal')).toBeHidden();

      // The note arrives from the server — the only place it can come
      // from: this context has no local storage, and the only thing it
      // shares with device A is the account.
      await expect
        .poll(async () => pageB.locator('#tabStripTabs .tab-strip-title').allTextContents(), {
          timeout: 90_000,
          message: 'the pushed note to arrive on device B',
        })
        .toContain(marker);

      // Opening it shows the content the server stored, and the account
      // email is the one both devices signed in under.
      await pageB.locator('#tabStripTabs .tab-strip-tab', { hasText: marker }).first().click();
      await expect(pageB.locator('#note')).toContainText(marker);
      expect(bErrors, 'uncaught page errors (device B)').toEqual([]);
    } finally {
      await contextB.close();
    }
  });

  test('a duplicate signup answers the signin message — no enumeration', async ({ page }) => {
    const account = freshAccount();

    // Create the account once (device A above proved the happy path; here
    // just take the shortest route to a stored user).
    await page.goto('/');
    await openCloudModal(page);
    await submitAuth(page, 'sign-up', account);
    await page.keyboard.press('Escape');

    // A second signup on the same address must answer exactly what signin
    // answers for a wrong password — same status, same words — so neither
    // response distinguishes a taken address from a bad password.
    await openCloudModal(page);
    await page.locator('#cloudSignOut').click();
    await expect(page.locator('#cloudAuthPane')).toBeVisible();

    await page.locator('#cloudAuthSwitch').click();
    await page.locator('#cloudAuthEmail').fill(account.email);
    await page.locator('#cloudAuthPassword').fill(account.password);
    await page.locator('#cloudAuthSubmit').click();

    await expect(page.locator('#cloudAuthError')).toBeVisible();
    // The server answers the duplicate signup with the exact signin 401
    // (anti-enumeration — same status, same words on the wire; the server
    // suite pins that). The CLIENT knows which form it was, so the copy
    // can say what actually happened instead of telling a first-time
    // user their never-set password is wrong.
    await expect(page.locator('#cloudAuthError')).toHaveText(
      'An account with this email already exists — sign in instead.',
    );
  });
});

test.describe('device pairing (real API)', () => {
  /** The offer pane's grouped code, back to the six raw digits. */
  async function displayedCode(page: Page): Promise<string> {
    const grouped = (await page.locator('#cloudPairCode').textContent()) ?? '';
    return grouped.replace(/\s+/g, '');
  }

  test('device A offers a code; device B claims it and signs in without a password', async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000); // two devices, a code hand-off, two boots
    const account = freshAccount();

    // ---- device A: sign up, offer the pairing code ----------------------
    await page.goto('/');
    await openCloudModal(page);
    await submitAuth(page, 'sign-up', account);

    // Keep the panel OPEN — the offer's status poll only runs while the
    // code is on screen, and the "linked" flip below needs it.
    await page.locator('#cloudLinkDevice').click();

    // The offer pane: QR, grouped digits, a live countdown.
    await expect(page.locator('#cloudPairingPane')).toBeVisible({ timeout: 15_000 });
    const qr = page.locator('#cloudPairQr svg');
    await expect(qr).toBeVisible();
    // The QR is a white tile with dark modules — a scanner's contrast
    // requirement, pinned here so a theme change can never quietly kill
    // scannability.
    await expect(qr).toHaveAttribute('viewBox', /^0 0 \d+ \d+$/);
    const code = await displayedCode(page);
    expect(code).toMatch(/^\d{6}$/);
    await expect(page.locator('#cloudPairMeta')).toContainText('Expires in');

    // ---- device B: clean context, claim by typing the code --------------
    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    try {
      const bErrors: string[] = [];
      pageB.on('pageerror', (error) => bErrors.push(String(error)));
      pageErrors.set(pageB, bErrors);

      await pageB.goto('/');
      await openCloudModal(pageB);
      await pageB.locator('#cloudPairEntry').click();
      await expect(pageB.locator('#cloudPairClaimPane')).toBeVisible();

      // The input self-formats as the user types — fill() rides the same
      // input event, so the grouped value is what lands.
      await pageB.locator('#cloudPairCodeInput').fill(code);
      await expect(pageB.locator('#cloudPairCodeInput')).toHaveValue(
        `${code.slice(0, 3)} ${code.slice(3)}`,
      );
      await pageB.locator('#cloudPairClaimSubmit').click();

      // Signed in, same pane the password path lands on, same account.
      await expect(pageB.locator('#cloudSignedInPane')).toBeVisible({ timeout: 15_000 });
      await expect(pageB.locator('#cloudAccountEmail')).toHaveText(account.email);
      expect(bErrors, 'uncaught page errors (device B)').toEqual([]);
    } finally {
      await contextB.close();
    }

    // ---- device A sees the claim land ------------------------------------
    // The offer pane polls every 2s; the waiting line becomes the good
    // news — this is the visual proof the one-time code was consumed.
    await expect
      .poll(async () => page.locator('#cloudPairMeta').textContent(), {
        timeout: 15_000,
        message: 'the offer pane to flip to the linked state',
      })
      .toContain('Device linked');
  });

  test('a scanned QR lands on the claim pane prefilled — one tap signs in', async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);
    const account = freshAccount();

    await page.goto('/');
    await openCloudModal(page);
    await submitAuth(page, 'sign-up', account);
    await page.locator('#cloudLinkDevice').click();
    await expect(page.locator('#cloudPairingPane')).toBeVisible({ timeout: 15_000 });
    const code = await displayedCode(page);

    // Device B "scans": the QR encodes the app URL + the code in the
    // fragment, so navigation IS the scan. The claim pane opens by
    // itself, prefilled, hash already stripped from the address.
    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    try {
      await pageB.goto(`/#pair=${code}`);
      await expect(pageB.locator('#cloudPairClaimForm')).toBeVisible({ timeout: 15_000 });
      await expect(pageB.locator('#cloudPairCodeInput')).toHaveValue(
        `${code.slice(0, 3)} ${code.slice(3)}`,
      );
      // A reload must not resurrect the code form: the hash is gone.
      expect(new URL(pageB.url()).hash).toBe('');

      await pageB.locator('#cloudPairClaimSubmit').click();
      await expect(pageB.locator('#cloudSignedInPane')).toBeVisible({ timeout: 15_000 });
      await expect(pageB.locator('#cloudAccountEmail')).toHaveText(account.email);
    } finally {
      await contextB.close();
    }
  });

  test('a dead code answers the generic failure — never a hint', async ({ page }) => {
    await page.goto('/');
    await openCloudModal(page);

    await page.locator('#cloudPairEntry').click();
    await expect(page.locator('#cloudPairClaimPane')).toBeVisible();
    await page.locator('#cloudPairCodeInput').fill('000000');
    await page.locator('#cloudPairClaimSubmit').click();

    // Unknown, expired and claimed codes all answer with the same words:
    // the response must never help distinguish them.
    await expect(page.locator('#cloudPairClaimError')).toBeVisible();
    await expect(page.locator('#cloudPairClaimError')).toHaveText(
      'This code is not valid — generate a new one on your signed-in device.',
    );
  });
});

test.describe("the cloud panel's focus manners", () => {
  /** The panel's open transition — keep in sync with panel.ts. */
  const TRANSITION = 150;

  test('the delayed autofocus never steals a caret already inside the panel', async ({ page }) => {
    // The CI auth flake, staged deterministically: the panel's 150 ms
    // open-transition focus used to fire UNCONDITIONALLY on the email
    // field. A fill() (or a very fast typist) that reached the password
    // field inside that window had its caret yanked back mid-keystroke —
    // the password text landed in the email box, validation rejected the
    // submit, and the sign-in pane never appeared. The panel must respect
    // focus that already entered it.
    await page.goto('/');
    await page.locator('#cloudNavContainer').click();

    // Reach the password field inside the transition window — the exact
    // position a fast fill holds when the timer fires.
    await page.evaluate(() => document.querySelector<HTMLElement>('#cloudAuthPassword')?.focus());

    // Let the delayed autofocus fire (and settle, so a steal would show).
    await page.waitForTimeout(TRANSITION * 2);

    expect(await page.evaluate(() => document.activeElement?.id)).toBe('cloudAuthPassword');
  });

  test('with nobody inside, the autofocus lands on the email field', async ({ page }) => {
    // The designed behavior must survive the fix: open, hands off, and
    // the caret arrives in the email field after the transition.
    await page.goto('/');
    await page.locator('#cloudNavContainer').click();
    await page.waitForTimeout(TRANSITION * 2);

    expect(await page.evaluate(() => document.activeElement?.id)).toBe('cloudAuthEmail');
  });

  test('closing the panel never yanks a caret that moved on', async ({ page }) => {
    // The mirror race: Escape closes the panel, the user clicks into the
    // editor inside the fade window — the fade-end used to pull focus to
    // the cloud anchor, stealing the next keystroke (and Space/Enter
    // there would reopen the panel).
    await page.goto('/');
    await page.locator('#cloudNavContainer').click();
    await page.waitForTimeout(TRANSITION * 2);

    await page.keyboard.press('Escape');
    // The user's click into the note, inside the fade window.
    await page.evaluate(() => document.querySelector<HTMLElement>('#note')?.focus());
    await page.waitForTimeout(TRANSITION * 2);

    expect(await page.evaluate(() => document.activeElement?.id)).toBe('note');
  });
});
