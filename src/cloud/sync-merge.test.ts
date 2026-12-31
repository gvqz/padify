import { describe, expect, it } from 'vitest';
import type { TabsSyncPayload } from '../tabs';
import type { StoredNoteTab } from '../storage';
import { LEGACY_WELCOME_HTML } from '../editor/note-content';
import { mergeRemote, type NoteRow } from './sync';

// The merge decides what survives a sync cycle. These tests pin its
// data-safety contracts: a delete must remove a note, but never bury a
// newer edit; a newer remote edit must land; and the local list must stay
// untouched when nothing actually changed.

const tab = (id: string, overrides: Partial<StoredNoteTab> = {}): StoredNoteTab => ({
  id,
  name: null,
  content: `<p>${id}</p>`,
  createdAt: 1_000,
  updatedAt: 2_000,
  ...overrides,
});

const row = (id: string, overrides: Partial<NoteRow> = {}): NoteRow => ({
  id,
  user_id: 'user',
  name: null,
  content: `<p>${id}</p>`,
  position: 0,
  created_at: 1_000,
  updated_at: 2_000,
  deleted: false,
  note_type: null,
  ...overrides,
});

const payloadOf = (
  tabs: StoredNoteTab[],
  dirty: string[] = tabs.map((entry) => entry.id),
  trashed: TabsSyncPayload['trashed'] = [],
): TabsSyncPayload => ({
  tabs,
  dirty,
  trashed,
});

/** A trashed entry — the model's trash shape, minimal but complete. */
const grave = (id: string, deletedAt: number): TabsSyncPayload['trashed'][number] => ({
  id,
  name: null,
  content: '',
  createdAt: deletedAt,
  updatedAt: deletedAt,
  deletedAt,
});

/** A fresh, in-window trash clock — pulled delete rows must read as
 *  restorable trash, not as retention-expired sweepers (ancient stamps
 *  would sweep on sight — that is a different test's job). */
const TRASHED_AT = Date.now();

describe('mergeRemote — deletes', () => {
  it('a remote delete moves the local note into the trash when nothing newer is here', () => {
    const merge = mergeRemote(
      [row('a', { deleted: true, updated_at: TRASHED_AT, deleted_at: TRASHED_AT })],
      payloadOf([tab('a')], []), // clean: the local copy never changed
    );

    expect(merge.tabs).toEqual([]);
    expect(merge.changed).toBe(true);
    expect(merge.trashChanged).toBe(true);
    expect(merge.trashed).toEqual([
      expect.objectContaining({ id: 'a', deletedAt: TRASHED_AT, content: '<p>a</p>' }),
    ]);
    expect(merge.conflicts).toEqual([]);
  });

  it('a delete may not bury a newer local edit — the note stays and re-pushes', () => {
    // Closed on the phone at t=2000; edited here at t=5000.
    const local = tab('a', { updatedAt: 5_000, content: '<p>the newer edit</p>' });
    const remote = row('a', { deleted: true, updated_at: 2_000 });

    const merge = mergeRemote([remote], payloadOf([local]));

    expect(merge.tabs).toHaveLength(1);
    expect(merge.tabs[0].content).toBe('<p>the newer edit</p>');
    expect(merge.changed).toBe(false); // nothing local changed…
    // …but the cycle's step 3 must see it as newer-than-remote and
    // re-push it (deleted=false): the edit resurrects the note.
    expect(remote.updated_at < merge.tabs[0].updatedAt).toBe(true);
  });

  it('a tie goes to the delete — the common case, no surprise resurrects', () => {
    const merge = mergeRemote(
      [row('a', { deleted: true, updated_at: TRASHED_AT, deleted_at: TRASHED_AT })],
      payloadOf([tab('a', { updatedAt: TRASHED_AT })], []),
    );

    expect(merge.tabs).toEqual([]);
  });
});

describe('mergeRemote — edits and arrivals', () => {
  it('a newer remote edit lands locally', () => {
    const merge = mergeRemote(
      [row('a', { updated_at: 9_000, content: '<p>from the cloud</p>' })],
      payloadOf([tab('a')]),
    );

    expect(merge.tabs[0].content).toBe('<p>from the cloud</p>');
    expect(merge.tabs[0].updatedAt).toBe(9_000);
    expect(merge.changed).toBe(true);
  });

  it('a row from a pre-rename server (html key only) still merges', () => {
    // The rename transition: rows built before the rename carry the note
    // under `html` and nothing else; the merge must read either key.
    const legacy = {
      ...row('a', { updated_at: 9_000 }),
      content: undefined,
      html: '<p>old wire</p>',
    } as NoteRow;
    const merge = mergeRemote([legacy], payloadOf([tab('a')]));

    expect(merge.tabs[0].content).toBe('<p>old wire</p>');
    expect(merge.changed).toBe(true);
  });

  it('a remote-only note joins the strip, ordered by its stored position', () => {
    const merge = mergeRemote(
      [row('b', { position: 0 }), row('c', { position: 1 })],
      payloadOf([tab('a')]),
    );

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
  });

  it('an unchanged world reports changed: false', () => {
    const merge = mergeRemote([row('a')], payloadOf([tab('a')]));

    expect(merge.changed).toBe(false);
    expect(merge.tabs).toHaveLength(1);
  });
});

describe('mergeRemote — ordering convergence', () => {
  const payloadOf = (tabs: StoredNoteTab[], dirty: string[] = []): TabsSyncPayload => ({
    tabs,
    dirty,
    trashed: [],
  });

  it('a clean device adopts the remote ordering', () => {
    // The cloud says [b, a]; this device holds [a, b] with nothing pending.
    const merge = mergeRemote(
      [row('b', { position: 0 }), row('a', { position: 1 })],
      payloadOf([tab('a'), tab('b')]),
    );

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['b', 'a']);
    expect(merge.changed).toBe(true);
  });

  it('a device with pending notes keeps its own order', () => {
    const merge = mergeRemote(
      [row('b', { position: 0 }), row('a', { position: 1 })],
      payloadOf([tab('a'), tab('b')], ['a']), // a is dirty — an edit is in flight
    );

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['a', 'b']);
    // The order held; `changed` is true only because the clean note earned
    // its merge base from the identical row (the boot-time pin's twin at
    // pull time) — a sync-field move the next persist writes.
    expect(merge.changed).toBe(true);
    expect(merge.tabs[1].syncBase).toEqual({ content: '<p>b</p>', name: null });
  });

  it('notes the cloud never saw sort to the end, keeping their relative order', () => {
    const merge = mergeRemote(
      [row('b', { position: 0 }), row('a', { position: 1 })],
      payloadOf([tab('local-2'), tab('a'), tab('local-1'), tab('b')]),
    );

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['b', 'a', 'local-2', 'local-1']);
  });
});

// ---------------------------------------------------------------------------
// Sync v2 — the seq ordering. The server's sequence decides; client clocks
// only arbitrate rows that never carried one.
// ---------------------------------------------------------------------------

