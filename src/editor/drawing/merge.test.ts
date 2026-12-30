import { describe, expect, it } from 'vitest';
import { mergeDrawingAppState, mergeDrawingScenes, mergeDrawingVersions } from './merge';
import {
  DRAWING_SCENE_VERSION,
  emptyDrawingScene,
  parseDrawingScene,
  serializeDrawingScene,
  type DrawingPersistedAppState,
  type DrawingScene,
  type DrawingSceneElement,
} from './scene';
import { mergeNoteVersions, type NoteVersion } from '../../merge/notes';

// The scene merge decides what survives when one drawing changed on two
// devices. These tests pin its contract: union by id, the vendor's own
// version arbitration for a doubly-edited element, deletes that respect
// edits, per-key preferences, and above all DETERMINISM — every device
// must compute the same scene from the same three inputs, or the merge
// manufactures the conflict it exists to prevent.

const el = (id: string, overrides: Partial<DrawingSceneElement> = {}): DrawingSceneElement => ({
  id,
  type: 'rectangle',
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  version: 1,
  versionNonce: 1,
  updated: 1_000,
  index: `a${id}`,
  isDeleted: false,
  ...overrides,
});

const sceneOf = (
  elements: DrawingSceneElement[],
  appState: DrawingPersistedAppState = {},
  savedAt = 1_000,
): DrawingScene => ({ version: DRAWING_SCENE_VERSION, savedAt, elements, appState });

/** The base stroke every union test starts from — indexed first. */
const A = el('a', { index: 'a0' });

const contentOf = (
  elements: DrawingSceneElement[],
  appState: DrawingPersistedAppState = {},
): string => serializeDrawingScene(sceneOf(elements, appState));

const idsOf = (scene: DrawingScene): string[] =>
  scene.elements.map((element) => String(element.id));

const version = (
  content: string,
  name: string | null = null,
  noteType: NoteVersion['noteType'] = 'drawing',
): NoteVersion => ({ name, content, noteType });

