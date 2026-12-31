import { expect, test } from '@playwright/test';
import { Actor, expectClean, quiesce, twoPeople, waitForConvergence, words } from './two-people';

/**
 * Two people, one account — the scenarios the owner reported as "a LOT of
 * glitches", each asserting CONVERGENCE and the absence of what the user
 * does not want to see: no conflict badge for edits that never overlapped,
 * no toast about a conflict, no lost words, no blank "Untitled" tab that
 * blinks in and out, zero uncaught page errors.
 *
 * The harness (e2e/two-people.ts) is two real devices — separate browser
 * contexts, separate IndexedDB and sessionStorage — on one fresh account.
 * Every wait polls an observable the app stamps; every sync is forced.
 *
 * The per-device bars run at the END of each scenario (expectClean): the
 * strip timeline and the toast log are read after the last cycle, so a
 * badge or a ghost tab that appeared for one frame mid-scenario still fails.
 */

/** A per-scenario time budget: two devices, real auth, forced cycles. */
const BUDGET = 300_000;

/**
 * A shared, named note both devices hold — the base every race edits from.
 * A writes the words and the name; B pulls. Returns once B shows the tab.
 */
async function sharedNote(
  A: Actor,
  B: Actor,
  name: string,
  body: string,
  opts: { settleB?: boolean } = {},
): Promise<void> {
  await A.addNote();
  await A.typeInOpenNote(body);
  await A.renameActive(name);
  await A.forceSync();
  await B.forceSync();
  await B.waitForTitle(name);
  if (opts.settleB !== false) {
    // B's strip is the whole story; its active tab stays wherever it was.
    expect(await B.noteTitles()).toContain(name);
  }
}

/** The standard ending: every device passes every bar. A note another
 *  device closed on purpose is not a ghost, so each actor is told about
 *  the others' closes. */
async function bothClean(A: Actor, B: Actor, ...others: Actor[]): Promise<void> {
  const all = [A, B, ...others];
  for (const actor of all) {
    await expectClean(
      actor,
      all.filter((other) => other !== actor),
    );
  }
}

/** One note titled `name`, on both devices, carrying every `fragment`. */
async function expectWordsOnBoth(
  A: Actor,
  B: Actor,
  name: string,
  fragments: string[],
  titles: string[],
): Promise<void> {
  expect(
    titles.filter((title) => title === name),
    `exactly one "${name}" tab`,
  ).toHaveLength(1);
  // The server's copy is asked up front, from whichever device is online.
  // Every device pulls whatever the others pushed before it is read.
  await quiesce([A, B]);
  const server = (await A.serverNotes()) ?? (await B.serverNotes());
  for (const actor of [A, B]) {
    const shown = await actor.noteContent(name);
    const missing = fragments.filter((fragment) => !shown.includes(fragment));
    if (missing.length === 0) continue;
    // A missing word is triaged, not just reported: the device's STORE
    // (the model as persisted) against the SERVER's row says whether the
    // words were lost everywhere, lost on this device, or only the
    // display is stale.
    const stored = await actor.storedWords(name);
    const id = await actor.tab(name).first().getAttribute('data-tab-id');
    const row = server?.find((note) => note.id === id);
    const serverText = row ? words(row.content.replace(/<[^>]*>/gu, ' ')) : null;
    throw new Error(
      [
        `${actor.name}'s "${name}" is missing ${JSON.stringify(missing)}`,
        `the editor shows: ${shown}`,
        `the device store holds: ${stored}`,
        `the server row holds: ${serverText} (seq ${row?.seq}, deleted ${row?.deleted})`,
        `fragments the SERVER lacks too: ${JSON.stringify(
          fragments.filter((fragment) => !serverText?.includes(fragment)),
        )}`,
      ].join('\n'),
    );
  }
}