describe('mergeRemote — v2 seq ordering', () => {
  it('a higher seq beats a lying local clock (the skew fix)', () => {
    // The local clock is 40 minutes fast; the local row still carries the
    // seq of the version it edited FROM. The remote edit is later in
    // server order — it wins. Under the clock rule the fast device would
    // win every time, which is the bug v2 exists to fix.
    const local = tab('a', {
      updatedAt: 9_000_000,
      syncSeq: 7,
      content: '<p>stale local</p>',
    });
    const remote = row('a', {
      updated_at: 5_000,
      seq: 9,
      content: '<p>the real newer edit</p>',
    });

    const merge = mergeRemote([remote], payloadOf([local]));

    expect(merge.tabs[0].content).toBe('<p>the real newer edit</p>');
    expect(merge.tabs[0].syncSeq).toBe(9);
  });

  it('an equal seq with differing content keeps the local row (no churn)', () => {
    const local = tab('a', { syncSeq: 4, content: '<p>mine</p>' });
    const remote = row('a', { seq: 4, content: '<p>theirs</p>' });

    const merge = mergeRemote([remote], payloadOf([local]));

    expect(merge.tabs[0].content).toBe('<p>mine</p>');
    expect(merge.changed).toBe(false);
  });

  it('a local row without a seq adopts an identical remote row wholesale', () => {
    // The rollout path: a pre-upgrade install's rows have no seq. An
    // identical remote row is adopted — the seq gained, no visible change.
    const local = tab('a', { content: '<p>same words</p>' });
    const remote = row('a', { seq: 12, content: '<p>same words</p>' });

    const merge = mergeRemote([remote], payloadOf([local]));

    expect(merge.tabs[0].content).toBe('<p>same words</p>');
    expect(merge.tabs[0].syncSeq).toBe(12);
  });

  it('a delete loses to a newer local edit by seq, not by clock', () => {
    // Closed on the other device — its clock stamps the tombstone HUGE
    // (skewed); the local edit is older by clock but later in server
    // order (the row it edited from was already seq 7 when the delete was
    // only seq 3). The edit survives and step 3 resurrects the note.
    const local = tab('a', {
      updatedAt: 100,
      syncSeq: 7,
      content: '<p>the newer edit</p>',
    });
    const remote = row('a', { deleted: true, updated_at: 9_000_000, seq: 3 });

    const merge = mergeRemote([remote], payloadOf([local]));

    expect(merge.tabs).toHaveLength(1);
    expect(merge.tabs[0].content).toBe('<p>the newer edit</p>');
    expect(merge.changed).toBe(false);
  });

  it('an equal-seq delete still loses to a later local edit (the v1 guard)', () => {
    // The delete replaced the very version this row edited from (equal
    // seq) — an unpushed edit that never saw the delete. The clock
    // arbitrates as in v1: the later edit survives.
    const local = tab('a', {
      updatedAt: 12_000,
      syncSeq: 3,
      content: '<p>edited after</p>',
    });
    const remote = row('a', { deleted: true, updated_at: 9_000, seq: 3 });

    const merge = mergeRemote([remote], payloadOf([local]));

    expect(merge.tabs).toHaveLength(1);
    expect(merge.tabs[0].content).toBe('<p>edited after</p>');
  });

  it('the order array drives convergence with unchanged rows included', () => {
    const local = [tab('a', { syncSeq: 1 }), tab('b', { syncSeq: 2 })];
    // A clean device (nothing dirty): the order array alone reorders —
    // unchanged rows are not in the changed set, their place still rules.
    const merge = mergeRemote([], { tabs: local, dirty: [], trashed: [] }, { order: ['b', 'a'] });

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['b', 'a']);
    expect(merge.changed).toBe(true);
  });

  it('v1 rows without a seq keep the clock rules exactly', () => {
    const local = tab('a', { updatedAt: 2_000, content: '<p>old local</p>' });
    const remote = row('a', { updated_at: 3_000, content: '<p>newer remote</p>' });

    const merge = mergeRemote([remote], payloadOf([local]));

    expect(merge.tabs[0].content).toBe('<p>newer remote</p>');
  });
});

// ---------------------------------------------------------------------------
// The three-way auto-merge — two devices editing one note is usually
// complementary, not conflicting. With a known common ancestor (syncBase,
// pinned by the stamped push answers), the merge splices both sides'
// edits into the canonical note; only true overlap mints a copy.
// ---------------------------------------------------------------------------

describe('mergeRemote — the three-way auto-merge', () => {
  it('complementary edits at different spots merge into the canonical note', () => {
    // The grocery story: here the top item, there the bottom one, both
    // from the same pushed version.
    const local = tab('a', {
      syncSeq: 5,
      updatedAt: 4_000,
      content: '<p>oat milk</p><p>bread</p><p>coffee</p>',
      syncBase: { content: '<p>milk</p><p>bread</p><p>coffee</p>', name: null },
    });
    const remote = row('a', {
      seq: 9,
      updated_at: 9_000,
      content: '<p>milk</p><p>bread</p><p>decaf coffee</p>',
    });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs).toHaveLength(1); // no copy minted
    expect(merge.tabs[0].content).toBe('<p>oat milk</p><p>bread</p><p>decaf coffee</p>');
    expect(merge.tabs[0].syncSeq).toBe(9); // builds on their row
    // …and their row is the NEXT merge base: the merged bytes build on a
    // version the server holds, so the next divergence diffs against it —
    // not against the pre-merge ancestor one version older (a stale base
    // misattributes complementary edits and degrades the next auto-merge
    // into a parked conflict).
    expect(merge.tabs[0].syncBase).toEqual({
      content: '<p>milk</p><p>bread</p><p>decaf coffee</p>',
      name: null,
    });
    expect(merge.tabs[0].updatedAt).toBeGreaterThan(remote.updated_at); // outranks it
    expect(merge.mergedIds).toEqual(['a']); // the editor repaints under the caret
    expect(merge.changed).toBe(true);
    // A clean merge is decided by the merge layer — no toast, no badge.
    expect(merge.conflicts).toEqual([]);
  });

  it('a rename on their side rides into a clean word merge', () => {
    const local = tab('a', {
      name: 'Base', // unchanged here — only the words moved
      syncSeq: 5,
      updatedAt: 4_000,
      content: '<p>one</p><p>three</p>',
      syncBase: { content: '<p>one</p><p>two</p><p>three</p>', name: 'Base' },
    });
    const remote = row('a', {
      seq: 9,
      updated_at: 9_000,
      name: 'Renamed there',
      content: '<p>one</p><p>two</p><p>three</p><p>four</p>',
    });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs).toHaveLength(1);
    expect(merge.tabs[0].name).toBe('Renamed there');
    expect(merge.tabs[0].content).toBe('<p>one</p><p>three</p><p>four</p>');
  });

  it('true overlap parks the losing words for review — the merge is not a lie', () => {
    // Both devices REWROTE the same word (a replacement hunk on each
    // side). Two mere insertions at one point are a union now — see the
    // same-point suite in diff3.test.ts.
    const local = tab('a', {
      syncSeq: 5,
      updatedAt: 4_000,
      content: '<p>buy red coffee today</p>',
      syncBase: { content: '<p>buy milk today</p>', name: null },
    });
    const remote = row('a', {
      seq: 9,
      updated_at: 9_000,
      content: '<p>buy blue tea today</p>',
    });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs).toHaveLength(1); // no twin — the record parks
    expect(merge.mergedIds).toEqual([]);
    expect(merge.tabs[0].conflict?.mine.content).toBe('<p>buy red coffee today</p>');
    expect(merge.conflicts[0]).toContain('review');
  });

  it('a title collision over cleanly-merging words keeps the splice under THIS device’s title — no park', () => {
    // Two devices both renamed AND edited at different spots. The words
    // merge cleanly and each device answers its own title; both versions
    // ship and the sequence order settles the title on the next pull (the
    // convergence pin below). Changed 2026-12-31 (the sync-engine audit):
    // this used to park the rename for review.
    const local = tab('a', {
      name: 'Mine title',
      syncSeq: 5,
      updatedAt: 4_000,
      content: '<p>oat milk</p><p>bread</p><p>coffee</p>',
      syncBase: { content: '<p>milk</p><p>bread</p><p>coffee</p>', name: 'Base title' },
    });
    const remote = row('a', {
      seq: 9,
      updated_at: 9_000,
      name: 'Theirs title',
      content: '<p>milk</p><p>bread</p><p>decaf coffee</p>',
    });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs).toHaveLength(1); // no twin mints
    // The canonical body is the SPLICE, not the remote's raw words…
    expect(merge.tabs[0].content).toBe('<p>oat milk</p><p>bread</p><p>decaf coffee</p>');
    // …under this device's title…
    expect(merge.tabs[0].name).toBe('Mine title');
    // …outranking the row so the re-push lands it everywhere.
    expect(merge.tabs[0].updatedAt).toBeGreaterThan(remote.updated_at);
    expect(merge.tabs[0].syncSeq).toBe(9);
    expect(merge.tabs[0].syncBase).toEqual({
      content: '<p>milk</p><p>bread</p><p>decaf coffee</p>',
      name: 'Theirs title',
    });
    expect(merge.tabs[0].conflict).toBeUndefined();
    expect(merge.mergedIds).toEqual(['a']); // the editor repaints under the caret
    expect(merge.conflicts).toEqual([]);
    expect(merge.changed).toBe(true);
  });

  it('two renames and a content edit converge to ONE title on both devices — no parked record anywhere', () => {
    // The rename race: both devices renamed differently and edited, both
    // offline, before either synced. Each merge answers its own title and
    // the same spliced words; both push; the later push's title wins and
    // the earlier device adopts it on its next pull as a plain remote
    // edit. Nobody is asked to review a title.
    const base = { content: '<p>one</p><p>three</p>', name: 'Plan' };
    const wordsHere = '<p>one</p><p>two</p><p>three</p>';
    const wordsThere = '<p>zero</p><p>one</p><p>three</p>';
    const deviceA = tab('a', {
      name: 'Shopping',
      syncSeq: 5,
      updatedAt: 4_000,
      content: wordsHere,
      syncBase: base,
    });
    const rowB = row('a', { seq: 9, updated_at: 9_000, name: 'Groceries', content: wordsThere });

    // Device A merges B's row: its own title, the spliced words.
    const onA = mergeRemote([rowB], payloadOf([deviceA], ['a']));
    expect(onA.tabs[0].name).toBe('Shopping');
    expect(onA.tabs[0].conflict).toBeUndefined();
    const spliced = onA.tabs[0].content;
    expect(spliced).toContain('zero');
    expect(spliced).toContain('two');

    // Device B merges A's row from its own side: ITS own title, the SAME
    // spliced bytes (the merge is symmetric in everything but the title).
    const deviceB = tab('a', {
      name: 'Groceries',
      syncSeq: 5,
      updatedAt: 4_000,
      content: wordsThere,
      syncBase: base,
    });
    const rowA = row('a', { seq: 8, updated_at: 8_000, name: 'Shopping', content: wordsHere });
    const onB = mergeRemote([rowA], payloadOf([deviceB], ['a']));
    expect(onB.tabs[0].name).toBe('Groceries');
    expect(onB.tabs[0].content).toBe(spliced);
    expect(onB.tabs[0].conflict).toBeUndefined();

    // B's push landed last (seq 10); A, clean after its own push, adopts
    // B's title as a plain remote edit — one title, no record.
    const aAfterPush = { ...onA.tabs[0], syncSeq: 9 };
    const settled = mergeRemote(
      [row('a', { seq: 10, updated_at: 10_000, name: 'Groceries', content: spliced })],
      payloadOf([aAfterPush], []),
    );
    expect(settled.tabs[0].name).toBe('Groceries');
    expect(settled.tabs[0].content).toBe(spliced);
    expect(settled.tabs[0].conflict).toBeUndefined();
    expect(settled.conflicts).toEqual([]);
  });

  it('no syncBase (a fresh install, a v1 server) parks without merging', () => {
    const local = tab('a', {
      syncSeq: 5,
      updatedAt: 4_000,
      content: '<p>different words entirely</p>',
    });
    const remote = row('a', { seq: 9, updated_at: 9_000, content: '<p>other words</p>' });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs).toHaveLength(1);
    expect(merge.tabs[0].conflict?.mine.content).toBe('<p>different words entirely</p>');
    expect(merge.mergedIds).toEqual([]);
  });

  it('a clean adoption pins the arriving version as the next merge base', () => {
    // Nothing local changed: the remote version becomes both the content
    // and the ancestor the NEXT divergence diffs from.
    const local = tab('a', { syncSeq: 5, updatedAt: 2_000, content: '<p>old</p>' });
    const remote = row('a', { seq: 9, updated_at: 9_000, content: '<p>their new words</p>' });

    const merge = mergeRemote([remote], payloadOf([local], []));

    expect(merge.tabs[0].syncBase).toEqual({ content: '<p>their new words</p>', name: null });
  });
});

