import { expect, test, type Page } from '@playwright/test';

import { grantClipboard } from './helpers';

/**
 * The share flow, end to end against the real API.
 *
 * The share panel's contracts live here:
 *
 *  1. The signed-out gate — sharing is a cloud-account feature; the
 *     gate points at the cloud panel.
 *
 *  2. The empty-note refusal — a blank note never becomes a link: the
 *     button goes dark and one quiet line says why.
 *
 *  3. The happy path — a note with words shares: the note's ONE link
 *     shows as a URL field (the link itself, selectable), the button
 *     turns into the expiration update, and no second link can ever
 *     be minted for the same note.
 *
 *  4. The dedupe — a note keeps ONE active link: updating refreshes
 *     the window it already has (same URL), it does not create a
 *     twin — and the server backstops it: a raw second POST for the
 *     same note returns the existing row instead of minting another.
 *
 *  5. The inventory — the links list lives in Settings → Account
 *     (there is no second popup anymore): every ACTIVE link across
 *     the account, newest first, each row naming its note. A
 *     cancelled link leaves the list instead of haunting it.
 *
 *  6. The two-step cancel — the confirm state IS the button: the
 *     first click arms it ("Really cancel?"), a click anywhere else
 *     disarms it, and the second click revokes the link. No second
 *     dialog ever stacks over a surface.
 *
 *  7. The remade anatomy — the note strip names the subject, the
 *     expiry hint names the DATE the pick produces, and the copy
 *     button flashes its green check when the copy lands.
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

function freshAccount(): { email: string; password: string } {
  const stem = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return { email: `${stem}@example.test`, password: 'a long enough password' };
}

async function signUp(page: Page, account: { email: string; password: string }): Promise<void> {
  await page.goto('/');
  await page.locator('#cloudNavContainer').click();
  await expect(page.locator('#cloudModal')).toBeVisible();
  await page.locator('#cloudAuthSwitch').click();
  await expect(page.locator('#cloudAuthSubmit')).toContainText(/create/i);
  await page.locator('#cloudAuthEmail').fill(account.email);
  await page.locator('#cloudAuthPassword').fill(account.password);
  await page.locator('#cloudAuthSubmit').click();
  await expect(page.locator('#cloudSignedInPane')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#cloudModal')).toBeHidden();
}

async function openSharePanel(page: Page): Promise<void> {
  await page.locator('#shareNotes').click();
  await expect(page.locator('#shareModal')).toBeVisible();
}

/**
 * Waits for the cloud to be idle — "up to date" — so no push or merge
 * is in flight. The empty-note refusal test used to sleep a fixed
 * 700ms and raced the background local-change cycle on slow machines:
 * a merge landing mid-assertion could repaint the unfocused editor from
 * a model that still held the typed words (the delete sat inside the
 * input debounce), and the refusal never appeared. The same settle the
 * sync specs' forceSync exists for — "a fixed sleep raced under CI
 * load" — inlined here because the share panel, not the cloud modal,
 * is this spec's surface.
 */
async function waitForSettledSync(page: Page): Promise<void> {
  await expect
    .poll(() => page.locator('#cloudNavContainer').getAttribute('title'), {
      timeout: 20_000,
      message: 'the typed words to finish uploading',
    })
    .toContain('up to date');
}

/**
 * The links inventory: Settings → Account → Shared links. The modal's
 * open fires the list's refresh — wait for that fetch to land so the
 * rows the test clicks are the settled ones, not a render about to be
 * replaced.
 */
async function openSharedLinks(page: Page): Promise<void> {
  const listFetched = page.waitForResponse(
    (response) => response.url().includes('/api/shares') && response.request().method() === 'GET',
  );
  await page.locator('[data-target="#preferencesModal"]').first().click();
  await expect(page.locator('#preferencesModal')).toBeVisible();
  await listFetched;
  await page.locator('#cloudSettingsNav').click();
  await expect(page.locator('#shareLinksCard')).toBeVisible();
  await expect(page.locator('#shareLinksList')).toBeVisible();
}

async function typeIntoFreshNote(page: Page, text: string): Promise<void> {
  await page.locator('#addTab').click();
  const editor = page.locator('#note');
  await expect(editor).toHaveText('');
  await editor.click();
  await page.keyboard.type(text);
}

