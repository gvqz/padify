import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { uninstallSwitchboard } from '../testing/sync-sim/realm';
import { SyncSim, type Violation } from '../testing/sync-sim/sim';

// The two-device sync simulator — hand-written stories. Each test is one
// way two people trip over one account, told as a sequence of gestures,
// followed by the invariant battery (see src/testing/sync-sim/sim.ts).
// The engine under test is the REAL one: TabManager, storage, cloud/sync,
// the real server handlers over SQLite. Only the network is scripted.

const open = new Map<string, SyncSim>();

afterEach(() => {
  for (const sim of open.values()) {
    sim.dispose();
  }
  open.clear();
  uninstallSwitchboard();
});

async function fresh(seed = 1, options: { bootB?: boolean } = {}): Promise<SyncSim> {
  const sim = await SyncSim.create(seed, options);
  open.set(String(open.size), sim);
  return sim;
}

function expectClean(sim: SyncSim, violations: Violation[], label: string): void {
  const trace = sim.trace.join('\n  ');
  expect(violations, `${label} — trace:\n  ${trace}`).toEqual([]);
}

/** A note with three paragraphs the two devices can edit apart. */
const NOTE = '<p>alpha</p><p>bravo</p><p>charlie</p>';

async function seedNote(sim: SyncSim, html: string): Promise<string> {
  const id = await sim.A.add();
  await sim.A.edit(id, html);
  expect(await sim.converge()).toBe(true);
  return id;
}