// ---------------------------------------------------------------------------
// The title is an edit like any other. The three-way merge used to run only
// when the WORDS differed from the row, so a title typed here against a
// content edit from another device fell straight through to the adoption —
// the remote's name landed over it and the rename existed nowhere. The
// merge sees every difference now; a title-only edit rides the same rule.
// ---------------------------------------------------------------------------

describe('mergeRemote — title-only edits against a remote edit', () => {
  const base = { content: '<p>one</p><p>two</p>', name: 'Plan' };

  it('a rename typed here survives another device’s content edit — the title and the words both land', () => {
    const local = tab('a', {
      name: 'Trip plan',
      syncSeq: 5,
      updatedAt: 4_000,
      content: base.content, // only the title moved here
      syncBase: base,
    });
    const remote = row('a', {
      seq: 9,
      updated_at: 9_000,
      name: 'Plan',
      content: '<p>one</p><p>two</p><p>three</p>',
    });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs).toHaveLength(1);
    expect(merge.tabs[0].name).toBe('Trip plan');
    expect(merge.tabs[0].content).toBe('<p>one</p><p>two</p><p>three</p>');
    expect(merge.tabs[0].conflict).toBeUndefined(); // nothing to review
    expect(merge.conflicts).toEqual([]);
    expect(merge.changed).toBe(true);
    // Their words moved the body under the typist — the editor repaints.
    expect(merge.mergedIds).toEqual(['a']);
    // Outranks their row so the re-push makes the title canonical.
    expect(merge.tabs[0].updatedAt).toBeGreaterThan(remote.updated_at);
  });

  it('a title cleared here survives another device’s content edit', () => {
    const local = tab('a', {
      name: null,
      syncSeq: 5,
      updatedAt: 4_000,
      content: base.content,
      syncBase: base,
    });
    const remote = row('a', { seq: 9, updated_at: 9_000, name: 'Plan', content: '<p>one</p>' });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs[0].name).toBeNull();
    expect(merge.tabs[0].content).toBe('<p>one</p>');
    expect(merge.conflicts).toEqual([]);
  });

  it('two renames against one content edit keep this device’s title and the splice — nothing parks', () => {
    const local = tab('a', {
      name: 'Mine',
      syncSeq: 5,
      updatedAt: 4_000,
      content: `${base.content}<p>mine</p>`,
      syncBase: base,
    });
    const remote = row('a', {
      seq: 9,
      updated_at: 9_000,
      name: 'Theirs',
      content: '<p>zero</p><p>one</p><p>two</p>',
    });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs[0].content).toBe('<p>zero</p><p>one</p><p>two</p><p>mine</p>');
    expect(merge.tabs[0].name).toBe('Mine');
    expect(merge.tabs[0].conflict).toBeUndefined();
    expect(merge.mergedIds).toEqual(['a']);
  });

  it('a rename here with no base to merge over parks the title instead of dropping it', () => {
    // Without an ancestor the rename cannot be merged with their edit, but
    // it is still an edit this device made: the record keeps it for review.
    const local = tab('a', {
      name: 'Trip plan',
      syncSeq: 5,
      updatedAt: 4_000,
      content: base.content,
    });
    const remote = row('a', { seq: 9, updated_at: 9_000, name: 'Plan', content: '<p>one</p>' });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs[0].content).toBe('<p>one</p>');
    expect(merge.tabs[0].conflict).toMatchObject({ mine: { name: 'Trip plan' } });
    expect(merge.conflicts).toHaveLength(1);
  });

  it('a named-but-blank local is rescued against a remote edit — the name is user data', () => {
    // The trash already treats a named empty note as user data; the merge
    // used to overwrite it quietly because the content rescue asked only
    // whether the local had words.
    const local = tab('a', { name: 'Scratch', syncSeq: 5, updatedAt: 4_000, content: '' });
    const remote = row('a', { seq: 9, updated_at: 9_000, content: '<p>their words</p>' });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs[0].conflict?.mine.name).toBe('Scratch');
    expect(merge.conflicts).toHaveLength(1);
  });

  it('an untouched local (blank and unnamed) still adopts quietly — nothing of the user’s to keep', () => {
    const local = tab('a', { syncSeq: 5, updatedAt: 4_000, content: '', name: null });
    const remote = row('a', {
      seq: 9,
      updated_at: 9_000,
      name: 'Named there',
      content: '<p>x</p>',
    });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs[0].name).toBe('Named there');
    expect(merge.tabs[0].conflict).toBeUndefined();
    expect(merge.conflicts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Conflict preservation — the contract that nothing is silently discarded.
// A version about to be overwritten that the cloud never confirmed parks on
// its own note (the ledger's conflict record): the strip badges it, the review sheet
// resolves it, and the strip never again fills with "— conflicted copy"
// twins (the pre-review mechanism, kept working for years by a lineage
// system that is gone with it).
// ---------------------------------------------------------------------------

describe('mergeRemote — conflict preservation', () => {
  it('a dirty local losing an edit race parks its words on the note', () => {
    // The two-device story: this device edited offline (dirty, never
    // pushed); the other device pushed first. The remote takes the note;
    // the local words park for review — no twin minted.
    const local = tab('a', {
      name: 'Groceries',
      syncSeq: 5,
      updatedAt: 4_000,
      content: '<p>milk and eggs</p>',
    });
    const remote = row('a', {
      seq: 9,
      updated_at: 9_000,
      content: '<p>flour and sugar</p>',
    });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    // The canonical note holds the remote version — ONE note, no twin.
    expect(merge.tabs).toHaveLength(1);
    expect(merge.tabs[0]).toMatchObject({
      id: 'a',
      content: '<p>flour and sugar</p>',
      syncSeq: 9,
    });
    // The losing words wait in the parked record.
    expect(merge.tabs[0].conflict).toMatchObject({
      kind: 'edit',
      mine: { name: 'Groceries', content: '<p>milk and eggs</p>' },
      theirs: { content: '<p>flour and sugar</p>', updatedAt: 9_000 },
    });
    expect(merge.changed).toBe(true);
    expect(merge.conflicts).toHaveLength(1);
    expect(merge.conflicts[0]).toContain('kept for review');
  });

  it('a clean local losing an edit race is overwritten with no copy', () => {
    // Nothing was lost: the local content is the version the cloud
    // already holds. The copy would be noise.
    const local = tab('a', { syncSeq: 5, content: '<p>already pushed</p>' });
    const remote = row('a', { seq: 9, updated_at: 9_000, content: '<p>newer</p>' });

    const merge = mergeRemote([remote], payloadOf([local], []));

    expect(merge.tabs).toHaveLength(1);
    expect(merge.tabs[0].content).toBe('<p>newer</p>');
    expect(merge.conflicts).toEqual([]);
  });

  it('the note keeps its type; the record keeps the words', () => {
    const local = tab('a', { noteType: 'markdown', content: '# kept', updatedAt: 4_000 });
    const remote = row('a', { updated_at: 9_000, content: '# winner' });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs[0].noteType).toBe('markdown');
    expect(merge.tabs[0].content).toBe('# winner');
    expect(merge.tabs[0].conflict?.mine.content).toBe('# kept');
  });

  it('emptiness is read the way the wire reads it — literal tags in a Markdown note are words', () => {
    // `<i></i>` typed into a Markdown note is the user's text (it renders
    // as text). Tag-stripping read it as blank and let the race overwrite
    // it with no park. The merge now shares the wire's own emptiness
    // reading (shareContentIsEmpty): html kinds strip tags, every other
    // kind reads its text.
    const local = tab('a', { noteType: 'markdown', content: '<i></i>', updatedAt: 4_000 });
    const remote = row('a', { updated_at: 9_000, content: '# winner' });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs[0].conflict?.mine.content).toBe('<i></i>');
  });

  it('a sweeper row (delete-forever elsewhere) does not discard a dirty local’s unsynced words — they become a note', () => {
    // The note was purged for good on another device while THIS device
    // held an unpushed edit. The purge still retires the note here (the
    // retention clock ran out everywhere), but the words the other
    // device never saw are minted as a note of their own and ride the
    // next push — they used to vanish with the note.
    const sweptAt = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const local = tab('a', {
      name: 'Draft',
      syncSeq: 5,
      updatedAt: 5_000,
      content: '<p>the unsynced edit</p>',
    });
    const remote = row('a', { deleted: true, seq: 9, updated_at: sweptAt, deleted_at: sweptAt });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs).toHaveLength(1);
    expect(merge.tabs[0].id).not.toBe('a');
    expect(merge.tabs[0]).toMatchObject({
      name: 'Draft (conflicted copy)',
      content: '<p>the unsynced edit</p>',
    });
    expect(merge.mintedIds).toEqual([merge.tabs[0].id]);
    expect(merge.trashChanged).toBe(false);
  });

  it('a BLANK dirty local on a sweeper row retires quietly — nothing is minted', () => {
    const sweptAt = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const local = tab('a', { syncSeq: 5, updatedAt: 5_000, content: '' });
    const remote = row('a', { deleted: true, seq: 9, updated_at: sweptAt, deleted_at: sweptAt });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs).toEqual([]);
    expect(merge.mintedIds).toEqual([]);
  });

  it('a dirty local losing to a delete keeps its words IN THE TRASH, loses the strip', () => {
    // Deleted on the phone while this device held unpushed edits: the
    // delete still takes the note (the strip removes it), but the
    // unconfirmed words ride the trash entry — restorable, same id, for
    // the whole retention window. The pre-trash flow minted a copy note
    // for exactly these bytes; the trash IS that copy now.
    const local = tab('a', {
      name: 'Draft',
      updatedAt: 5_000,
      content: '<p>the unsynced edit</p>',
    });
    const remote = row('a', { deleted: true, updated_at: TRASHED_AT, deleted_at: TRASHED_AT });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs).toEqual([]);
    expect(merge.trashChanged).toBe(true);
    const graveEntry = merge.trashed.find((entry) => entry.id === 'a');
    expect(graveEntry).toMatchObject({
      id: 'a',
      name: 'Draft',
      content: '<p>the unsynced edit</p>',
      deletedAt: TRASHED_AT,
    });
    expect(merge.conflicts[0]).toContain('deleted on another device');
    expect(merge.conflicts[0]).toContain('trash');
  });

  it('a blank dirty local losing to a delete trashes quietly', () => {
    // Tag-stripped emptiness does not deserve a rescue toast.
    const local = tab('a', { updatedAt: 5_000, content: '<p></p>' });
    const remote = row('a', { deleted: true, updated_at: TRASHED_AT, deleted_at: TRASHED_AT });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs).toEqual([]);
    expect(merge.trashed.some((entry) => entry.id === 'a')).toBe(true);
    expect(merge.conflicts).toEqual([]);
  });

  it('the read-max race\u2019s equal-seq twin heals: clean local defers, its words park', () => {
    // Two different versions stamped with the same seq by the old racy
    // base read. A clean local is one of the twins: the remote takes the
    // canonical row, the local twin\u2019s words park. Both survive.
    const local = tab('a', { syncSeq: 4, content: '<p>mine</p>' });
    const remote = row('a', { seq: 4, content: '<p>theirs</p>' });

    const merge = mergeRemote([remote], payloadOf([local], []));

    expect(merge.tabs).toHaveLength(1);
    expect(merge.tabs[0].content).toBe('<p>theirs</p>');
    expect(merge.tabs[0].conflict?.mine.content).toBe('<p>mine</p>');
    expect(merge.conflicts).toHaveLength(1);
  });

  it('an equal-seq twin against a dirty local keeps the local, no copy', () => {
    // The dirty local edited FROM that version — it is the newer branch:
    // it keeps the note and the cycle re-pushes it.
    const local = tab('a', { syncSeq: 4, updatedAt: 12_000, content: '<p>mine, edited</p>' });
    const remote = row('a', { seq: 4, updated_at: 2_000, content: '<p>theirs</p>' });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs).toHaveLength(1);
    expect(merge.tabs[0].content).toBe('<p>mine, edited</p>');
    expect(merge.conflicts).toEqual([]);
  });

  it('both devices dirty: the loser parks, the winner takes the note', () => {
    // D2 pushed first (seq 9); D1 pulls it while holding its own unsynced
    // edit from seq 5. One note, both versions alive.
    const local = tab('a', { syncSeq: 5, updatedAt: 4_000, content: '<p>device one words</p>' });
    const remote = row('a', { seq: 9, updated_at: 9_000, content: '<p>device two words</p>' });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs).toHaveLength(1);
    expect(merge.tabs[0].content).toBe('<p>device two words</p>');
    expect(merge.tabs[0].conflict?.mine.content).toBe('<p>device one words</p>');
  });
});