// The markdown-note + paste helpers mirror note-images.spec.ts (the e2e
// specs are deliberately self-contained): a canvas-built PNG, grafted onto
// a synthetic paste event, into a markdown note's source textarea.
async function newMarkdownNote(page: Page): Promise<void> {
  await page.locator('#addTabTypeMenu').click();
  await page
    .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Markdown note' })
    .click();
  await expect(page.locator('#markdownToolbar')).toBeVisible();
}

async function realPngBase64(page: Page): Promise<string> {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 400;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no canvas');
    ctx.fillStyle = '#4f6df5';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png').split(',')[1] ?? '';
  });
}

async function pasteFile(page: Page, selector: string, base64: string): Promise<void> {
  await page.evaluate(
    ([target, bytes]) => {
      const element = document.querySelector(target) as HTMLTextAreaElement;
      const transfer = new DataTransfer();
      const raw = Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0));
      transfer.items.add(new File([raw], 'shot.png', { type: 'image/png' }));
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: transfer });
      element.dispatchEvent(event);
    },
    [selector, base64] as const,
  );
}

test.describe('share links (real API)', () => {
  test('the panel hangs from the share icon and the gate points at the cloud panel', async ({
    page,
  }) => {
    await page.goto('/');
    await openSharePanel(page);

    // The panel frame: anchored topbar panel, gate pane, the model line
    // in the head ("anyone with the link can view"), and NO note strip
    // in view — the strip belongs to the signed-in pane, which is hidden.
    await expect(page.locator('#shareModal.topbar-panel.share-panel')).toBeVisible();
    await expect(page.locator('#shareSignedOutPane')).toBeVisible();
    await expect(page.locator('.share-head-sub')).toContainText('Anyone with the link');
    await expect(page.locator('.share-note-strip')).toBeHidden();

    // Anchored, not a docked sheet: the panel hangs below the topbar's
    // share icon, inside the viewport, and the page keeps its width.
    const box = await page.locator('#shareModal').boundingBox();
    const viewport = page.viewportSize()!;
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThan(0);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
    expect(box!.width).toBeLessThan(viewport.width);

    // The gate hands off to the cloud panel — the sign-in surface.
    await page.locator('#shareSignInCta').click();
    await expect(page.locator('#cloudModal.topbar-panel.cloud-panel')).toBeVisible();
    await expect(page.locator('#shareModal')).toBeHidden();
  });

  test('an empty note cannot be shared — the line says why, the button stays dark', async ({
    page,
  }) => {
    await signUp(page, freshAccount());
    await typeIntoFreshNote(page, 'temporary words that will be deleted');
    // The words must be ON the server (and its echo settled) before the
    // note goes empty — otherwise a cycle landing after the delete can
    // merge the server's copy back over it.
    await waitForSettledSync(page);
    await openSharePanel(page);

    // A note with words: the create button is alive, no refusal shown.
    await expect(page.locator('#shareCreateBtn')).toBeEnabled();
    await expect(page.locator('#shareEmptyLine')).toBeHidden();
    await page.keyboard.press('Escape');

    // Delete the words — the note goes empty, and the refusal appears.
    await page.locator('#note').click();
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Backspace');
    await page.waitForTimeout(700); // let the capture land in the model
    // TEMP-DIAG: background sampler — what happens to the editor while
    // the assertion polls.
    const samples: string[] = [];
    void page
      .waitForFunction(
        () => {
          const note = document.getElementById('note');
          const line = document.getElementById('shareEmptyLine');
          return {
            e: (note?.textContent ?? '').slice(0, 20),
            h: line?.hasAttribute('hidden') ?? null,
          };
        },
        { timeout: 6000 },
      )
      .catch(() => null);
    const sampler = setInterval(() => {
      void page
        .evaluate(() => ({
          e: (document.getElementById('note')?.textContent ?? '').slice(0, 20),
          h: document.getElementById('shareEmptyLine')?.hasAttribute('hidden') ?? null,
        }))
        .then((s) => samples.push(`${Date.now() % 100000} ${JSON.stringify(s)}`))
        .catch(() => undefined);
    }, 120);
    await openSharePanel(page);

    try {
      await expect(page.locator('#shareEmptyLine')).toBeVisible();
      await expect(page.locator('#shareCreateBtn')).toBeDisabled();
    } finally {
      clearInterval(sampler);
      console.log('TEMP-DIAG samples:', JSON.stringify(samples, null, 0));
    }
  });

  test('a note with words shares: one Active card, and the button turns into the expiration', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await signUp(page, freshAccount());
    await typeIntoFreshNote(page, 'the shareable line');
    await openSharePanel(page);

    // The create fires; the note's ONE link lands as the URL field —
    // the list itself lives in Settings now, not in this panel.
    await page.locator('#shareCreateBtn').click();
    await expect(page.locator('#shareActiveCard')).toBeVisible();
    await expect(page.locator('#shareActiveUrl')).toContainText('/share/?t=');
    await expect(page.locator('#shareActiveCard .share-badge.active')).toBeVisible();

    // The dedupe is visible in the language: with a link out, the button
    // updates the EXPIRATION. It never offers a second link.
    await expect(page.locator('.share-create-label')).toHaveText('Update expiration');
  });

  test('the URL the user is SHOWN round-trips: its exact DOM text opens the shared note', async ({
    page,
    request,
  }) => {
    test.setTimeout(60_000);
    // The production fire this pins (QA report C1): the link displayed in
    // the dialog is the link a recipient receives, and nothing ever
    // verified the DISPLAYED value against the endpoint that must serve
    // it — a mangled or stale token rendered fine in every DOM-to-DOM
    // assertion and still 404ed for every human who clicked it. Here the
    // exact textContent of the URL field is walked through the public
    // API AND the public page.
    await signUp(page, freshAccount());
    await typeIntoFreshNote(page, 'the round trip line');
    await openSharePanel(page);

    await page.locator('#shareCreateBtn').click();
    await expect(page.locator('#shareActiveCard')).toBeVisible();

    const displayed = (await page.locator('#shareActiveUrl').textContent()) ?? '';
    expect(displayed).toContain('/share/?t=');
    const token = new URL(displayed).searchParams.get('t') ?? '';
    // The displayed token is confusable-free by construction (see
    // server/shares.ts) — pin it at the UI boundary too.
    expect(token).toMatch(/^[347ACDEFHJKMNPRTUVWXY]{24}$/);

    // The public API serves the note for the DISPLAYED token.
    const apiResponse = await request.get(`/api/share/${token}`);
    expect(apiResponse.status()).toBe(200);
    const body = (await apiResponse.json()) as { content?: string; row?: { content?: string } };
    expect(body.content ?? body.row?.content ?? '').toContain('the round trip line');

    // And the public page — the recipient's actual experience — renders
    // the note from the DISPLAYED URL, byte for byte.
    await page.goto(displayed);
    await expect(page.locator('body')).toContainText('the round trip line');
  });

  test('a shared drawing carries its snapshot: the viewer paints the PNG, not the scene JSON', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    await signUp(page, freshAccount());

    // A drawing with something in it (the emptiness gate must pass).
    await page.locator('#addTabTypeMenu').click();
    await page
      .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Drawing' })
      .click();
    await expect(page.locator('#note .excalidraw canvas.interactive')).toBeVisible({
      timeout: 20_000,
    });
    const box = await page.locator('#note .excalidraw canvas.interactive').boundingBox();
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.keyboard.press('r');
    await page.mouse.move(box!.x + box!.width * 0.3, box!.y + box!.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width * 0.7, box!.y + box!.height * 0.6, { steps: 8 });
    await page.mouse.up();
    // The announce + save chain settles before the share reads content.
    await page.waitForTimeout(2_000);

    await openSharePanel(page);
    await page.locator('#shareCreateBtn').click();
    await expect(page.locator('#shareActiveCard')).toBeVisible();
    const displayed = (await page.locator('#shareActiveUrl').textContent()) ?? '';
    expect(displayed).toContain('/share/?t=');

    // The API serves the SNAPSHOT as the link's content — a data-URL PNG,
    // never the raw scene envelope.
    const token = new URL(displayed).searchParams.get('t') ?? '';
    const apiResponse = await request.get(`/api/share/${token}`);
    expect(apiResponse.status()).toBe(200);
    const body = (await apiResponse.json()) as { content?: string; row?: { content?: string } };
    const served = body.content ?? body.row?.content ?? '';
    expect(served).toMatch(/^data:image\/png;base64,/);
    expect(served).not.toContain('"elements"');

    // And the public page paints it as the image it is — the drawing
    // branch's figure, carrying the data URL (the legacy raw-JSON view
    // is gone from this link).
    await page.goto(displayed);
    const img = page.locator('.share-content .share-drawing img');
    await expect(img).toBeVisible();
    const src = await img.getAttribute('src');
    expect(src ?? '').toMatch(/^data:image\/png;base64,/);
    await expect(page.locator('.share-content .share-raw-content')).toHaveCount(0);
  });

  test('a shared note carries its images: real bytes render, a missing id degrades honestly', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await signUp(page, freshAccount());
    await newMarkdownNote(page);

    // A real paste lands an attachment reference in the markdown source.
    const source = page.locator('#note .markdown-source');
    await source.click();
    const png = await realPngBase64(page);
    await pasteFile(page, '#note .markdown-source', png);
    await expect(source).toHaveValue(/^!\[shot\]\(padify-att:att-[a-f0-9]{24}\)$/, {
      timeout: 10_000,
    });
    // …plus a second reference whose bytes exist NOWHERE — the honest
    // degradation lives on the public page too, so it needs exercising.
    await source.fill(
      (await source.inputValue()) + '\n\n![ghost](padify-att:att-00000000000000000000)',
    );

    // The bytes must be ON the server before the link can show them — the
    // upload flush rides the sync cycle, so the response waiter goes up
    // BEFORE the settle wait (a flush that beats the poller must not be
    // missed) and the await comes after (a flush that trails must be
    // caught).
    const uploadLanded = page.waitForResponse(
      (response) =>
        response.url().includes('/api/attachments') &&
        response.request().method() === 'POST' &&
        response.status() < 400,
      { timeout: 60_000 },
    );
    await waitForSettledSync(page);
    await uploadLanded;

    // Share it, walk the displayed URL, and read the note as a recipient.
    await openSharePanel(page);
    await page.locator('#shareCreateBtn').click();
    await expect(page.locator('#shareActiveCard')).toBeVisible();
    const displayed = (await page.locator('#shareActiveUrl').textContent()) ?? '';
    expect(displayed).toContain('/share/?t=');
    await page.goto(displayed);

    // The real image resolves to the PUBLIC attachment endpoint (the
    // token itself is the authorization) and loads actual pixels —
    // naturalWidth > 0 is the one assertion a broken src cannot pass.
    const img = page.locator('#shareContent img').first();
    await expect(img).toHaveAttribute('src', /\/api\/share\/[0-9A-Z]+\/att\/att-[a-f0-9]{24}$/, {
      timeout: 15_000,
    });
    await expect
      .poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth), {
        timeout: 15_000,
        message: 'the shared image to decode real bytes',
      })
      .toBeGreaterThan(0);

    // The ghost id resolves nowhere — the endpoint 404s it, and the
    // viewer answers with the app's own missing-image placeholder,
    // never a broken glyph.
    const ghost = page.locator('#shareContent img[data-padify-missing]');
    await expect(ghost).toHaveCount(1, { timeout: 15_000 });
  });

  test.describe('the remade anatomy', () => {
    // The copy receipt needs a working clipboard for this group. The
    // grant is per-test (not test.use): Firefox rejects the clipboard
    // permission at context creation — grantClipboard falls back to its
    // page shim there (see helpers).
    test.beforeEach(async ({ page }) => {
      await grantClipboard(page.context(), page);
    });

    test('note strip names the subject, the hint names the date, copy flashes its check', async ({
      page,
    }) => {
      test.setTimeout(60_000);
      await signUp(page, freshAccount());
      await typeIntoFreshNote(page, 'the well-named line');
      await openSharePanel(page);

      // The note strip: the glyph + the LIVE title of the note being
      // shared — the panel always says what it is sharing.
      await expect(page.locator('.share-note-strip')).toBeVisible();
      await expect(page.locator('#shareNoteName')).toHaveText('the well-named line');

      // The hint previews the window a create would open — a date, not a
      // number — and it follows the pick: changing the segment changes
      // the date it names.
      await expect(page.locator('#shareDurHint')).toContainText('until');
      const hintBefore = await page.locator('#shareDurHint').textContent();
      await page.locator('label[for="shareDur90"]').click();
      const hintAfter = await page.locator('#shareDurHint').textContent();
      expect(hintAfter).not.toEqual(hintBefore);
      await page.locator('label[for="shareDur7"]').click();

      // Create; the field shows the link, Open rides the card, and the
      // native-share chip stays dark on a browser without the API.
      await page.locator('#shareCreateBtn').click();
      await expect(page.locator('#shareActiveCard')).toBeVisible();
      await expect(page.locator('#shareActiveUrl')).toContainText('/share/?t=');
      await expect(page.locator('#shareActiveOpen')).toBeVisible();
      if ((await page.evaluate(() => typeof navigator.share)) === 'undefined') {
        await expect(page.locator('#shareActiveNative')).toBeHidden();
      }

      // The hint flips to its update wording (the pick now EXTENDS the
      // link that is out) and Copy flashes its green check on success.
      await expect(page.locator('#shareDurHint')).toContainText('Same URL');
      await page.locator('#shareActiveCopy').click();
      await expect(page.locator('.share-field-copy.is-copied')).toBeVisible();
      await expect(page.locator('.share-field-copy.is-copied')).toBeHidden({ timeout: 4_000 });
    });
  });

  test('updating the expiration refreshes the window — the URL survives, no twin is made', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await signUp(page, freshAccount());
    await typeIntoFreshNote(page, 'the refreshed line');
    await openSharePanel(page);

    await page.locator('#shareCreateBtn').click();
    await expect(page.locator('#shareActiveCard')).toBeVisible();
    const urlBefore = await page.locator('#shareActiveUrl').textContent();
    // A 7-day window read moments later floors to 6 — the countdown is honest.
    await expect(page.locator('#shareActiveMeta')).toContainText(/expires in (6|7) days/i);

    // Pick a longer window and update — the same link, new expiry.
    await page.locator('label[for="shareDur30"]').click();
    await page.locator('#shareCreateBtn').click();
    await expect(page.locator('#shareActiveMeta')).toContainText(/expires in (29|30) days/i);
    await expect(page.locator('#shareActiveUrl')).toHaveText(urlBefore ?? '');

    // The inventory (Settings → Account) still holds exactly one link.
    await openSharedLinks(page);
    await expect(page.locator('#shareLinkCount')).toHaveText('1');
    await expect(page.locator('.share-link-row')).toHaveCount(1);
  });

  test('a raw second create for the same note returns the existing link — no twin, ever', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const account = freshAccount();
    await signUp(page, account);
    await typeIntoFreshNote(page, 'the duplicated line');
    await openSharePanel(page);

    // The UI's create POST carries the minted token — the panel only
    // ever displays a truncated copy of the URL, so the response is the
    // honest source.
    const createdResponse = page.waitForResponse(
      (response) =>
        response.url().includes('/api/shares') && response.request().method() === 'POST',
    );
    await page.locator('#shareCreateBtn').click();
    await expect(page.locator('#shareActiveCard')).toBeVisible();
    const created = await (await createdResponse).json();
    const tokenBefore = created.row.token as string;
    expect(tokenBefore).toBeTruthy();

    // The stale-client backstop: POST the same note again over the raw
    // API. Auth is a bearer session token (not a cookie), so the test
    // signs in over the API with the same account and carries the header
    // the app itself would send. The server must answer with the LIVE
    // row and `existing: true` — never a second token.
    const signin = await page.request.post('/api/auth/signin', {
      data: { email: account.email, password: account.password },
    });
    expect(signin.status()).toBe(200);
    const bearer = ((await signin.json()) as { token?: string }).token;
    expect(bearer).toBeTruthy();
    const listed = await page.request.get('/api/shares', {
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(listed.status()).toBe(200);
    const rows = (await listed.json()).rows as Array<{ note_id: string; token: string }>;
    const noteId = rows[0]?.note_id;
    expect(noteId).toBeTruthy();

    const second = await page.request.post('/api/shares', {
      data: { note_id: noteId, title: 'the duplicated line', content: '<p>words</p>', days: 7 },
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(second.status()).toBe(200);
    const body = await second.json();
    expect(body.existing).toBe(true);
    expect(body.row.token).toBe(tokenBefore);

    // The account still owns exactly one active link.
    await openSharedLinks(page);
    await expect(page.locator('.share-link-row')).toHaveCount(1);
  });

  test('the settings list holds the active links only — cancelling removes the row for good', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await signUp(page, freshAccount());
    await typeIntoFreshNote(page, 'the cancellable line');
    await openSharePanel(page);

    await page.locator('#shareCreateBtn').click();
    await expect(page.locator('#shareActiveCard')).toBeVisible();

    // The inventory: every active link, the row naming its note.
    await openSharedLinks(page);
    await expect(page.locator('.share-link-row')).toHaveCount(1);
    await expect(page.locator('#shareLinkCount')).toHaveText('1');
    await expect(page.locator('.share-link-row .share-link-meta')).toContainText(
      'the cancellable line',
    );

    // First press: the row's button arms — filled, asking the question.
    // No stacked dialog: the card's own DOM is all there is.
    await page.locator('.share-link-row .share-chip-btn.danger').click();
    await expect(page.locator('.share-link-row .share-chip-btn.danger.is-armed')).toHaveText(
      'Really cancel?',
    );
    await expect(page.locator('dialog.vz-dialog[open]')).toHaveCount(0);

    // A click anywhere else disarms — the confirm is a gesture on the
    // button, not a state to wander away from.
    await page.locator('#cloudSettingsSection .pref-section-title').click();
    await expect(page.locator('.share-chip-btn.danger.is-armed')).toHaveCount(0);
    await expect(page.locator('.share-link-row .share-chip-btn.danger')).toHaveText('Cancel link');

    // Arm again; the second press commits — and the row LEAVES. No dimmed
    // ghost, no cancelled badge: the list holds active links only.
    await page.locator('.share-link-row .share-chip-btn.danger').click();
    await page.locator('.share-link-row .share-chip-btn.danger.is-armed').click();
    await expect(page.locator('.share-link-row')).toHaveCount(0);
    await expect(page.locator('#shareLinkCount')).toBeHidden();
    await expect(page.locator('.share-links-empty')).toBeVisible();

    // Back in the share panel: the card is gone, the button creates again.
    await page.locator('#preferencesModal .pref-done-btn').click();
    await expect(page.locator('#preferencesModal')).toBeHidden();
    await openSharePanel(page);
    await expect(page.locator('#shareActiveCard')).toBeHidden();
    await expect(page.locator('.share-create-label')).toHaveText('Create link');
  });

  test('the inventory spans notes, newest first, each row naming its note', async ({ page }) => {
    test.setTimeout(90_000);
    await signUp(page, freshAccount());

    // Two notes, each with its own link — one link per note holds.
    await typeIntoFreshNote(page, 'first shared note');
    await openSharePanel(page);
    await page.locator('#shareCreateBtn').click();
    await expect(page.locator('#shareActiveCard')).toBeVisible();
    await page.keyboard.press('Escape');

    await typeIntoFreshNote(page, 'second shared note');
    await openSharePanel(page);
    await page.locator('#shareCreateBtn').click();
    await expect(page.locator('#shareActiveCard')).toBeVisible();

    // The settings card: both links, newest first — the one just made leads.
    await openSharedLinks(page);
    await expect(page.locator('.share-link-row')).toHaveCount(2);
    await expect(page.locator('#shareLinkCount')).toHaveText('2');
    await expect(page.locator('.share-link-row .share-link-meta').first()).toContainText(
      'second shared note',
    );
    await expect(page.locator('.share-link-row .share-link-meta').last()).toContainText(
      'first shared note',
    );
  });

  test('the panel is a tool, not a room: outside click and Escape both close it', async ({
    page,
  }) => {
    await page.goto('/');
    await openSharePanel(page);

    // The trigger toggles: a second click on the share icon closes.
    await page.locator('#shareNotes').click();
    await expect(page.locator('#shareModal')).toBeHidden();

    await openSharePanel(page);
    // A click on the page (not the panel, not the trigger) dismisses —
    // no backdrop exists; the page itself is the dismiss gesture.
    await page
      .locator('.editor-shell, #note')
      .first()
      .click({ position: { x: 10, y: 10 } });
    await expect(page.locator('#shareModal')).toBeHidden();
  });

  test('a modal takes the screen from any standing panel', async ({ page }) => {
    await page.goto('/');
    await openSharePanel(page);

    // The × is data-dismiss="panel" — the panel's own close.
    await page.locator('#shareModal .share-close').click();
    await expect(page.locator('#shareModal')).toBeHidden();

    // A modal owns the screen: standing panels go down when one opens.
    await page.locator('#cloudNavContainer').click();
    await expect(page.locator('#cloudModal')).toBeVisible();
    await page.locator('[data-target="#preferencesModal"]').first().click();
    await expect(page.locator('#preferencesModal')).toBeVisible();
    await expect(page.locator('#cloudModal')).toBeHidden();
  });
});