describe('mergeDrawingScenes — elements', () => {
  it('unions strokes drawn on different devices', () => {
    const merged = mergeDrawingScenes(
      sceneOf([A]),
      sceneOf([A, el('b', { index: 'a1' })]),
      sceneOf([A, el('c', { index: 'a2' })]),
    );
    expect(idsOf(merged)).toEqual(['a', 'b', 'c']);
  });

  it('the side that edited an element wins it', () => {
    const moved = el('a', { x: 40, version: 2, versionNonce: 7 });
    expect(
      mergeDrawingScenes(sceneOf([el('a')]), sceneOf([moved]), sceneOf([el('a')])).elements,
    ).toEqual([moved]);
    expect(
      mergeDrawingScenes(sceneOf([el('a')]), sceneOf([el('a')]), sceneOf([moved])).elements,
    ).toEqual([moved]);
  });

  it('both edited one element: the higher version wins', () => {
    const here = el('a', { x: 10, version: 5, versionNonce: 1 });
    const there = el('a', { x: 20, version: 3, versionNonce: 2 });
    expect(
      mergeDrawingScenes(sceneOf([el('a')]), sceneOf([here]), sceneOf([there])).elements,
    ).toEqual([here]);
    // Symmetric: the same answer from the other device's seat.
    expect(
      mergeDrawingScenes(sceneOf([el('a')]), sceneOf([there]), sceneOf([here])).elements,
    ).toEqual([here]);
  });

  it('equal versions with different nonces are divergent edits: the higher nonce wins', () => {
    const here = el('a', { x: 10, version: 2, versionNonce: 9 });
    const there = el('a', { x: 20, version: 2, versionNonce: 4 });
    const forward = mergeDrawingScenes(sceneOf([el('a')]), sceneOf([here]), sceneOf([there]));
    const backward = mergeDrawingScenes(sceneOf([el('a')]), sceneOf([there]), sceneOf([here]));
    expect(forward.elements).toEqual([here]);
    expect(backward.elements).toEqual([here]);
  });

  it('equal versions and nonces with different bytes: the larger serialization wins, on both seats', () => {
    const here = el('a', { x: 10, version: 2, versionNonce: 1 });
    const there = el('a', { x: 20, version: 2, versionNonce: 1 });
    const forward = mergeDrawingScenes(sceneOf([el('a')]), sceneOf([here]), sceneOf([there]));
    const backward = mergeDrawingScenes(sceneOf([el('a')]), sceneOf([there]), sceneOf([here]));
    expect(forward.elements).toEqual(backward.elements);
    expect([here, there]).toContainEqual(forward.elements[0]);
  });

  it('a delete of an element the other side left alone wins', () => {
    const merged = mergeDrawingScenes(
      sceneOf([el('a'), el('b')]),
      sceneOf([el('a')]), // deleted b here
      sceneOf([el('a'), el('b')]), // untouched there
    );
    expect(idsOf(merged)).toEqual(['a']);
  });

  it('an edit survives the other side deleting the element', () => {
    const moved = el('a', { x: 90, version: 2, versionNonce: 3 });
    const hereDeleted = mergeDrawingScenes(sceneOf([el('a')]), sceneOf([]), sceneOf([moved]));
    const thereDeleted = mergeDrawingScenes(sceneOf([el('a')]), sceneOf([moved]), sceneOf([]));
    expect(hereDeleted.elements).toEqual([moved]);
    expect(thereDeleted.elements).toEqual([moved]);
  });

  it('a volatile-only change is not an edit — the delete still wins', () => {
    // The vendor bumps version/nonce/updated on in-place repairs (index
    // synchronization on load); an element whose visible content equals
    // the base was not edited, so the other side's delete stands.
    const bumped = el('a', { version: 4, versionNonce: 99, updated: 5_000 });
    const merged = mergeDrawingScenes(sceneOf([el('a')]), sceneOf([bumped]), sceneOf([]));
    expect(idsOf(merged)).toEqual([]);
  });

  it('deleted everywhere is gone', () => {
    const merged = mergeDrawingScenes(sceneOf([el('a'), el('b')]), sceneOf([]), sceneOf([]));
    expect(idsOf(merged)).toEqual([]);
  });

  it('the result is ordered by fractional index, then id', () => {
    const merged = mergeDrawingScenes(
      sceneOf([]),
      sceneOf([el('z', { index: 'b1' }), el('m', { index: 'a5' })]),
      sceneOf([el('k', { index: 'a1' }), el('n', { index: null })]),
    );
    expect(idsOf(merged)).toEqual(['k', 'm', 'z', 'n']);
  });

  it('savedAt is the newest stamp any side carried — never the clock', () => {
    const merged = mergeDrawingScenes(
      sceneOf([el('a')], {}, 10),
      sceneOf([el('a')], {}, 5_000),
      sceneOf([el('a')], {}, 20),
    );
    expect(merged.savedAt).toBe(5_000);
  });

  it('is idempotent: merging the merge with itself changes nothing', () => {
    const base = sceneOf([el('a')]);
    const here = sceneOf([el('a'), el('b', { index: 'a1' })]);
    const there = sceneOf([el('a', { x: 5, version: 2 }), el('c', { index: 'a2' })]);
    const once = mergeDrawingScenes(base, here, there);
    const twice = mergeDrawingScenes(base, once, once);
    expect(serializeDrawingScene(twice)).toBe(serializeDrawingScene(once));
    expect(serializeDrawingScene(mergeDrawingScenes(once, once, once))).toBe(
      serializeDrawingScene(once),
    );
  });
});