// ---------------------------------------------------------------------------
// Multiplication — one parked record per note, ever. The pre-review merge
// minted a fresh "conflicted copy" tab on EVERY losing cycle, so a note
// edited while two devices held it open accumulated a strip full of
// near-identical twins, one per 30-second sync. The record keeps the
// ORIGINAL lost words (mine) and only refreshes theirs — nothing mints,
// nothing stacks names, the strip never grows.
// ---------------------------------------------------------------------------

describe('mergeRemote — conflict multiplication guard', () => {
  it('a repeated race on a note that did NOT move refreshes theirs, keeps mine — still one note', () => {
    // Cycle 1: the dirty local loses to D2's push. A record parks.
    const first = mergeRemote(
      [row('a', { seq: 9, updated_at: 9_000, content: '<p>v2 from device two</p>' })],
      payloadOf(
        [
          tab('a', {
            name: 'Plan',
            syncSeq: 5,
            updatedAt: 4_000,
            content: '<p>my words</p>',
          }),
        ],
        ['a'],
      ),
    );
    expect(first.tabs).toHaveLength(1);
    expect(first.tabs[0].conflict?.mine.content).toBe('<p>my words</p>');

    // Cycle 2: D2 pushed ANOTHER version while this note still holds the
    // row its record adopted (no typing since). The pre-review merge
    // minted a SECOND copy here — and a third on the next cycle. The
    // record keeps the ORIGINAL lost words and only refreshes theirs.
    const second = mergeRemote(
      [row('a', { seq: 11, updated_at: 11_000, content: '<p>v3 from device two</p>' })],
      payloadOf(
        [
          tab('a', {
            name: 'Plan',
            syncSeq: 9,
            updatedAt: 10_000,
            content: '<p>v2 from device two</p>',
            conflict: first.tabs[0].conflict,
          }),
        ],
        ['a'],
      ),
    );

    expect(second.tabs).toHaveLength(1); // still one note
    expect(second.mintedIds).toEqual([]);
    expect(second.tabs[0].conflict?.mine.content).toBe('<p>my words</p>'); // ORIGINAL words
    expect(second.tabs[0].conflict?.theirs.content).toBe('<p>v3 from device two</p>');
  });

  it('a re-park after the user typed keeps the NEWER words in the record and the earlier ones as a note', () => {
    // Cycle 1: the dirty local loses to D2's push. A record parks.
    const first = mergeRemote(
      [row('a', { seq: 9, updated_at: 9_000, content: '<p>v2 from device two</p>' })],
      payloadOf(
        [
          tab('a', {
            name: 'Plan',
            noteType: 'rich',
            syncSeq: 5,
            updatedAt: 4_000,
            content: '<p>my words</p>',
          }),
        ],
        ['a'],
      ),
    );
    expect(first.tabs[0].conflict?.mine.content).toBe('<p>my words</p>');

    // Cycle 2: the user kept typing on the adopted version while D2
    // pushed ANOTHER version. The note moved past the row its record
    // adopted, so the words typed SINCE are the ones this park is about
    // to lose: they take the record, and the original words — which the
    // new record would otherwise drop — become a note of their own
    // instead of vanishing from every device.
    const second = mergeRemote(
      [row('a', { seq: 11, updated_at: 11_000, content: '<p>v3 from device two</p>' })],
      payloadOf(
        [
          tab('a', {
            name: 'Plan',
            noteType: 'rich',
            syncSeq: 9,
            updatedAt: 10_000,
            content: '<p>my words, still typing</p>',
            conflict: first.tabs[0].conflict,
          }),
        ],
        ['a'],
      ),
    );

    expect(second.tabs).toHaveLength(2);
    const note = second.tabs.find((entry) => entry.id === 'a')!;
    expect(note.content).toBe('<p>v3 from device two</p>');
    expect(note.conflict?.mine.content).toBe('<p>my words, still typing</p>');
    expect(note.conflict?.theirs.content).toBe('<p>v3 from device two</p>');
    const copy = second.tabs.find((entry) => entry.id !== 'a')!;
    expect(second.mintedIds).toEqual([copy.id]);
    expect(copy.content).toBe('<p>my words</p>');
    expect(copy.name).toBe('Plan (conflicted copy)');
    expect(copy.noteType).toBe('rich');
    expect(copy.conflict).toBeUndefined();
    expect(copy.syncSeq).toBeUndefined(); // a new note: the cloud never saw it
  });

  it('an identical repeated race is a no-op — the record does not churn', () => {
    const first = mergeRemote(
      [row('a', { seq: 9, updated_at: 9_000, content: '<p>remote</p>' })],
      payloadOf([tab('a', { syncSeq: 5, updatedAt: 4_000, content: '<p>mine</p>' })], ['a']),
    );
    const parked = first.tabs[0].conflict!;

    // Same losing words and the same row again (the capture raced the
    // persist, the pull redelivered): the record's bytes must not move.
    const second = mergeRemote(
      [row('a', { seq: 9, updated_at: 9_000, content: '<p>remote</p>' })],
      payloadOf(
        [
          tab('a', {
            syncSeq: 9,
            updatedAt: 4_000,
            content: '<p>remote</p>',
            conflict: parked,
          }),
        ],
        ['a'],
      ),
    );

    // mine outlived the adoption — the original words are still parked.
    expect(second.tabs[0].conflict?.mine.content).toBe('<p>mine</p>');
    expect(second.tabs[0].conflict?.theirs.content).toBe('<p>remote</p>');
  });

  it('the read-max twin arriving twice parks once, then refreshes', () => {
    // The pre-fix server could stamp two different versions with the same
    // seq; the pull can redeliver the row when the cursor never advanced
    // past it (a crash between merge and cursor store, or a seq-0 row —
    // those are re-delivered unconditionally).
    const local = tab('a', { syncSeq: 4, content: '<p>mine</p>' });
    const first = mergeRemote(
      [row('a', { seq: 4, content: '<p>theirs</p>' })],
      payloadOf([local], []),
    );
    expect(first.tabs).toHaveLength(1);
    expect(first.tabs[0].conflict?.mine.content).toBe('<p>mine</p>');

    // The row is redelivered with a DIFFERENT same-seq twin (the other
    // racing write finally observed): theirs moves, mine does not.
    const second = mergeRemote(
      [row('a', { seq: 4, content: '<p>the third version</p>' })],
      payloadOf(
        [
          tab('a', {
            syncSeq: 4,
            content: '<p>theirs</p>',
            conflict: first.tabs[0].conflict,
          }),
        ],
        [],
      ),
    );

    expect(second.tabs).toHaveLength(1);
    expect(second.tabs[0].content).toBe('<p>the third version</p>');
    expect(second.tabs[0].conflict?.mine.content).toBe('<p>mine</p>');
  });

  it('a legacy conflicted-copy tab losing its own race parks on itself — no nesting, no mint', () => {
    // A "X — conflicted copy" tab from a pre-review build is just a note
    // now: when it loses its own edit race, ITS words park on IT. No new
    // tab, no lineage chaining, no "— conflicted copy — conflicted copy".
    const copy = tab('branch', {
      name: 'Recipe — conflicted copy',
      content: '<p>branch words</p>',
    });
    const remote = row('branch', { seq: 20, updated_at: 9_000, content: '<p>winner</p>' });

    const merge = mergeRemote([remote], payloadOf([copy], ['branch']));

    const loser = merge.tabs.find((entry) => entry.id === 'branch');
    expect(loser?.content).toBe('<p>winner</p>');
    expect(loser?.conflict?.mine.content).toBe('<p>branch words</p>');
    expect(merge.tabs).toHaveLength(1);
  });

  it('a base note with a legacy branch tab still parks its own words', () => {
    // The branch tab is irrelevant to the base's race: the base's words
    // park on the base, one record, nothing duplicated.
    const base = tab('a', { name: 'Plan', syncSeq: 5, content: '<p>the words</p>' });
    const branch = tab('branch', {
      name: 'Plan — conflicted copy',
      content: '<p>the words</p>',
    });
    const remote = row('a', { seq: 9, updated_at: 9_000, content: '<p>remote words</p>' });

    const merge = mergeRemote([remote], payloadOf([base, branch], ['a']));

    expect(merge.tabs).toHaveLength(2); // the base and the untouched branch
    expect(merge.tabs.find((entry) => entry.id === 'a')?.conflict?.mine.content).toBe(
      '<p>the words</p>',
    );
  });
});

