import { describe, expect, it } from 'vitest';
import { mergeDrawingScenes } from './merge';
import {
  DRAWING_SCENE_VERSION,
  serializeDrawingScene,
  type DrawingPersistedAppState,
  type DrawingScene,
  type DrawingSceneElement,
} from './scene';
import { Rng } from '../../testing/sync-sim/prng';

// Seeded property tests for mergeDrawingScenes — the algebra the sync
// layer relies on when it says the drawing merge needs no review:
//   • commutativity  — merge(b, mine, theirs) === merge(b, theirs, mine)
//   • idempotence    — merging the merge with either parent is the merge
//   • no loss        — an element id survives unless one side deleted it
//                      while the other left it unchanged from the base
//   • determinism    — the same three inputs always give the same bytes

const ser = (scene: DrawingScene): string => serializeDrawingScene(scene);

function randomElement(rng: Rng, id: string): DrawingSceneElement {
  return {
    id,
    type: rng.chance(0.3) ? 'ellipse' : 'rectangle',
    x: rng.int(5) * 10,
    y: rng.int(5) * 10,
    width: 10 + rng.int(3) * 5,
    height: 10 + rng.int(3) * 5,
    version: 1 + rng.int(6),
    versionNonce: 1 + rng.int(100),
    updated: 1_000 + rng.int(50),
    // A key the vendor's grammar accepts: an `a` integer part and a
    // base-62 fraction ('b0' or 'f1' are NOT valid order keys — the first
    // fuzz run minted those and every element came out re-keyed).
    index: `a${'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'[rng.int(36)]}`,
    isDeleted: false,
  };
}

/** A base scene, then two divergent edits of it (edits, deletes, adds). */
function randomScenes(rng: Rng): { base: DrawingScene; mine: DrawingScene; theirs: DrawingScene } {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const base: DrawingScene = {
    version: DRAWING_SCENE_VERSION,
    savedAt: 1_000,
    appState: {},
    elements: ids.filter(() => rng.chance(0.7)).map((id) => randomElement(rng, id)),
  };
  const diverge = (): DrawingScene => {
    const out: DrawingScene = {
      version: DRAWING_SCENE_VERSION,
      savedAt: 1_000 + rng.int(3),
      appState: {},
      elements: [],
    };
    for (const element of base.elements) {
      if (rng.chance(0.2)) continue; // deleted on this side
      if (rng.chance(0.4)) {
        // edited: geometry, or only the volatile fields (a pointer twitch)
        const copy = { ...element };
        if (rng.chance(0.7)) {
          copy.x = rng.int(5) * 10;
          copy.version = Number(element.version) + 1;
        }
        copy.versionNonce = 1 + rng.int(100);
        copy.updated = 1_050 + rng.int(50);
        out.elements.push(copy);
      } else {
        out.elements.push({ ...element });
      }
    }
    if (rng.chance(0.5)) {
      out.elements.push(randomElement(rng, rng.pick(['x', 'y'])!));
    }
    out.appState = rng.chance(0.5)
      ? { currentItemStrokeColor: rng.chance(0.5) ? '#000' : '#fff' }
      : {};
    return out;
  };
  return { base, mine: diverge(), theirs: diverge() };
}

function idsOf(scene: DrawingScene): string[] {
  return scene.elements.map((element) => String(element.id));
}

const KEYS = ['currentItemStrokeColor', 'zenModeEnabled'] as const;

describe('mergeDrawingScenes — seeded properties', () => {
  it('commutative, idempotent, lossless and deterministic across seeds', () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const rng = new Rng(seed);
      const { base, mine, theirs } = randomScenes(rng);
      const merged = mergeDrawingScenes(base, mine, theirs);
      const swapped = mergeDrawingScenes(base, theirs, mine);
      expect(ser(swapped), `seed ${seed}: swapping mine/theirs changed the scene`).toBe(
        ser(merged),
      );
      expect(
        ser(mergeDrawingScenes(base, merged, theirs)),
        `seed ${seed}: merging the merge with theirs moved it`,
      ).toBe(ser(merged));
      expect(
        ser(mergeDrawingScenes(base, mine, merged)),
        `seed ${seed}: merging the merge with mine moved it`,
      ).toBe(ser(merged));
      expect(ser(mergeDrawingScenes(base, mine, theirs)), `seed ${seed}: not deterministic`).toBe(
        ser(merged),
      );
      // No loss: every id any side holds is in the merge, unless one side
      // dropped it and the other side's copy is the base's (unchanged).
      const baseIds = new Set(idsOf(base));
      const mergedIds = new Set(idsOf(merged));
      for (const id of new Set([...idsOf(base), ...idsOf(mine), ...idsOf(theirs)])) {
        if (mergedIds.has(id)) continue;
        const presentOnMine = idsOf(mine).includes(id);
        const presentOnTheirs = idsOf(theirs).includes(id);
        // "Deleted here": the id is in the base and this side dropped it.
        const deletedHere = (present: boolean) => !present && baseIds.has(id);
        // "Unchanged" reads the merge's own notion — the content identity
        // with the volatile fields (version, versionNonce, updated) gone —
        // not raw bytes: a pointer twitch is not an edit.
        const unchanged = (side: DrawingScene) => {
          const strip = (element: DrawingSceneElement | undefined): string => {
            if (!element) return 'absent';
            const rest: Record<string, unknown> = {};
            for (const key of Object.keys(element).sort()) {
              if (key !== 'version' && key !== 'versionNonce' && key !== 'updated') {
                rest[key] = element[key];
              }
            }
            return JSON.stringify(rest);
          };
          return (
            strip(side.elements.find((element) => element.id === id)) ===
            strip(base.elements.find((element) => element.id === id))
          );
        };
        // Deleted on BOTH sides is the plainest legitimate absence; a
        // one-sided delete stands only when the other side left the
        // element alone (an edit survives the delete — see merge.ts).
        const legit =
          (deletedHere(presentOnMine) && deletedHere(presentOnTheirs)) ||
          (deletedHere(presentOnMine) && unchanged(theirs)) ||
          (deletedHere(presentOnTheirs) && unchanged(mine));
        expect(legit, `seed ${seed}: element ${id} vanished without a delete`).toBe(true);
      }
    }
  });

  it('the per-key appState merge is symmetric and idempotent (a probe of the keys the whitelist carries)', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const rng = new Rng(seed);
      const pick = (): DrawingPersistedAppState => {
        const out: DrawingPersistedAppState = {};
        for (const key of KEYS) {
          if (rng.chance(0.6)) {
            (out as Record<string, unknown>)[key] = rng.chance(0.5);
          }
        }
        return out;
      };
      const base = pick();
      const mine = pick();
      const theirs = pick();
      const scene = (appState: DrawingPersistedAppState): DrawingScene => ({
        version: DRAWING_SCENE_VERSION,
        savedAt: 1,
        elements: [],
        appState,
      });
      const merged = mergeDrawingScenes(scene(base), scene(mine), scene(theirs));
      expect(ser(mergeDrawingScenes(scene(base), scene(theirs), scene(mine)))).toBe(ser(merged));
      expect(ser(mergeDrawingScenes(scene(base), merged, scene(theirs)))).toBe(ser(merged));
      expect(ser(mergeDrawingScenes(scene(base), scene(mine), merged))).toBe(ser(merged));
    }
  });
});