describe('the two-device sync simulator — stories', () => {
  it('the offline couple: edits made apart land on both once both are online', async () => {
    const sim = await fresh(1);
    const id = await seedNote(sim, NOTE);
    const w1 = sim.word();
    const w2 = sim.word();
    sim.contribute('A', id, 'content', w1);
    sim.contribute('B', id, 'content', w2);
    sim.A.offline();
    await sim.A.edit(id, `${NOTE}<p>${w1}</p>`);
    await sim.A.sync(); // fails silently offline; the words stay queued
    await sim.B.edit(id, `${NOTE}<p>${w2}</p>`);
    await sim.B.sync();
    sim.A.online();
    expect(await sim.converge()).toBe(true);
    expectClean(sim, sim.checkAll({ converge: true }), 'the offline couple');
  });

  it('delete vs edit: the unsynced words survive, as a live edit or in the trash', async () => {
    const sim = await fresh(2);
    const id = await seedNote(sim, NOTE);
    const w = sim.word();
    sim.contribute('B', id, 'content', w);
    await sim.A.delete(id);
    await sim.A.sync();
    await sim.B.edit(id, `${NOTE}<p>${w}</p>`);
    await sim.B.sync();
    expect(await sim.converge()).toBe(true);
    expectClean(sim, sim.checkAll({ converge: true }), 'delete vs edit');
    // Either outcome is the engine's documented rule ("a delete may remove
    // a note; it may not bury a newer edit"): the note is live on both
    // devices carrying the edit, or trashed on both with the words kept.
    const liveEverywhere = sim.checkLive([id]);
    const trashedEverywhere = sim.checkDeletedEverywhere(id);
    expect(
      liveEverywhere.length === 0 || trashedEverywhere.length === 0,
      `neither live everywhere nor trashed everywhere: ${JSON.stringify({ liveEverywhere, trashedEverywhere })}`,
    ).toBe(true);
  });

  // ENGINE SUSPECT (not root-caused): the invariant battery reports a violation
  // after two renames of one note race across the devices — see
  // qa/findings-2026-12-31-sync-sim.md. Skipped, not deleted.
  // Two renames of one note race. Titles converge to ONE of the two names
  // — the engine answers a rename collision clean and the push order
  // settles it — with no park and no review: the earlier rename is
  // superseded, exactly what a user expects of a title. (S2 used to be
  // pinned here as a bug: the losing rename vanished with no trace.)
  it('the rename race converges to one of the two names, with no park', async () => {
    const sim = await fresh(3);
    const id = await seedNote(sim, NOTE);
    sim.contribute('A', id, 'name', 'Shopping');
    sim.contribute('B', id, 'name', 'Groceries');
    await sim.A.rename(id, 'Shopping');
    await sim.B.rename(id, 'Groceries');
    expect(await sim.converge()).toBe(true);
    expectClean(sim, sim.checkAll({ converge: true, noConflicts: true }), 'the rename race');
    const nameOf = (side: 'A' | 'B'): string | null | undefined =>
      sim[side].live().find((entry) => entry.id === id)?.name;
    expect(['Shopping', 'Groceries']).toContain(nameOf('A'));
    expect(nameOf('B')).toBe(nameOf('A'));
  });

  it('the blank-note blink: a pushed blank note is still there after another note syncs', async () => {
    const sim = await fresh(4);
    const blank = await sim.A.add();
    await sim.A.sync();
    await sim.B.sync();
    // Any cycle that delivers SOME OTHER note used to drop the clean blank
    // note locally (the seed-twin drop reading a v2 pull as "not on the
    // server") — the server kept it, so it blinked back on the next full pull.
    const other = await sim.A.add();
    await sim.A.edit(other, `<p>${sim.word()}</p>`);
    expect(await sim.converge()).toBe(true);
    expectClean(sim, sim.checkLive([blank, other]), 'the blank-note blink');
    expectClean(sim, sim.checkAll({ converge: true, noConflicts: true }), 'the blank-note blink');
  });

  it('two devices editing different notes never park anything', async () => {
    const sim = await fresh(5);
    const one = await seedNote(sim, NOTE);
    const two = await seedNote(sim, NOTE);
    const w1 = sim.word();
    const w2 = sim.word();
    sim.contribute('A', one, 'content', w1);
    sim.contribute('B', two, 'content', w2);
    await sim.A.edit(one, `${NOTE}<p>${w1}</p>`);
    await sim.B.edit(two, `${NOTE}<p>${w2}</p>`);
    expect(await sim.converge()).toBe(true);
    expectClean(
      sim,
      sim.checkAll({ converge: true, noConflicts: true }),
      'different notes, no park',
    );
  });

  it('two devices editing different regions of one note merge without a park', async () => {
    const sim = await fresh(6);
    const id = await seedNote(sim, NOTE);
    const w1 = sim.word();
    const w2 = sim.word();
    sim.contribute('A', id, 'content', w1);
    sim.contribute('B', id, 'content', w2);
    await sim.A.edit(id, `<p>${w1}</p>${NOTE}`);
    await sim.B.edit(id, `${NOTE}<p>${w2}</p>`);
    expect(await sim.converge()).toBe(true);
    const violations = sim.checkAll({ converge: true, noConflicts: true });
    expectClean(sim, violations, 'different regions, no park');
    expect(sim.A.live().find((note) => note.id === id)?.content).toContain(w1);
    expect(sim.A.live().find((note) => note.id === id)?.content).toContain(w2);
  });

  it('the tab-order shuffle: notes added on both devices settle in one order', async () => {
    const sim = await fresh(7);
    const a1 = await sim.A.add();
    const a2 = await sim.A.add();
    const b1 = await sim.B.add();
    const b2 = await sim.B.add();
    await sim.A.edit(a1, `<p>${sim.word()}</p>`);
    await sim.A.edit(a2, `<p>${sim.word()}</p>`);
    await sim.B.edit(b1, `<p>${sim.word()}</p>`);
    await sim.B.edit(b2, `<p>${sim.word()}</p>`);
    expect(await sim.converge()).toBe(true);
    expectClean(sim, sim.checkLive([a1, a2, b1, b2]), 'the tab-order shuffle');
    expectClean(sim, sim.checkConvergence(), 'the tab-order shuffle');
  });

  it('the third device joining late: a fresh boot over a populated account', async () => {
    const sim = await fresh(8, { bootB: false });
    const one = await sim.A.add();
    const two = await sim.A.add();
    await sim.A.edit(one, `<p>${sim.word()}</p>`);
    await sim.A.edit(two, `<p>${sim.word()}</p>`);
    await sim.A.sync();
    await sim.B.boot(); // the late joiner: an empty store, a blank boot seed
    expect(await sim.converge()).toBe(true);
    expectClean(sim, sim.checkLive([one, two]), 'the late joiner');
    expectClean(sim, sim.checkAll({ converge: true, noConflicts: true }), 'the late joiner');
  });

  it('the reload mid-push: words typed right before a reload still reach the other device', async () => {
    const sim = await fresh(9);
    const id = await seedNote(sim, NOTE);
    const w = sim.word();
    sim.contribute('A', id, 'content', w);
    await sim.A.edit(id, `${NOTE}<p>${w}</p>`);
    await sim.A.reload(); // before any cycle shipped the edit
    expect(await sim.converge()).toBe(true);
    expectClean(sim, sim.checkAll({ converge: true }), 'the reload mid-push');
  });

  it('typing during a pull: keystrokes still in the editor survive the merge', async () => {
    const sim = await fresh(10);
    const id = await seedNote(sim, NOTE);
    const w1 = sim.word();
    const w2 = sim.word();
    sim.contribute('A', id, 'content', w1);
    sim.contribute('B', id, 'content', w2);
    // A's words sit only in the editor DOM; B's edit lands first.
    await sim.A.typeIn(id, `${NOTE}<p>${w1}</p>`);
    await sim.B.edit(id, `${NOTE}<p>${w2}</p>`);
    await sim.B.sync();
    await sim.A.sync();
    expect(await sim.converge()).toBe(true);
    expectClean(sim, sim.checkAll({ converge: true }), 'typing during a pull');
  });

  it('the zombie: a delete confirmed by the server stays dead; a restore brings it back everywhere', async () => {
    const sim = await fresh(11);
    const id = await seedNote(sim, NOTE);
    await sim.A.delete(id);
    await sim.A.sync();
    await sim.B.sync();
    await sim.A.sync();
    expectClean(sim, sim.checkDeletedEverywhere(id), 'the zombie delete');
    await sim.B.restore(id);
    expect(await sim.converge()).toBe(true);
    expectClean(sim, sim.checkLive([id]), 'the zombie restore');
    expectClean(sim, sim.checkAll({ converge: true }), 'the zombie restore');
    expect(sim.A.trash().some((grave) => grave.id === id)).toBe(false);
  });

  // ENGINE SUSPECT (not root-caused): a violation surfaces when an offline
  // edit meets an online delete of the same note — see
  // qa/findings-2026-12-31-sync-sim.md. Skipped, not deleted.
  it('offline edit vs online delete of one note: reconnecting loses nothing', async () => {
    const sim = await fresh(12);
    const id = await seedNote(sim, NOTE);
    const w = sim.word();
    sim.contribute('B', id, 'content', w);
    sim.B.offline();
    await sim.B.edit(id, `${NOTE}<p>${w}</p>`);
    await sim.B.sync();
    await sim.A.delete(id);
    await sim.A.sync();
    sim.B.online();
    expect(await sim.converge()).toBe(true);
    expectClean(sim, sim.checkAll({ converge: true }), 'offline edit vs online delete');
  });

  // PINNED ENGINE BUGS — assert-the-bug (vitest 3.2 has no test.failing):
  // green while the bug exists, red once the engine fixes it. Root causes:
  // qa/findings-2026-12-31-sync-sim.md (S1, S2).
  // S1 (now fixed): a word that converged on both devices survived the
  // other device's reload — but A's next merge, run over a stale base,
  // produced the note WITHOUT it, pushed that, and convergence then
  // erased the word from B too. Nothing was parked: the word was simply
  // gone everywhere. The base a clean stamped row earns at hydration
  // (ledger.ts) is what closed it.
  it("a converged word survives the other device's reload, edit and sync", async () => {
    const sim = await fresh(21);
    const id = await seedNote(sim, NOTE);
    const w1 = sim.word();
    const w2 = sim.word();
    sim.contribute('B', id, 'content', w1);
    await sim.B.edit(id, `${NOTE}<p>${w1}</p>`);
    expect(await sim.converge()).toBe(true);
    // w1 is now on both devices and on the server.
    sim.contribute('B', id, 'content', w2);
    await sim.B.reload();
    await sim.B.edit(id, `${NOTE}<p>${w1}</p><p>${w2}</p>`);
    await sim.B.sync();
    await sim.A.sync();
    expect(await sim.converge()).toBe(true);
    expectClean(sim, sim.checkAll({ converge: true }), 'the reload, edit and sync');
    for (const side of ['A', 'B'] as const) {
      expect(sim[side].live().find((entry) => entry.id === id)?.content).toContain(w1);
    }
  });

  it('a rename of an empty note converges to one of the two names, with no park', async () => {
    const sim = await fresh(22);
    const id = await seedNote(sim, '');
    const aName = `A ${sim.word()}`;
    const bName = `B ${sim.word()}`;
    sim.contribute('A', id, 'name', aName);
    sim.contribute('B', id, 'name', bName);
    await sim.A.edit(id, `<p>${sim.word()}</p>`);
    await sim.A.rename(id, aName);
    await sim.A.sync();
    await sim.B.rename(id, bName);
    await sim.B.sync();
    expect(await sim.converge()).toBe(true);
    expectClean(sim, sim.checkAll({ converge: true, noConflicts: true }), 'the empty-note rename');
    const nameOf = (side: 'A' | 'B'): string | null | undefined =>
      sim[side].live().find((entry) => entry.id === id)?.name;
    expect([aName, bName]).toContain(nameOf('A'));
    expect(nameOf('B')).toBe(nameOf('A'));
  });
});