describe('mergeRemote — a no-op republication of the last synced version', () => {
  // Another device's position drift re-pushed the version it held — the
  // same bytes, a fresh seq. Before the lineage rule, a seq bump alone
  // never mattered; with base_seq on the wire it can refuse a real edit
  // (built on that very version), and the merge then treated the row as a
  // newer version, parked the edit and adopted the stale bytes. A row that
  // re-publishes the local's own syncBase carries NOTHING new: the edit
  // keeps, the seq stamps.

  it('a dirty edit survives a re-published base — no park, no adoption, the seq stamps', () => {
    const local = tab('a', {
      syncSeq: 5,
      syncBase: { content: '<p>base</p>', name: null },
      content: '<p>base and mine</p>',
      updatedAt: 9_000,
    });
    const remote = row('a', { seq: 6, updated_at: 8_000, content: '<p>base</p>' });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs[0].content).toBe('<p>base and mine</p>'); // the edit keeps
    expect(merge.tabs[0].conflict).toBeUndefined(); // never a park
    expect(merge.tabs[0].syncSeq).toBe(6); // level with the server's row
  });

  it('a CLEAN local meeting its own version re-published stamps the seq — the lineage never lags', () => {
    // The row is byte-identical to what the local holds; the old keeps-path
    // left the tab's seq at 5 while the server's row said 6, so the next
    // edit from this device carried a base_seq below a seq that changed
    // nothing — and was refused as built-from-stale.
    const local = tab('a', {
      syncSeq: 5,
      syncBase: { content: '<p>base</p>', name: null },
      content: '<p>base</p>',
    });
    const remote = row('a', { seq: 6, updated_at: 8_000, content: '<p>base</p>' });

    const merge = mergeRemote([remote], payloadOf([local], []));

    expect(merge.tabs[0].content).toBe('<p>base</p>');
    expect(merge.tabs[0].syncSeq).toBe(6);
    expect(merge.changed).toBe(true);
  });

  it('a row with NEW bytes still arbitrates exactly as before', () => {
    const local = tab('a', {
      syncSeq: 5,
      syncBase: { content: '<p>base</p>', name: null },
      content: '<p>base</p>',
    });
    const remote = row('a', { seq: 6, updated_at: 8_000, content: '<p>new words</p>' });

    const merge = mergeRemote([remote], payloadOf([local], []));

    expect(merge.tabs[0].content).toBe('<p>new words</p>'); // the real edit lands
    expect(merge.tabs[0].syncSeq).toBe(6);
  });
});