describe('mergeDrawingScenes — indices the vendor keeps as they are', () => {
  /** Strictly rising, non-empty string keys down the array. */
  const rising = (elements: DrawingSceneElement[]): boolean[] => {
    const keys = elements.map((element) =>
      typeof element.index === 'string' ? element.index : '',
    );
    return [keys.every((key) => key !== ''), keys.every((key, i) => i === 0 || keys[i - 1]! < key)];
  };

  it('two devices appending at the same tail get distinct rising keys, the same on both seats', () => {
    // The common collision: both devices generate the key after the same
    // last element (generateKeyBetween(a0, null) is a pure function), so
    // their new strokes carry ONE index. The union must not hand the
    // vendor a duplicate to repair — a repair moves the index, the index
    // is content, and the guard would file a save nobody made.
    const base = sceneOf([A]);
    const here = sceneOf([A, el('b', { index: 'a1' })]);
    const there = sceneOf([A, el('c', { index: 'a1' })]);
    const forward = mergeDrawingScenes(base, here, there);
    const backward = mergeDrawingScenes(base, there, here);
    expect(idsOf(forward)).toEqual(['a', 'b', 'c']);
    expect(rising(forward.elements)).toEqual([true, true]);
    expect(serializeDrawingScene(backward)).toBe(serializeDrawingScene(forward));
    // The first of the two keeps its key; the second is re-keyed after it.
    expect(forward.elements[1]!.index).toBe('a1');
    expect(String(forward.elements[2]!.index) > 'a1').toBe(true);
  });

  it('the first strokes of two fresh canvases collide too — both survive, keyed in order', () => {
    const merged = mergeDrawingScenes(
      sceneOf([]),
      sceneOf([el('b', { index: 'a0' })]),
      sceneOf([el('c', { index: 'a0' })]),
    );
    expect(idsOf(merged)).toEqual(['b', 'c']);
    expect(rising(merged.elements)).toEqual([true, true]);
  });

  it('an element without an index is keyed where the order put it', () => {
    // A missing index sorts last (the order rule above); the element then
    // takes a valid key there instead of arriving at the vendor keyless.
    const merged = mergeDrawingScenes(
      sceneOf([]),
      sceneOf([el('a', { index: 'a0' }), el('legacy', { index: null })]),
      sceneOf([el('z', { index: 'a1' })]),
    );
    expect(idsOf(merged)).toEqual(['a', 'z', 'legacy']);
    expect(rising(merged.elements)).toEqual([true, true]);
  });

  it('a keyed merge merges to itself — the repair is idempotent', () => {
    const base = sceneOf([A]);
    const once = mergeDrawingScenes(
      base,
      sceneOf([A, el('b', { index: 'a1' })]),
      sceneOf([A, el('c', { index: 'a1' })]),
    );
    const twice = mergeDrawingScenes(base, once, once);
    expect(serializeDrawingScene(twice)).toBe(serializeDrawingScene(once));
  });

  it('valid, rising indices are left exactly as they were', () => {
    const kept = [el('a', { index: 'a0' }), el('b', { index: 'a1' }), el('c', { index: 'a2' })];
    const merged = mergeDrawingScenes(sceneOf([]), sceneOf(kept), sceneOf(kept));
    expect(merged.elements.map((element) => element.index)).toEqual(['a0', 'a1', 'a2']);
    // The very objects, not copies — nothing was touched.
    expect(merged.elements.every((element, i) => element === kept[i])).toBe(true);
  });
});

describe('mergeDrawingScenes — appState', () => {
  it('merges per key: one side changed each', () => {
    const merged = mergeDrawingAppState(
      { zenModeEnabled: false, gridModeEnabled: false },
      { zenModeEnabled: true, gridModeEnabled: false },
      { zenModeEnabled: false, gridModeEnabled: true },
    );
    expect(merged).toEqual({ zenModeEnabled: true, gridModeEnabled: true });
  });

  it('both changed one key differently: a symmetric pick', () => {
    const forward = mergeDrawingAppState({}, { zenModeEnabled: true }, { zenModeEnabled: false });
    const backward = mergeDrawingAppState({}, { zenModeEnabled: false }, { zenModeEnabled: true });
    expect(forward).toEqual(backward);
    expect(forward.zenModeEnabled).toBe(true); // "true" sorts after "false"
  });

  it('drops keys outside the whitelist', () => {
    const merged = mergeDrawingAppState(
      {},
      { scrollX: 10, viewBackgroundColor: '#fff' },
      { scrollX: 20, viewBackgroundColor: '#fff' },
    ) as Record<string, unknown>;
    expect(merged).toEqual({ viewBackgroundColor: '#fff' });
  });

  it('a key only one side ever held survives', () => {
    expect(mergeDrawingAppState({}, { gridSize: 20 }, {})).toEqual({ gridSize: 20 });
    expect(mergeDrawingAppState({}, {}, { gridSize: 20 })).toEqual({ gridSize: 20 });
  });
});

