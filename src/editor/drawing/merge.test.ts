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
      { gridModeEnabled: false, viewBackgroundColor: '#ffffff' },
      { gridModeEnabled: true, viewBackgroundColor: '#ffffff' },
      { gridModeEnabled: false, viewBackgroundColor: '#123456' },
    );
    expect(merged).toEqual({ gridModeEnabled: true, viewBackgroundColor: '#123456' });
  });

  it('both changed one key differently: a symmetric pick', () => {
    const forward = mergeDrawingAppState({}, { gridModeEnabled: true }, { gridModeEnabled: false });
    const backward = mergeDrawingAppState(
      {},
      { gridModeEnabled: false },
      { gridModeEnabled: true },
    );
    expect(forward).toEqual(backward);
    expect(forward.gridModeEnabled).toBe(true); // "true" sorts after "false"
  });

  it('the device’s view preferences are not content — a scene still carrying them merges without them', () => {
    // Bytes saved before 2026-12-31 carry zen mode and snap-to-objects.
    // The whitelist no longer names them, so a merge over old bytes never
    // writes them back — and never lets one side's toggle "win".
    const merged = mergeDrawingAppState(
      {},
      { zenModeEnabled: true, objectsSnapModeEnabled: false },
      { zenModeEnabled: false, objectsSnapModeEnabled: true },
    ) as Record<string, unknown>;
    expect(merged).toEqual({});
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

  it('two renames over a clean scene merge converge — this device keeps its title, no park', () => {
    // A rename collision is not a review (the sync engine's policy): each
    // device ships its own title and the push order settles it. The scene
    // itself merges element by element underneath.
    const merged = mergeNoteVersions(
      version(contentOf([A]), 'Plan'),
      version(contentOf([A, el('b', { index: 'a1' })]), 'Mine'),
      version(contentOf([A, el('c', { index: 'a2' })]), 'Theirs'),
    );
    expect(merged.status).toBe('clean');
    expect(merged.wordsMerged).toBeUndefined();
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

describe('mergeDrawingScenes — bindings the vendor would repair on load', () => {
  // The vendor repairs dangling references when a scene is OPENED
  // (restoreElements → repairBoundElement / repairContainerElement /
  // the arrow-binding repair / repairFrameMembership) but not when a scene
  // is applied live. A merge that kept a text bound to a container another
  // device deleted therefore yielded different bytes depending on whether
  // the scene reached the canvas through a mount or an apply — and the
  // repair-on-mount moved content the announce guard then saved. The merge
  // mirrors the repair, so the merged bytes are the final bytes on every
  // path. Every case checks both seats produce the same bytes.
  const container = (overrides: Partial<DrawingSceneElement> = {}): DrawingSceneElement =>
    el('box', { boundElements: [{ type: 'text', id: 'label' }], ...overrides });
  const label = (overrides: Partial<DrawingSceneElement> = {}): DrawingSceneElement =>
    el('label', { type: 'text', text: 'hi', containerId: 'box', angle: 0, ...overrides });
  const arrow = (overrides: Partial<DrawingSceneElement> = {}): DrawingSceneElement =>
    el('arrow', {
      type: 'arrow',
      points: [
        [0, 0],
        [10, 10],
      ],
      startBinding: { elementId: 'box', focus: 0, gap: 1 },
      endBinding: null,
      ...overrides,
    });
  const byId = (scene: DrawingScene): Record<string, DrawingSceneElement> =>
    Object.fromEntries(scene.elements.map((element) => [String(element.id), element]));
  const bothSeats = (base: DrawingScene, mine: DrawingScene, theirs: DrawingScene) => {
    const forward = mergeDrawingScenes(base, mine, theirs);
    const backward = mergeDrawingScenes(base, theirs, mine);
    expect(serializeDrawingScene(backward)).toBe(serializeDrawingScene(forward));
    return forward;
  };

  it('a container deleted here while its label was edited there: the label survives, unbound', () => {
    // Deleting a container deletes its bound text with it, so this side
    // holds neither; the other side's edit keeps the text alive.
    const edited = label({ text: 'edited there', version: 2, versionNonce: 7 });
    const merged = bothSeats(sceneOf([container(), label()]), sceneOf([]), sceneOf([edited]));
    expect(idsOf(merged)).toEqual(['label']);
    expect(byId(merged).label!.containerId).toBeNull();
    expect(byId(merged).label!.text).toBe('edited there');
  });

  it('an arrow deleted while its label was edited: the label loses the arrow both ways', () => {
    const arrowLabel = (overrides: Partial<DrawingSceneElement> = {}): DrawingSceneElement =>
      el('label', {
        type: 'text',
        text: 'hi',
        containerId: 'arrow',
        boundElements: [{ type: 'arrow', id: 'arrow' }],
        ...overrides,
      });
    const edited = arrowLabel({ text: 'edited', version: 2, versionNonce: 3 });
    const merged = bothSeats(
      sceneOf([arrow(), arrowLabel()]),
      sceneOf([]),
      sceneOf([arrow({ version: 1 }), edited]),
    );
    expect(idsOf(merged)).toEqual(['label']);
    expect(byId(merged).label!.containerId).toBeNull();
    // A label's boundElements loses the arrow that is gone — an empty
    // list, the shape the vendor's own repair leaves.
    expect(byId(merged).label!.boundElements).toEqual([]);
  });

  it('a container keeping a binding to a text the other side deleted drops the binding', () => {
    const moved = container({ x: 40, version: 3, versionNonce: 9 });
    const merged = bothSeats(
      sceneOf([container(), label()]),
      sceneOf([moved]), // the text deleted here, the container still names it
      sceneOf([container({ y: 1, version: 2, versionNonce: 2 })]),
    );
    // The higher version (the moved one) won the container; its stale
    // binding to the deleted text is what the repair removes.
    expect(idsOf(merged)).toEqual(['box']);
    expect(byId(merged).box!.boundElements).toEqual([]);
    expect(byId(merged).box!.x).toBe(40);
  });

  it('an arrow that won the merge still loses a binding to an element that is gone', () => {
    // Both edited the arrow: this side unbound it (its target was deleted
    // here), the other side moved it. The move wins by nonce and still
    // carries the dangling binding — nulled here, as on load.
    const merged = bothSeats(
      sceneOf([container(), arrow()]),
      sceneOf([arrow({ startBinding: null, version: 2, versionNonce: 1 })]),
      sceneOf([arrow({ x: 50, version: 2, versionNonce: 5 })]),
    );
    expect(idsOf(merged)).toEqual(['arrow']);
    expect(byId(merged).arrow!.x).toBe(50);
    expect(byId(merged).arrow!.startBinding).toBeNull();
  });

  it('an element whose frame is gone becomes frameless', () => {
    const merged = bothSeats(
      sceneOf([el('frame', { type: 'frame' }), el('a', { frameId: 'frame' })]),
      sceneOf([]),
      sceneOf([el('a', { frameId: 'frame', x: 9, version: 2 })]),
    );
    expect(byId(merged).a!.frameId).toBeNull();
  });

  it('a bound label takes its container’s angle, as the vendor re-syncs it on load', () => {
    const rotated = container({ angle: 0.5, version: 3, versionNonce: 9 });
    const edited = label({ text: 'edited', angle: 0, version: 2, versionNonce: 2 });
    const merged = bothSeats(
      sceneOf([container(), label()]),
      sceneOf([rotated]),
      sceneOf([edited]),
    );
    expect(byId(merged).box!.angle).toBe(0.5);
    expect(byId(merged).label!.angle).toBe(0.5);
  });

  it('intact bindings are left alone — the very objects, not copies', () => {
    const kept = [container(), label()];
    const merged = mergeDrawingScenes(sceneOf(kept), sceneOf(kept), sceneOf(kept));
    expect(merged.elements.every((element, i) => element === kept[i])).toBe(true);
  });
});