describe('mergeRemote — own echoes', () => {
  // The push response never says which seq the server stamped, so the
  // next pull delivers the device's OWN write back with a fresh seq.
  // Without echo recognition that echo outranked the typing that followed
  // it — every burst that crossed a sync cycle minted a conflicted copy
  // of words the same device had written seconds earlier.

  it('the echo of our own push never outranks typing that followed it', () => {
    // The tab synced at seq 5, the device pushed '<p>typed more</p>' at
    // t=3_000, and the user kept typing (dirty, t=4_000). The pull hands
    // the pushed row back stamped seq 6.
    const local = tab('a', {
      syncSeq: 5,
      updatedAt: 4_000,
      content: '<p>typed even more</p>',
    });
    const echo = row('a', {
      seq: 6,
      updated_at: 3_000,
      content: '<p>typed more</p>',
    });

    const merge = mergeRemote([echo], payloadOf([local]), {
      ownEchoes: new Map([['a', { content: '<p>typed more</p>', updatedAt: 3_000 }]]),
    });

    // The typist's words stay in the note — no revert, no rescue copy.
    expect(merge.tabs).toHaveLength(1);
    expect(merge.tabs[0].content).toBe('<p>typed even more</p>');
    expect(merge.tabs[0].updatedAt).toBe(4_000);
    expect(merge.conflicts).toEqual([]);
    // The lineage advances: the tab is now based on the version at seq 6,
    // so the NEXT echo arbitrates against a meaningful number.
    expect(merge.tabs[0].syncSeq).toBe(6);
    expect(merge.changed).toBe(true);
  });

  it('an echo whose content matches adopts cleanly and stamps the seq', () => {
    // Typing paused before the pull: the pulled row is byte-identical to
    // what was pushed. Adoption — the seq gained, nothing else moved.
    const local = tab('a', {
      syncSeq: 5,
      updatedAt: 3_000,
      content: '<p>paused words</p>',
    });
    const echo = row('a', {
      seq: 6,
      updated_at: 3_000,
      content: '<p>paused words</p>',
    });

    const merge = mergeRemote([echo], payloadOf([local], []), {
      ownEchoes: new Map([['a', { content: '<p>paused words</p>', updatedAt: 3_000 }]]),
    });

    expect(merge.tabs[0].content).toBe('<p>paused words</p>');
    expect(merge.tabs[0].syncSeq).toBe(6);
    expect(merge.conflicts).toEqual([]);
  });

  it('an echo still stamps the seq on a tab that never had one', () => {
    // The rollout path: a locally-created note pushed before any pull
    // gave it a seq. The echo is its first sight of its own row.
    const local = tab('a', {
      updatedAt: 5_000,
      content: '<p>kept typing</p>',
    });
    const echo = row('a', {
      seq: 6,
      updated_at: 3_000,
      content: '<p>pushed words</p>',
    });

    const merge = mergeRemote([echo], payloadOf([local]), {
      ownEchoes: new Map([['a', { content: '<p>pushed words</p>', updatedAt: 3_000 }]]),
    });

    expect(merge.tabs[0].content).toBe('<p>kept typing</p>');
    expect(merge.tabs[0].syncSeq).toBe(6);
    expect(merge.conflicts).toEqual([]);
  });

  it('another device\u2019s write still outranks dirty typing \u2014 both versions kept', () => {
    // Same local state as the first test, but the row is NOT this
    // device's push: no echo fingerprint matches. A genuine diverge —
    // the words park for review.
    const local = tab('a', {
      syncSeq: 5,
      updatedAt: 4_000,
      content: '<p>typed even more</p>',
    });
    const remote = row('a', {
      seq: 6,
      updated_at: 3_500,
      content: '<p>from the other device</p>',
    });

    const merge = mergeRemote([remote], payloadOf([local]));

    expect(merge.conflicts).toHaveLength(1);
    const survivor = merge.tabs.find((entry) => entry.id === 'a');
    expect(survivor?.content).toBe('<p>from the other device</p>');
    expect(survivor?.conflict?.mine.content).toBe('<p>typed even more</p>');
  });

  it('a row an echo does not recognize arbitrates as before', () => {
    // The fingerprint covers (content, updated_at): another device's row
    // with different bytes or a different stamp never masquerades as ours.
    const local = tab('a', { syncSeq: 5, updatedAt: 4_000, content: '<p>typed</p>' });
    const echo = row('a', {
      seq: 6,
      updated_at: 3_000,
      content: '<p>typed more</p>',
    });

    // The map's fingerprint disagrees on content — not our echo.
    const merge = mergeRemote([echo], payloadOf([local]), {
      ownEchoes: new Map([['a', { content: '<p>something else</p>', updatedAt: 3_000 }]]),
    });

    // The clean-ish arbitration: seq 6 beats syncSeq 5, the local is
    // dirty, so both versions are kept.
    expect(merge.conflicts).toHaveLength(1);
    expect(merge.tabs.find((entry) => entry.id === 'a')?.content).toBe('<p>typed more</p>');
  });
});