describe('mergeDrawingVersions — the registered strategy', () => {
  it('merges two divergent scenes into one, clean', () => {
    const merged = mergeDrawingVersions(
      version(contentOf([A])),
      version(contentOf([A, el('b', { index: 'a1' })])),
      version(contentOf([A, el('c', { index: 'a2' })])),
    );
    expect(merged.status).toBe('clean');
    expect(idsOf(parseDrawingScene(merged.content)!)).toEqual(['a', 'b', 'c']);
  });

  it('treats empty content as a fresh canvas', () => {
    const merged = mergeDrawingVersions(
      version(''),
      version(contentOf([el('b', { index: 'a1' })])),
      version(contentOf([el('c', { index: 'a2' })])),
    );
    expect(merged.status).toBe('clean');
    expect(idsOf(parseDrawingScene(merged.content)!)).toEqual(['b', 'c']);
  });

  it('never rewrites a side it cannot parse — unmergeable, mine kept', () => {
    const mine = contentOf([el('a')]);
    const junk = mergeDrawingVersions(version(''), version(mine), version('{"not":"a scene"}'));
    expect(junk.status).toBe('unmergeable');
    expect(junk.content).toBe(mine);
    expect(mergeDrawingVersions(version('not json'), version(mine), version('')).status).toBe(
      'unmergeable',
    );
  });

  it('a newer format version is never merged', () => {
    const newer = JSON.stringify({ version: 99, savedAt: 1, elements: [], appState: {} });
    const merged = mergeDrawingVersions(version(''), version(contentOf([el('a')])), version(newer));
    expect(merged.status).toBe('unmergeable');
  });
});

describe('mergeNoteVersions — routing through the strategy seam', () => {
  it('a drawing merges through its registered strategy', () => {
    const merged = mergeNoteVersions(
      version(contentOf([A]), 'Sketch'),
      version(contentOf([A, el('b', { index: 'a1' })]), 'Sketch'),
      version(contentOf([A, el('c', { index: 'a2' })]), 'Sketch'),
    );
    expect(merged.status).toBe('clean');
    expect(idsOf(parseDrawingScene(merged.content)!)).toEqual(['a', 'b', 'c']);
    expect(merged.name).toBe('Sketch');
  });

  it('the name still merges by the three-way rule around a scene merge', () => {
    const renamedHere = mergeNoteVersions(
      version(contentOf([A]), 'Plan'),
      version(contentOf([A, el('b', { index: 'a1' })]), 'Plan v2'),
      version(contentOf([A, el('c', { index: 'a2' })]), 'Plan'),
    );
    expect(renamedHere.status).toBe('clean');
    expect(renamedHere.name).toBe('Plan v2');
  });

  it('two renames over a clean scene merge park only the title', () => {
    const merged = mergeNoteVersions(
      version(contentOf([A]), 'Plan'),
      version(contentOf([A, el('b', { index: 'a1' })]), 'Mine'),
      version(contentOf([A, el('c', { index: 'a2' })]), 'Theirs'),
    );
    expect(merged.status).toBe('conflict');
    expect(merged.wordsMerged).toBe(true);
    expect(merged.name).toBe('Mine');
    expect(idsOf(parseDrawingScene(merged.content)!)).toEqual(['a', 'b', 'c']);
  });

  it('a kind change between versions bypasses the strategy — no shared format', () => {
    const merged = mergeNoteVersions(
      version(contentOf([el('a')]), null, 'drawing'),
      version('# heading', null, 'markdown'),
      version(contentOf([el('a'), el('b', { index: 'a1' })]), null, 'drawing'),
    );
    expect(merged.status).toBe('unmergeable');
  });

  it('an unregistered kind still answers unmergeable', () => {
    const merged = mergeNoteVersions(
      version('{"rows":[]}', null, 'tasks'),
      version('{"rows":[1]}', null, 'tasks'),
      version('{"rows":[2]}', null, 'tasks'),
    );
    expect(merged.status).toBe('unmergeable');
  });
});

describe('emptyDrawingScene — the fresh canvas', () => {
  it('serializes with no elements and no appState', () => {
    expect(JSON.parse(serializeDrawingScene(emptyDrawingScene()))).toEqual({
      version: DRAWING_SCENE_VERSION,
      savedAt: 0,
      elements: [],
      appState: {},
    });
  });
});