test.describe('two people — notes', () => {
  test('both online, editing the same note at different spots at the same time', async ({
    browser,
  }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      await sharedNote(A, B, 'Shared', 'base start middle base end');

      // Three rounds of interleaved typing with NO settling between them:
      // each device's capture and push debounces fire mid-interleave, so
      // the cycles land on half-typed notes — the real "at the same time".
      for (const round of [1, 2, 3]) {
        await A.editNote('Shared', `headA${round} `, { at: 'start', settle: false });
        await B.editNote('Shared', ` tailB${round}`, { at: 'end', settle: false });
      }
      await A.forceSync();
      await B.forceSync();

      const titles = await waitForConvergence([A, B]);
      await expectWordsOnBoth(
        A,
        B,
        'Shared',
        [
          'base start',
          'middle',
          'base end',
          'headA1',
          'headA2',
          'headA3',
          'tailB1',
          'tailB2',
          'tailB3',
        ],
        titles,
      );
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  test('a cycle landing mid-typing (the 30s tick) merges both devices’ words', async ({
    browser,
  }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      await sharedNote(A, B, 'Tick', 'tick base start tick base end');

      // B's words reach the server clean.
      await B.editNote('Tick', ' tailFromB', { settle: true });

      // A types and syncs INSIDE the capture window: the cycle pushes the
      // stale model and the merge-time capture is what makes A dirty.
      const marker = await A.now();
      await A.editNote('Tick', 'headFromA ', { at: 'start', settle: false });
      await A.raceSync();
      await A.settle(marker);
      await B.forceSync();

      const titles = await waitForConvergence([A, B]);
      await expectWordsOnBoth(A, B, 'Tick', ['tick base', 'tailFromB', 'headFromA'], titles);
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  test('an idle editor with the caret in it must not revert the other device’s edit', async ({
    browser,
  }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      await sharedNote(A, B, 'Idle', 'idle base words');

      // A puts the caret in the note and looks away from the keyboard —
      // nothing typed, nothing dirty, the editor simply has focus.
      await A.openNote('Idle');
      await A.page.locator('#note').click();
      await expect(A.page.locator('#note')).toBeFocused();

      // B appends and its words reach the server.
      await B.editNote('Idle', ' tailFromB', { settle: true });
      await B.forceSync();

      // A's periodic tick lands while the caret still sits in the editor.
      await A.tickSync();
      // The owner's bar: A had nothing unsaved, so the note simply shows
      // B's words — no repaint the typist must trigger, nothing to revert.
      await expect
        .poll(async () => words(await A.noteContent()), {
          timeout: 15_000,
          message: 'A: the idle editor to show the words B pushed',
        })
        .toContain('tailFromB');

      // And the words stay: two more of A's cycles must not ship the
      // stale editor back over them.
      await A.tickSync();
      await A.tickSync();
      await B.forceSync();
      const titles = await waitForConvergence([A, B]);
      await expectWordsOnBoth(A, B, 'Idle', ['idle base words', 'tailFromB'], titles);
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  for (const first of ['A', 'B'] as const) {
    test(`both offline edit the same note; ${first} reconnects first`, async ({ browser }) => {
      test.setTimeout(BUDGET);
      const { A, B, close } = await twoPeople(browser);
      try {
        await sharedNote(A, B, 'Offline', 'offline base start offline base end');
        await A.goOffline();
        await B.goOffline();
        await A.editNote('Offline', 'headFromA ', { at: 'start', settle: true });
        await B.editNote('Offline', ' tailFromB', { at: 'end', settle: true });

        const second = first === 'A' ? B : A;
        await (first === 'A' ? A : B).goOnline();
        await second.goOnline();

        const titles = await waitForConvergence([A, B]);
        await expectWordsOnBoth(
          A,
          B,
          'Offline',
          ['headFromA', 'offline base start', 'offline base end', 'tailFromB'],
          titles,
        );
        await bothClean(A, B);
      } finally {
        await close();
      }
    });
  }

  test('both offline append to the END of the same note — two insertions, nothing overwritten', async ({
    browser,
  }) => {
    test.setTimeout(BUDGET);
    // ENGINE CHANGE IN FLIGHT (fix/sync-engine-audit): two appends at the
    // same point are becoming a union (both kept) instead of a parked
    // conflict. Until that lands this scenario stays red by design.
    const { A, B, close } = await twoPeople(browser);
    try {
      await sharedNote(A, B, 'Tail', 'the shared list');
      await A.goOffline();
      await B.goOffline();
      await A.editNote('Tail', ' A appended', { settle: true });
      await B.editNote('Tail', ' B appended', { settle: true });
      await A.goOnline();
      await B.goOnline();

      const titles = await waitForConvergence([A, B]);
      // Nothing was typed OVER anything: both runs are pure insertions.
      // The owner's bar — the merge decides the order, no review asked.
      await expectWordsOnBoth(
        A,
        B,
        'Tail',
        ['the shared list', 'A appended', 'B appended'],
        titles,
      );
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  test('A deletes a note while B edits it offline', async ({ browser }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      await sharedNote(A, B, 'Doomed', 'doomed base words');
      await B.goOffline();
      await B.editNote('Doomed', ' B kept typing', { settle: true });

      // A closes the note; the trash row reaches the server.
      await A.closeNote('Doomed');
      await A.forceSync();
      await B.forceSync().catch(() => undefined);

      // B reconnects with an edit newer than A's delete.
      await B.goOnline();

      // The design's answer (cloud/sync.ts mergeRemote): an edit made
      // after the close keeps the note — the delete does not bury words.
      // Whatever the policy, both devices must agree, with every word.
      const titles = await waitForConvergence([A, B]);
      expect(titles.filter((title) => title === 'Doomed')).toHaveLength(1);
      await expectWordsOnBoth(A, B, 'Doomed', ['doomed base words', 'B kept typing'], titles);
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  test('B restores a note from the trash while A is offline', async ({ browser }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      await sharedNote(A, B, 'Keep', 'keep these words');
      // The note is trashed everywhere first.
      await A.closeNote('Keep');
      await A.forceSync();
      await B.forceSync();
      await expect(B.tab('Keep')).toHaveCount(0);

      await A.goOffline();
      await B.restoreFromTrash('Keep');
      await B.forceSync();
      await A.goOnline();

      const titles = await waitForConvergence([A, B]);
      await expectWordsOnBoth(A, B, 'Keep', ['keep these words'], titles);
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  test('A renames while B edits the words — both online', async ({ browser }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      await sharedNote(A, B, 'Shared', 'shared base words');
      // B's words are still inside the capture window when A renames.
      await B.editNote('Shared', ' words from B', { settle: false });
      await A.rename('Shared', 'Renamed');
      await A.forceSync();
      await B.forceSync();

      const titles = await waitForConvergence([A, B]);
      expect(titles).not.toContain('Shared');
      await expectWordsOnBoth(A, B, 'Renamed', ['shared base words', 'words from B'], titles);
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  test('both devices rename the same note — one note, the name decided', async ({ browser }) => {
    test.setTimeout(BUDGET);
    // ENGINE CHANGE IN FLIGHT (fix/sync-engine-audit): two renames of one
    // note are converging by sequence instead of parking. Until that lands
    // this scenario stays red by design.
    const { A, B, close } = await twoPeople(browser);
    try {
      await sharedNote(A, B, 'Shared', 'shared base words');
      await A.goOffline();
      await B.goOffline();
      await A.rename('Shared', 'Alpha');
      await B.rename('Shared', 'Beta');
      await A.goOnline();
      await B.goOnline();

      const titles = await waitForConvergence([A, B]);
      // One note on both devices — never a twin for a name.
      expect(titles.filter((title) => title === 'Shared')).toHaveLength(0);
      expect(
        titles.filter((title) => title === 'Alpha' || title === 'Beta'),
        'the note appears once under one name',
      ).toHaveLength(1);
      await expectWordsOnBoth(
        A,
        B,
        titles.find((t) => t === 'Alpha' || t === 'Beta')!,
        ['shared base words'],
        titles,
      );
      // The owner's bar: a name is not worth a review — the merge picks.
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  test('blank notes created on A reach B and STAY — cycles, a third device, reloads', async ({
    browser,
  }) => {
    test.setTimeout(BUDGET);
    const { A, B, account, close } = await twoPeople(browser);
    let C: Actor | null = null;
    try {
      // A's boot seed is already one blank "Untitled" the account holds.
      const blanksBefore = (await A.noteTitles()).filter((title) => title === 'Untitled').length;
      expect(blanksBefore).toBe(1);

      // Just the + button, three times: nothing typed, nothing named.
      for (let i = 0; i < 3; i += 1) await A.addNote();
      await A.forceSync();

      let titles = await waitForConvergence([A, B]);
      const expected = Array<string>(blanksBefore + 3).fill('Untitled');
      expect(titles.filter((title) => title === 'Untitled')).toHaveLength(expected.length);
      await expect(await B.noteTitles()).toEqual(expected);

      // The seed-twin drop used to eat exactly these under a v2 pull.
      // Drive it from both sides, repeatedly.
      for (let round = 0; round < 2; round += 1) {
        await B.forceSync();
        await A.forceSync();
      }
      await expect(await A.noteTitles()).toEqual(expected);
      await expect(await B.noteTitles()).toEqual(expected);

      // A brand-new third device: its first pull is a FULL pull (a fresh
      // cursor) — the shape that used to deliver "fresh" notes back.
      C = await Actor.create(browser, 'C', account);
      titles = await waitForConvergence([A, B, C]);
      expect(titles).toEqual(expected);

      // Reloads: the model comes back from each device's own store, then
      // boots into a cycle.
      await B.reload();
      await A.reload();
      titles = await waitForConvergence([A, B, C]);
      expect(titles).toEqual(expected);

      await bothClean(A, B, C);
    } finally {
      await C?.close();
      await close();
    }
  });

  test('blank notes born OFFLINE on both devices all survive the reconnect', async ({
    browser,
  }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      await A.forceSync();
      await B.forceSync();
      await A.goOffline();
      await B.goOffline();
      for (let i = 0; i < 2; i += 1) await A.addNote();
      for (let i = 0; i < 2; i += 1) await B.addNote();
      await A.goOnline();
      await B.goOnline();

      const titles = await waitForConvergence([A, B]);
      // A's seed + two per device.
      expect(titles.filter((title) => title === 'Untitled')).toHaveLength(5);
      await expect(await A.noteTitles()).toEqual(titles);
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  test('A reloads before its blank note ever uploaded — the strand still lands', async ({
    browser,
  }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      await A.forceSync();
      await B.forceSync();
      // The API alone is cut (the app itself must still load for the
      // reload): the two blanks persist dirty, their push dies in fetch,
      // and the boot finds them unpushed — the strand shape.
      await A.cutApi();
      await A.addNote();
      await A.addNote();
      await A.reload();
      await A.restoreApi();

      const titles = await waitForConvergence([A, B]);
      expect(titles.filter((title) => title === 'Untitled')).toHaveLength(3);
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  test('rapid note switching on A while B edits', async ({ browser }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      for (const [name, body] of [
        ['One', 'first note words'],
        ['Two', 'second note words'],
        ['Three', 'third note words'],
      ] as const) {
        await sharedNote(A, B, name, body);
      }
      await A.expectTitles(['Untitled', 'One', 'Two', 'Three']);

      // B's edit of the note A is about to land on reaches the server.
      await B.editNote('Two', ' from B', { settle: true });
      await B.forceSync();

      // A flips through its tabs while its own cycle pulls the change.
      await A.openNote('One');
      await A.openNote('Two');
      await A.openNote('Three');
      await A.tickSync();
      await A.openNote('Two');
      await A.openNote('One');
      await A.tickSync();
      await A.openNote('Two');

      await expect(
        A.page.locator('#tabStripTabs .tab-strip-tab.active .tab-strip-title'),
      ).toHaveText('Two');
      await A.expectTitles(['Untitled', 'One', 'Two', 'Three']);
      expect(await A.noteContent()).toContain('from B');
      expect(await A.noteContent()).toContain('second note words');

      const titles = await waitForConvergence([A, B]);
      expect(titles).toEqual(['Untitled', 'One', 'Two', 'Three']);
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  test('A closes the note B has open', async ({ browser }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      await sharedNote(A, B, 'Open', 'the note B is reading');
      await sharedNote(A, B, 'Other', 'the note beside it');
      // B is sitting in the note, caret in the editor.
      await B.openNote('Open');
      await B.page.locator('#note').click();

      await A.closeNote('Open');
      await A.forceSync();
      await B.tickSync();

      // The dead note leaves B's strip and the stage shows a living note.
      await expect(B.tab('Open')).toHaveCount(0);
      await expect(B.page.locator('#tabStripTabs .tab-strip-tab.active')).toHaveCount(1);
      const activeTitle = (
        await B.page.locator('#tabStripTabs .tab-strip-tab.active .tab-strip-title').textContent()
      )?.trim();
      expect(activeTitle).not.toBe('Open');
      expect(await B.noteContent()).not.toContain('the note B is reading');

      // B keeps typing where it is: the words land in the living note.
      const marker = await B.now();
      await B.type(' typed after the close');
      await B.settle(marker);
      const titles = await waitForConvergence([A, B]);
      expect(titles).not.toContain('Open');
      // B's words landed in the note the stage moved to (the app picks
      // the FIRST tab when another device closes the open note — the
      // local close picks the neighbour; see the QA record), and A
      // received them there.
      const stageTitle = (
        await B.page.locator('#tabStripTabs .tab-strip-tab.active .tab-strip-title').textContent()
      )?.trim();
      expect(stageTitle).not.toBe('Open');
      expect(titles).toContain(stageTitle);
      expect(await A.noteContent(stageTitle!)).toContain('typed after the close');
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  test('tab order after both devices add notes — online and offline', async ({ browser }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      // Online, alternating: each note is named and pushed before the next.
      for (const [actor, name] of [
        [A, 'A1'],
        [B, 'B1'],
        [A, 'A2'],
        [B, 'B2'],
      ] as const) {
        await actor.addNote();
        await actor.typeInOpenNote(`${name} words`);
        await actor.renameActive(name);
        await actor.forceSync();
      }
      let titles = await waitForConvergence([A, B]);
      expect([...titles].sort()).toEqual(['A1', 'A2', 'B1', 'B2', 'Untitled']);
      const online = titles;

      // Offline: both add without seeing each other, then reconnect.
      await A.goOffline();
      await B.goOffline();
      for (const [actor, name] of [
        [A, 'A3'],
        [B, 'B3'],
      ] as const) {
        await actor.addNote();
        await actor.typeInOpenNote(`${name} words`, { settle: true });
        await actor.renameActive(name);
      }
      await B.goOnline();
      await A.goOnline();
      titles = await waitForConvergence([A, B]);
      expect([...titles].sort()).toEqual(['A1', 'A2', 'A3', 'B1', 'B2', 'B3', 'Untitled']);

      // The order is STABLE: more cycles from either side must not
      // flip-flop the strip.
      await A.forceSync();
      await B.forceSync();
      await A.forceSync();
      expect(await A.noteTitles()).toEqual(titles);
      expect(await B.noteTitles()).toEqual(titles);
      // The online notes kept their relative order.
      expect(titles.filter((title) => online.includes(title) && title !== 'Untitled')).toEqual(
        online.filter((title) => title !== 'Untitled'),
      );
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  test('a brand-new device signs in for the first time while the first is mid-edit', async ({
    browser,
  }) => {
    test.setTimeout(BUDGET);
    const { A, B, close } = await twoPeople(browser);
    try {
      // A alone: a note, and a half-typed run still in the capture window.
      await A.addNote();
      await A.typeInOpenNote('mid edit base');
      await A.renameActive('Midway');
      await A.forceSync();
      await A.editNote('Midway', ' still typing', { settle: false });

      // B's first-ever pull of this account happens NOW.
      await B.forceSync();
      await B.waitForTitle('Midway');

      // A finishes its thought without re-clicking anything.
      await A.type(' and done');
      const marker = await A.now();
      await A.settle(marker);
      await B.forceSync();

      const titles = await waitForConvergence([A, B]);
      await expectWordsOnBoth(
        A,
        B,
        'Midway',
        ['mid edit base', 'still typing', 'and done'],
        titles,
      );
      await bothClean(A, B);
    } finally {
      await close();
    }
  });

  test('a signed-out device with local notes signs in and merges', async ({ browser }) => {
    test.setTimeout(BUDGET);
    const { A, account, close } = await twoPeople(browser);
    let C: Actor | null = null;
    try {
      await sharedNote(A, A, 'Cloud', 'the note the account already holds');

      // A third device that has never met the account, with its own notes.
      C = await Actor.create(browser, 'C', null);
      await C.addNote();
      await C.typeInOpenNote('local one words');
      await C.renameActive('Local one');
      await C.addNote();
      await C.typeInOpenNote('local two words');
      await C.renameActive('Local two');
      await C.expectTitles(['Untitled', 'Local one', 'Local two']);

      await C.signIn(account);
      const titles = await waitForConvergence([A, C]);
      expect([...titles].sort()).toEqual(['Cloud', 'Local one', 'Local two', 'Untitled']);
      expect(await A.noteContent('Local one')).toContain('local one words');
      expect(await C.noteContent('Cloud')).toContain('the note the account already holds');
      await bothClean(A, C);
    } finally {
      await C?.close();
      await close();
    }
  });
});