describe('mergeRemote — closed tabs stay closed', () => {
  // The story the user told: closing an empty tab and watching it reopen.
  // A closed tab leaves a tombstone behind until the cloud confirms the
  // delete; while that tombstone is pending, a LIVE row for the same id
  // is a stale re-publish (another window re-pushing pre-close bytes —
  // the shared-cursor blind spot, a position-drift diff) unless it is
  // genuinely newer than the close. The merge used to take ANY live row
  // for a missing tab wholesale — the closed note rejoined the strip, the
  // cycle's step 3 re-published it, and the close never stuck.

  it('a live row for a pending tombstone does not reopen the closed tab', () => {
    // Closed here at t=5_000 (the tombstone); the row carries the note's
    // pre-close edit time t=2_000 — a re-publish of old bytes.
    const merge = mergeRemote(
      [row('a', { seq: 7, updated_at: 2_000, content: '<p>old bytes</p>' })],
      payloadOf([], [], [grave('a', 5_000)]),
    );

    expect(merge.tabs.map((entry) => entry.id)).not.toContain('a');
    expect(merge.changed).toBe(false);
    expect(merge.conflicts).toEqual([]);
  });

  it('a tie goes to the delete — an equal-clock live row stays closed', () => {
    const merge = mergeRemote(
      [row('a', { seq: 7, updated_at: 5_000 })],
      payloadOf([], [], [grave('a', 5_000)]),
    );

    expect(merge.tabs.map((entry) => entry.id)).not.toContain('a');
  });

  it('a row genuinely newer than the close reopens the note — an edit beats the delete', () => {
    // Closed here at t=5_000; another device EDITED the note at t=9_000
    // after seeing words worth keeping. The delete may not bury the edit
    // (the mirror of "a delete may not bury a newer local edit").
    const merge = mergeRemote(
      [row('a', { seq: 7, updated_at: 9_000, content: '<p>edited after the close</p>' })],
      payloadOf([], [], [grave('a', 5_000)]),
    );

    expect(merge.tabs.map((entry) => entry.id)).toContain('a');
    expect(merge.tabs.find((entry) => entry.id === 'a')?.content).toBe(
      '<p>edited after the close</p>',
    );
  });

  it('our own echo never reopens a tab the model no longer holds', () => {
    // The tab left the model after we pushed it — closed here, or deleted
    // by an earlier row of this very pull. Our own bytes coming home are
    // never a reason to reopen a note we no longer have.
    const echo = row('a', { seq: 6, updated_at: 3_000, content: '<p>pushed words</p>' });

    const merge = mergeRemote([echo], payloadOf([]), {
      ownEchoes: new Map([['a', { content: '<p>pushed words</p>', updatedAt: 3_000 }]]),
    });

    expect(merge.tabs.map((entry) => entry.id)).not.toContain('a');
    expect(merge.changed).toBe(false);
  });

  it('a tombstone followed by our own live echo in one pull stays deleted', () => {
    // The flap engine: another window closed the note (tombstone, seq 5)
    // while THIS device re-published it in the same cycle (live echo,
    // seq 6 — a position-drift push carrying pre-close bytes). The pull
    // delivers both, in seq order. The delete must survive our own echo.
    const local = tab('a', { syncSeq: 4, updatedAt: 2_000, content: '<p>old bytes</p>' });
    const tombstoneRow = row('a', {
      seq: 5,
      deleted: true,
      updated_at: TRASHED_AT,
      deleted_at: TRASHED_AT,
    });
    const echoRow = row('a', { seq: 6, updated_at: 2_000, content: '<p>old bytes</p>' });

    const merge = mergeRemote([tombstoneRow, echoRow], payloadOf([local], []), {
      ownEchoes: new Map([['a', { content: '<p>old bytes</p>', updatedAt: 2_000 }]]),
    });

    expect(merge.tabs.map((entry) => entry.id)).not.toContain('a');
    expect(merge.conflicts).toEqual([]);
  });

  it('a note the cloud still holds and this device never closed still joins', () => {
    // The guard is about CLOSED notes: a row with no tombstone behind it
    // is a note this device simply does not have yet — it joins the strip
    // exactly as before.
    const merge = mergeRemote(
      [row('b', { seq: 7, updated_at: 2_000 })],
      payloadOf([tab('a')], [], [grave('z', 9_000)]),
    );

    // The convergence sort places the remotely-ordered 'b' ahead of the
    // cloud-unknown 'a' — order is not the point here, membership is.
    expect(merge.tabs.map((entry) => entry.id).sort()).toEqual(['a', 'b']);
  });
});

describe('mergeRemote — the untouched legacy welcome seed', () => {
  // Every fresh browser USED to boot with the prose welcome note as its
  // only tab. Signing in from that browser uploaded it, so a populated
  // account gained a byte-identical "Welcome!" twin per device — each
  // twin its own note id, which broke note-id-keyed behavior (the share
  // panel's one-active-link-per-note match, for one). The merge drops
  // the pristine seed when the pull proves the account is alive — the
  // legacy prose flavor, recognized by its bytes (the blank flavor has
  // its own describe below).
  const seed = (id: string): StoredNoteTab => tab(id, { content: LEGACY_WELCOME_HTML });
  const otherNote = row('real', { content: '<p>years of real notes</p>' });

  it('a pristine seed is dropped when the pull delivers a live account', () => {
    const merge = mergeRemote([otherNote], payloadOf([seed('fresh-boot')]));

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['real']);
    expect(merge.droppedSeedIds).toEqual(['fresh-boot']);
    expect(merge.changed).toBe(true);
  });

  it('the seed survives an account with only tombstones — nothing live to trust yet', () => {
    // A wiped-everywhere account must still adopt its first device's
    // seed: the pull delivering no live rows means the seed is the only
    // copy of the note that exists.
    const merge = mergeRemote(
      [row('gone', { deleted: true, updated_at: 3_000 })],
      payloadOf([seed('fresh-boot')]),
    );

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['fresh-boot']);
    expect(merge.droppedSeedIds).toEqual([]);
    expect(merge.changed).toBe(false);
  });

  it("the seed survives when the pull delivered it — it is the account's own note", () => {
    // The first device uploaded its seed; on the next cycle the seed
    // comes back as a row. Same id: the normal matched path, not a twin.
    const mine = row('fresh-boot', { content: LEGACY_WELCOME_HTML });

    const merge = mergeRemote([mine, otherNote], payloadOf([seed('fresh-boot')], []));

    expect(merge.tabs.map((entry) => entry.id)).toContain('fresh-boot');
    expect(merge.droppedSeedIds).toEqual([]);
  });

  it('an edited seed is a real note and always stays', () => {
    const edited = tab('fresh-boot', {
      content: `${LEGACY_WELCOME_HTML}\n\nmy own additions now`,
    });

    const merge = mergeRemote([otherNote], payloadOf([edited]));

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['fresh-boot', 'real']);
    expect(merge.droppedSeedIds).toEqual([]);
  });

  it('a renamed seed is a real note and always stays', () => {
    const renamed = tab('fresh-boot', { content: LEGACY_WELCOME_HTML, name: 'Readme' });

    const merge = mergeRemote([otherNote], payloadOf([renamed]));

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['fresh-boot', 'real']);
    expect(merge.droppedSeedIds).toEqual([]);
  });

  it('a seed switched to another note type is a real note and always stays', () => {
    const switched = tab('fresh-boot', { content: LEGACY_WELCOME_HTML, noteType: 'markdown' });

    const merge = mergeRemote([otherNote], payloadOf([switched]));

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['fresh-boot', 'real']);
    expect(merge.droppedSeedIds).toEqual([]);
  });
});

describe('mergeRemote — the blank boot seed', () => {
  // The welcome prose left: fresh installs boot on a BLANK page now (the
  // same mint, no bytes). The seed-twin drop recognizes both flavors —
  // the legacy prose by its bytes, the blank page by its shape — and a
  // dirty blank note is never boilerplate: a note the user added but
  // never typed into still rides its pending push.
  const blank = (id: string): StoredNoteTab => tab(id, { content: '' });
  const otherNote = row('real', { content: '<p>years of real notes</p>' });

  it('a pristine blank seed is dropped when the pull delivers a live account', () => {
    const merge = mergeRemote([otherNote], payloadOf([blank('fresh-boot')], []));

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['real']);
    expect(merge.droppedSeedIds).toEqual(['fresh-boot']);
    expect(merge.changed).toBe(true);
  });

  it('a dirty blank seed is a real note and stays — its push is pending', () => {
    // The blank page a user just added (addTab, not a keystroke yet) is
    // indistinguishable from the boot seed by bytes alone — the dirty
    // set is what separates boilerplate from a note in flight.
    const merge = mergeRemote([otherNote], payloadOf([blank('fresh-boot')], ['fresh-boot']));

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['fresh-boot', 'real']);
    expect(merge.droppedSeedIds).toEqual([]);
  });

  it('a renamed blank note is a real note and always stays', () => {
    const renamed = tab('fresh-boot', { content: '', name: 'Scratch' });

    // Clean device, so the remote ordering wins (real first).
    const merge = mergeRemote([otherNote], payloadOf([renamed], []));

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['real', 'fresh-boot']);
    expect(merge.droppedSeedIds).toEqual([]);
  });

  it('a blank seed switched to another note type is a real note and always stays', () => {
    const switched = tab('fresh-boot', { content: '', noteType: 'markdown' });

    const merge = mergeRemote([otherNote], payloadOf([switched], []));

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['real', 'fresh-boot']);
    expect(merge.droppedSeedIds).toEqual([]);
  });

  it('the blank seed survives an account with only tombstones', () => {
    // Same rule as the legacy flavor: a wiped-everywhere account must
    // still adopt its first device's seed — the pull delivering no live
    // rows means the seed is the only copy of the note that exists.
    const merge = mergeRemote(
      [row('gone', { deleted: true, updated_at: 3_000 })],
      payloadOf([blank('fresh-boot')], []),
    );

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['fresh-boot']);
    expect(merge.droppedSeedIds).toEqual([]);
    expect(merge.changed).toBe(false);
  });
});

describe('mergeRemote — a trash row meeting a grave this device already holds', () => {
  // The device that deleted first keeps a grave with the words IT had.
  // The other device edited the note offline before it saw the delete, so
  // its trash row carries newer words — and its clock may run BEHIND this
  // device's. The old rule refreshed a grave only when the incoming row's
  // client clock was newer, so the newer words stayed on one device and a
  // restore here brought back the stale ones. The server sequence is the
  // order that cannot be skewed: a higher sequence is a newer row.
  // Realistic stamps: the sweep retires anything older than 30 days on
  // sight, so epoch-ms values near zero would read as sweepers.
  const NOW = Date.now();
  const localGrave = (overrides: Partial<TabsSyncPayload['trashed'][number]> = {}) => ({
    ...grave('a', NOW - 5_000),
    name: 'Plan',
    content: '<p>the words it had here</p>',
    updatedAt: NOW - 5_000,
    syncSeq: 5,
    ...overrides,
  });

  it('a trash row with a higher sequence brings its words, whatever its clock says', () => {
    const merge = mergeRemote(
      [
        row('a', {
          deleted: true,
          deleted_at: NOW - 1_500,
          updated_at: NOW - 60_000, // the other device's clock runs behind
          seq: 9,
          name: 'Plan, renamed there',
          content: '<p>typed offline there</p>',
        }),
      ],
      payloadOf([], [], [localGrave()]),
    );

    expect(merge.trashChanged).toBe(true);
    expect(merge.trashed).toEqual([
      expect.objectContaining({
        id: 'a',
        name: 'Plan, renamed there',
        content: '<p>typed offline there</p>',
        syncSeq: 9,
        updatedAt: NOW - 60_000,
        deletedAt: NOW - 1_500,
      }),
    ]);
  });

  it('an older trash row never rewrites the grave — not even on a faster clock', () => {
    const merge = mergeRemote(
      [
        row('a', {
          deleted: true,
          deleted_at: NOW - 2_000,
          updated_at: NOW + 99_999,
          seq: 3,
          content: '<p>older words</p>',
        }),
      ],
      payloadOf([], [], [localGrave()]),
    );

    expect(merge.trashed).toEqual([localGrave()]);
    expect(merge.trashChanged).toBe(false);
  });

  it("a pre-trash tombstone refreshes the stamp and keeps the grave's words", () => {
    // No deleted_at: a tombstone from before trash existed carries no bytes
    // — it can only tell us when, never what.
    const merge = mergeRemote(
      [row('a', { deleted: true, updated_at: NOW - 1_200, seq: 8, content: '' })],
      payloadOf([], [], [localGrave()]),
    );

    expect(merge.trashed).toEqual([
      expect.objectContaining({
        id: 'a',
        content: '<p>the words it had here</p>',
        name: 'Plan',
        syncSeq: 8,
        updatedAt: NOW - 1_200,
      }),
    ]);
  });
});

describe('mergeRemote — the seed drop under incremental (v2) pulls', () => {
  // The seed-twin drop was written against full pulls, where "the pull did
  // not deliver this note" meant "the account does not hold it". A v2 pull
  // delivers only the rows that changed past the window's cursor — an
  // untouched note is simply absent from `rows`. Reading that absence as
  // "boilerplate" deleted the user's own blank notes on any cycle that
  // happened to deliver some OTHER note, and the server still held them,
  // so the next full pull brought them back: the "untitled notes messing
  // up during sync" report. The pull's full live ORDER (unchanged rows
  // included) is the honest "what does the account hold" — the drop reads
  // it, and only a seed the account does not hold is boilerplate.
  const blank = (id: string): StoredNoteTab => tab(id, { content: '' });
  const otherNote = row('real', { content: '<p>years of real notes</p>' });

  it('a clean blank note the account holds survives a pull that did not deliver it', () => {
    const merge = mergeRemote([otherNote], payloadOf([blank('mine')], []), {
      order: ['mine', 'real'],
    });

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['mine', 'real']);
    expect(merge.droppedSeedIds).toEqual([]);
    // Nothing about the note changed; only the arriving row did.
    expect(merge.changed).toBe(true);
  });

  it('the held blank note is not dropped when the pull delivered nothing live at all', () => {
    // A pull of tombstones only: the account's live order is still the
    // truth about what it holds.
    const merge = mergeRemote(
      [row('gone', { deleted: true, updated_at: 3_000 })],
      payloadOf([blank('mine')], []),
      { order: ['mine'] },
    );

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['mine']);
    expect(merge.droppedSeedIds).toEqual([]);
  });

  it('a blank note absent from the live order is still boilerplate under v2', () => {
    // The fresh install's boot seed meeting a populated account: the order
    // names every live note the account holds, and this id is not one of
    // them — the one shape the drop was written for.
    const merge = mergeRemote([otherNote], payloadOf([blank('fresh-boot')], []), {
      order: ['real'],
    });

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['real']);
    expect(merge.droppedSeedIds).toEqual(['fresh-boot']);
  });

  it('a seed the pull delivered stays even when the order omits it', () => {
    // Defensive: a server whose order array lags its rows (or an empty
    // order on a live account) must not cost a note the rows just
    // delivered — the delivered set counts as held too.
    const mine = row('mine', { content: '' });
    const merge = mergeRemote([mine, otherNote], payloadOf([blank('mine')], []), {
      order: ['real'],
    });

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['real', 'mine']);
    expect(merge.droppedSeedIds).toEqual([]);
  });

  it('the legacy prose seed reads the same order rule', () => {
    const legacy = tab('held', { content: LEGACY_WELCOME_HTML });

    const kept = mergeRemote([otherNote], payloadOf([legacy], []), { order: ['held', 'real'] });
    expect(kept.droppedSeedIds).toEqual([]);

    const dropped = mergeRemote([otherNote], payloadOf([legacy], []), { order: ['real'] });
    expect(dropped.droppedSeedIds).toEqual(['held']);
  });

  it('a renamed blank note never enters the drop court', () => {
    const renamed = tab('mine', { content: '', name: 'Scratch' });
    const merge = mergeRemote([otherNote], payloadOf([renamed], []), { order: ['real'] });

    expect(merge.tabs.map((entry) => entry.id)).toEqual(['real', 'mine']);
    expect(merge.droppedSeedIds).toEqual([]);
  });
});

describe('mergeRemote — the base pin for a note the pull re-delivers unchanged', () => {
  it('an identical row pins the base on a stamped local that had none', () => {
    const local = tab('a', { syncSeq: 5, updatedAt: 2_000, content: '<p>same words</p>' });
    const remote = row('a', { seq: 5, updated_at: 2_000, content: '<p>same words</p>' });

    const merge = mergeRemote([remote], payloadOf([local], []));

    expect(merge.tabs[0].content).toBe('<p>same words</p>');
    expect(merge.tabs[0].syncBase).toEqual({ content: '<p>same words</p>', name: null });
    expect(merge.changed).toBe(true);
  });

  it('a dirty local is never pinned from the row — its bytes are not the agreed version', () => {
    const local = tab('a', { syncSeq: 5, updatedAt: 2_000, content: '<p>my edit</p>' });
    const remote = row('a', { seq: 5, updated_at: 1_000, content: '<p>my edit</p>' });

    const merge = mergeRemote([remote], payloadOf([local], ['a']));

    expect(merge.tabs[0].syncBase).toBeUndefined();
    expect(merge.changed).toBe(false);
  });
});
