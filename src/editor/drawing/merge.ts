/**
 * The drawing's three-way merge — two versions of one scene merge
 * element by element, the way the vendor's own collaboration reconciles
 * two scenes: by element id and version.
 *
 * WHY THIS EXISTS. The scene envelope is JSON, and the prose merge
 * (src/merge/notes.ts) rightly refuses to diff it — so before this module
 * every drawing that changed on two devices parked a conflict, and the
 * review sheet word-diffed the two JSON strings. For a canvas that is
 * nearly every concurrent session: one stroke rewrites the whole
 * envelope. The vendor was built for concurrent scenes, though — every
 * element carries a stable id, a monotonic `version` and `versionNonce`
 * — and this module reuses exactly that model.
 *
 * THE RULES (pure, deterministic, idempotent — every device computes
 * byte-identical output over the same three inputs, which is what makes a
 * user review unnecessary):
 *
 *  • UNION BY ID. An element only one side holds is kept — a stroke drawn
 *    here, a shape drawn there, both survive.
 *  • ONE SIDE CHANGED IT → that side wins (the classic three-way rule).
 *  • BOTH CHANGED IT → the vendor's own reconciliation: the higher
 *    `version` wins; equal versions with different nonces are divergent
 *    edits of one element and resolve by nonce, then by bytes, so every
 *    device picks the same winner.
 *  • DELETE VS EDIT. Stored scenes carry no tombstones (the surface
 *    never persists the undo trail's `isDeleted` ghosts), so "absent from
 *    a side" IS that side's delete. A delete of an element the other side
 *    left alone wins; an edit of an element the other side deleted keeps
 *    the edit — work is never dropped for a delete that can simply be
 *    repeated. (The vendor's collab answers this one by version; without
 *    a tombstone there is no version to read, and losing a stroke someone
 *    just changed is the costlier mistake.)
 *  • ORPHAN BINDINGS ARE REPAIRED. A kept edit can name a container, a
 *    bound text, an arrow target or a frame that the other side's delete
 *    removed. The vendor clears those on load and only on load
 *    (restoreElements runs on initialData; updateScene takes elements
 *    raw), so the merge mirrors its repair (repairOrphanBindings) and the
 *    merged bytes are the same on every path.
 *  • "UNCHANGED" ignores the volatile fields. `version`, `versionNonce`
 *    and `updated` move on every pointer twitch and on the vendor's
 *    in-place repairs (index synchronization on load); an element whose
 *    visible content equals the base's was not edited (scene.ts's
 *    drawingElementIdentity — the same reading the surface's announce
 *    guard uses, so the merge and the canvas agree on what an edit is).
 *  • ORDER follows the elements' fractional `index`. A union can hand two
 *    elements one index (two devices appending after the same tail) or an
 *    older element none at all; the merge re-keys those with the vendor's
 *    own generator (withValidIndices), so the vendor's in-place repair
 *    never has anything to move — and nothing to announce.
 *  • APPSTATE merges per whitelisted key: a key one side changed takes
 *    that side; a key both changed differently takes a symmetric pick
 *    (the lexicographically larger JSON) — the two devices must agree
 *    without knowing which of them is "mine".
 *
 * THE ENVELOPE RULE OUTRANKS MERGING. A side this build cannot parse —
 * junk, a newer format version — answers `unmergeable`, and the sync
 * layer parks the versions for review exactly as before: bytes this build
 * cannot interpret are never rewritten.
 */

import {
  registerMergeStrategy,
  type NoteMergeResult,
  type NoteVersion,
} from '../../merge/strategy';
// The vendor's key grammar and generator — a pure, dependency-free module
// (the one vendor import outside the lazy island; ~300 lines, no React).
// The merge re-keys colliding indices with the vendor's own functions so
// the vendor finds nothing left to repair (see withValidIndices).
import { generateNKeysBetween, validateOrderKey } from '@excalidraw/fractional-indexing';
import {
  DRAWING_APP_STATE_KEYS,
  DRAWING_SCENE_VERSION,
  drawingElementIdentity,
  emptyDrawingScene,
  parseDrawingScene,
  serializeDrawingScene,
  type DrawingPersistedAppState,
  type DrawingScene,
  type DrawingSceneElement,
} from './scene';

function elementId(element: DrawingSceneElement): string | null {
  const id = element.id;
  return typeof id === 'string' && id !== '' ? id : null;
}

function elementVersion(element: DrawingSceneElement): number {
  return typeof element.version === 'number' && Number.isFinite(element.version)
    ? element.version
    : 0;
}

function elementNonce(element: DrawingSceneElement): number {
  return typeof element.versionNonce === 'number' && Number.isFinite(element.versionNonce)
    ? element.versionNonce
    : 0;
}

/** Stable serialization for the final tie-break (every device sorts the
 *  same two strings the same way). */
function elementBytes(element: DrawingSceneElement): string {
  return JSON.stringify(
    Object.keys(element)
      .sort()
      .map((key) => [key, element[key]]),
  );
}

/**
 * Two edited versions of one element: the vendor's reconciliation order —
 * version, then nonce, then bytes. Symmetric by construction (it reads
 * only the two elements), so both devices name the same winner whichever
 * side of the sync they stand on.
 */
function pickEdited(mine: DrawingSceneElement, theirs: DrawingSceneElement): DrawingSceneElement {
  const vm = elementVersion(mine);
  const vt = elementVersion(theirs);
  if (vm !== vt) {
    return vm > vt ? mine : theirs;
  }
  const nm = elementNonce(mine);
  const nt = elementNonce(theirs);
  if (nm !== nt) {
    return nm > nt ? mine : theirs;
  }
  // A full tie on the vendor's own counters: an index the vendor's grammar
  // accepts beats one it does not (a re-keyed element over a junk key from
  // an import or an older build), so a merge never resurrects an invalid
  // index the next scene replacement would have to repair again.
  const validM = validIndex(mine) !== null;
  const validT = validIndex(theirs) !== null;
  if (validM !== validT) {
    return validM ? mine : theirs;
  }
  const bm = elementBytes(mine);
  const bt = elementBytes(theirs);
  if (bm === bt) {
    return mine;
  }
  return bm > bt ? mine : theirs;
}

/** Fractional-index order: by index string, missing indices last, stable
 *  for equals (the input order decides — the caller's is deterministic). */
function byIndex(a: DrawingSceneElement, b: DrawingSceneElement): number {
  const ia = typeof a.index === 'string' ? a.index : null;
  const ib = typeof b.index === 'string' ? b.index : null;
  if (ia === null && ib === null) return 0;
  if (ia === null) return 1;
  if (ib === null) return -1;
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

/** The element's index when the vendor's grammar accepts it, else null. */
function validIndex(element: DrawingSceneElement): string | null {
  const index = element.index;
  if (typeof index !== 'string' || index === '') {
    return null;
  }
  try {
    validateOrderKey(index);
    return index;
  } catch {
    return null;
  }
}

/**
 * Re-keys the merged array so every index is valid and strictly rising.
 *
 * WHY. Two devices appending after the same tail generate the SAME key
 * (generateKeyBetween is a pure function of its bounds), so the union of
 * two scenes can carry one index twice — and an older element may carry
 * none at all. The vendor repairs that itself at every scene replacement
 * (Scene.replaceAllElements → syncInvalidIndices): it mutates the element
 * in place and moves its index, the index is content, and the surface's
 * announce guard files a save nobody made — on every device, after every
 * such merge. Repairing it HERE, with the vendor's own generator over the
 * same array, yields the keys the vendor would have computed, so it finds
 * nothing to repair and the merged bytes are the final bytes.
 *
 * The walk keeps every index that is valid and greater than the one before
 * it (an anchor), and re-keys each run between two anchors with
 * generateNKeysBetween(lower, upper, n) — the vendor's repair for the same
 * run. Copy-on-write: untouched elements keep their identity. A generator
 * failure (an exhausted key space) leaves the array as it was — the
 * vendor's repair then does what it always did, and nothing is lost.
 */
export function withValidIndices(elements: readonly DrawingSceneElement[]): DrawingSceneElement[] {
  const keys = elements.map(validIndex);
  let rising: string | null = null;
  const anchored = keys.map((key) => {
    if (key !== null && (rising === null || key > rising)) {
      rising = key;
      return true;
    }
    return false;
  });
  if (anchored.every(Boolean)) {
    return elements as DrawingSceneElement[];
  }
  try {
    const out = [...elements];
    let run: number[] = [];
    let lower: string | null = null;
    const flush = (upper: string | null): void => {
      if (run.length === 0) return;
      const generated = generateNKeysBetween(lower, upper, run.length);
      run.forEach((position, i) => {
        out[position] = { ...elements[position]!, index: generated[i]! };
      });
      run = [];
    };
    for (let i = 0; i < elements.length; i++) {
      if (anchored[i]) {
        flush(keys[i]!);
        lower = keys[i]!;
      } else {
        run.push(i);
      }
    }
    flush(null);
    return out;
  } catch {
    return elements as DrawingSceneElement[];
  }
}

/**
 * The per-key appState merge over the whitelist. `mine` and `theirs` are
 * the two sides; the answer depends only on the three inputs, never on
 * which device is asking.
 */
export function mergeDrawingAppState(
  base: DrawingPersistedAppState,
  mine: DrawingPersistedAppState,
  theirs: DrawingPersistedAppState,
): DrawingPersistedAppState {
  const out: DrawingPersistedAppState = {};
  for (const key of DRAWING_APP_STATE_KEYS) {
    const inBase = key in base;
    const inMine = key in mine;
    const inTheirs = key in theirs;
    if (!inMine && !inTheirs) {
      continue; // nobody holds it
    }
    const b = JSON.stringify(base[key]);
    const m = inMine ? JSON.stringify(mine[key]) : undefined;
    const t = inTheirs ? JSON.stringify(theirs[key]) : undefined;
    if (m === t) {
      if (m !== undefined) out[key] = mine[key];
      continue;
    }
    if (inBase && m === b) {
      if (t !== undefined) out[key] = theirs[key];
      continue;
    }
    if (inBase && t === b) {
      if (m !== undefined) out[key] = mine[key];
      continue;
    }
    // Both changed (or neither side ever had it): a symmetric pick —
    // the larger serialization wins, the same answer on every device.
    if (m === undefined) {
      out[key] = theirs[key];
    } else if (t === undefined) {
      out[key] = mine[key];
    } else if (m >= t) {
      out[key] = mine[key];
    } else {
      out[key] = theirs[key];
    }
  }
  return out;
}

/** The merged scene — null when a side this build cannot read is involved. */
export function mergeDrawingScenes(
  base: DrawingScene,
  mine: DrawingScene,
  theirs: DrawingScene,
): DrawingScene {
  const baseById = new Map<string, DrawingSceneElement>();
  const baseGhosts = new Set<string>();
  for (const element of base.elements) {
    const id = elementId(element);
    if (id === null) {
      baseGhosts.add(drawingElementIdentity(element));
    } else {
      baseById.set(id, element);
    }
  }
  const mineById = new Map<string, DrawingSceneElement>();
  const mineGhosts = new Set<string>();
  for (const element of mine.elements) {
    const id = elementId(element);
    if (id === null) {
      mineGhosts.add(drawingElementIdentity(element));
    } else {
      mineById.set(id, element);
    }
  }
  const theirsById = new Map<string, DrawingSceneElement>();
  const theirsGhosts = new Set<string>();
  for (const element of theirs.elements) {
    const id = elementId(element);
    if (id === null) {
      theirsGhosts.add(drawingElementIdentity(element));
    } else {
      theirsById.set(id, element);
    }
  }

  const merged: DrawingSceneElement[] = [];
  const ids = new Set<string>([...baseById.keys(), ...mineById.keys(), ...theirsById.keys()]);
  for (const id of ids) {
    const b = baseById.get(id);
    const m = mineById.get(id);
    const t = theirsById.get(id);
    if (m !== undefined && t !== undefined) {
      const mIdent = drawingElementIdentity(m);
      const tIdent = drawingElementIdentity(t);
      if (mIdent === tIdent) {
        // Same content, volatile fields apart: the vendor's own
        // reconciliation picks the better-versioned record.
        merged.push(pickEdited(m, t));
        continue;
      }
      if (b !== undefined) {
        const bIdent = drawingElementIdentity(b);
        if (mIdent === bIdent) {
          merged.push(t);
          continue;
        }
        if (tIdent === bIdent) {
          merged.push(m);
          continue;
        }
      }
      merged.push(pickEdited(m, t));
      continue;
    }
    if (m !== undefined) {
      // Only mine holds it: a new stroke here, or theirs deleted it.
      if (
        t === undefined &&
        b !== undefined &&
        drawingElementIdentity(m) !== drawingElementIdentity(b)
      ) {
        merged.push(m); // edited here, deleted there — the edit survives
        continue;
      }
      // Either brand-new here, or identical to the base theirs deleted.
      if (b === undefined) {
        merged.push(m);
      }
      continue;
    }
    if (t !== undefined) {
      if (
        m === undefined &&
        b !== undefined &&
        drawingElementIdentity(t) !== drawingElementIdentity(b)
      ) {
        merged.push(t);
        continue;
      }
      if (b === undefined) {
        merged.push(t);
      }
      continue;
    }
    // In the base, on neither side: deleted everywhere — gone.
  }

  // Elements without ids cannot be reconciled by id: each side's ghosts
  // survive unless the base held the same one and the other side dropped
  // it (the same delete-vs-edit rule, by identity). The vendor assigns
  // ids to id-less elements on restore, so this is a defensive pass — the
  // next save carries real ids.
  const ghostOf = (
    elements: DrawingSceneElement[],
    ghost: string,
  ): DrawingSceneElement | undefined =>
    elements.find(
      (element) => elementId(element) === null && drawingElementIdentity(element) === ghost,
    );
  for (const ghost of mineGhosts) {
    if (baseGhosts.has(ghost) && !theirsGhosts.has(ghost)) continue;
    const element = ghostOf(mine.elements, ghost);
    if (element) merged.push(element);
  }
  for (const ghost of theirsGhosts) {
    if (mineGhosts.has(ghost) || (baseGhosts.has(ghost) && !mineGhosts.has(ghost))) continue;
    const element = ghostOf(theirs.elements, ghost);
    if (element) merged.push(element);
  }

  // Deterministic order: the fractional indices, then a stable by-id pass
  // for equals, so both devices serialize the same array. Then the keys
  // the union collided are re-keyed in place (withValidIndices), so the
  // vendor has no duplicate to repair on the next scene replacement.
  merged.sort((a, b) => {
    const byIdx = byIndex(a, b);
    if (byIdx !== 0) return byIdx;
    const ia = elementId(a) ?? '';
    const ib = elementId(b) ?? '';
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  });

  return {
    version: DRAWING_SCENE_VERSION,
    // Not a user save — the newest stamp any side carried, so the merged
    // bytes are the same on every device (a Date.now() here would make two
    // merging devices produce different bytes for one drawing).
    savedAt: Math.max(base.savedAt, mine.savedAt, theirs.savedAt),
    elements: repairOrphanBindings(withValidIndices(merged)),
    appState: mergeDrawingAppState(base.appState, mine.appState, theirs.appState),
  };
}

/** A binding entry in an element's `boundElements` list, as the vendor
 * spells it ({ type: 'text' | 'arrow', id }) — read loosely. */
function boundEntryIds(element: DrawingSceneElement): unknown[] | null {
  return Array.isArray(element.boundElements) ? (element.boundElements as unknown[]) : null;
}

/**
 * Repairs the dangling references the vendor repairs when a scene is
 * OPENED, so a scene yields the same bytes whether it reached the canvas
 * through a mount or through a remote apply.
 *
 * WHY. `restoreElements` (vendor/excalidraw/excalidraw/data/restore.ts)
 * runs with `repairBindings` on initialData only; `updateScene` — the
 * note-switch and the remote-apply doors — takes elements raw. The merge
 * keeps a text another device edited even when this device deleted its
 * container (work is never dropped for a delete), and an element that
 * wins the version arbitration can still name a target that lost on the
 * other side. On the mount path the vendor clears those references itself
 * — moving content the announce guard then saved; on the apply path it
 * leaves them. Mirroring the repair HERE makes the merged bytes the final
 * bytes on every path, the same on every device.
 *
 * The mirror is exact, rule for rule:
 *  • repairBoundElement — a text whose container is absent loses its
 *    `containerId`; a text that still has one takes the container's angle
 *    (an arrow's label stays at 0), as the vendor re-syncs it on load.
 *  • repairContainerElement — `boundElements` entries naming an element
 *    that is absent (or deleted) are dropped; the list is left empty, not
 *    removed, which is the shape the vendor's reduce leaves.
 *  • the arrow-binding repair — a linear element's `startBinding` /
 *    `endBinding` whose target is absent is nulled.
 *  • repairFrameMembership — an element whose frame is absent is
 *    frameless.
 * Copy-on-write: an element with nothing to repair keeps its identity.
 */
export function repairOrphanBindings(
  elements: readonly DrawingSceneElement[],
): DrawingSceneElement[] {
  // The vendor's restore map keeps deleted elements (it reads `has`), so
  // "present" is presence in the array; `boundElements` additionally
  // drops entries whose target is deleted, as repairContainerElement does.
  const present = new Set<string>();
  const deleted = new Set<string>();
  for (const element of elements) {
    const id = elementId(element);
    if (id === null) continue;
    present.add(id);
    if (element.isDeleted === true) deleted.add(id);
  }
  const isPresent = (id: unknown): boolean => typeof id === 'string' && present.has(id);

  const out = [...elements];
  for (let i = 0; i < elements.length; i++) {
    const element = elements[i]!;
    let next: DrawingSceneElement | null = null;
    const patch = (): DrawingSceneElement => (next ??= { ...element });

    const frameId = element.frameId;
    if (typeof frameId === 'string' && frameId !== '' && !present.has(frameId)) {
      patch().frameId = null;
    }

    if (element.type === 'text' && typeof element.containerId === 'string') {
      const containerId = element.containerId;
      if (containerId !== '' && !present.has(containerId)) {
        patch().containerId = null;
      } else {
        const container = elements.find((candidate) => elementId(candidate) === containerId);
        const angle = container?.type === 'arrow' ? 0 : (container?.angle ?? 0);
        if (element.angle !== angle) {
          patch().angle = angle;
        }
      }
    }

    const bound = boundEntryIds(element);
    if (bound !== null) {
      const kept = bound.filter((entry) => {
        const targetId =
          entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined;
        return isPresent(targetId) && !deleted.has(targetId as string);
      });
      if (kept.length !== bound.length) {
        patch().boundElements = kept as DrawingSceneElement['boundElements'];
      }
    }

    if (element.type === 'arrow' || element.type === 'line') {
      for (const key of ['startBinding', 'endBinding'] as const) {
        const binding = element[key] as { elementId?: unknown } | null | undefined;
        if (binding && (!isPresent(binding.elementId) || element.type !== 'arrow')) {
          patch()[key] = null;
        }
      }
    }

    if (next !== null) {
      out[i] = next;
    }
  }
  return out;
}

const unmergeable = (mine: NoteVersion): NoteMergeResult => ({
  status: 'unmergeable',
  content: mine.content,
  name: mine.name,
});

/**
 * The drawing's registered strategy: parses the three versions and merges
 * their scenes. Empty content is a fresh canvas; anything else this build
 * cannot parse (junk, a newer format) is never rewritten — unmergeable.
 */
export function mergeDrawingVersions(
  base: NoteVersion,
  mine: NoteVersion,
  theirs: NoteVersion,
): NoteMergeResult {
  const read = (content: string): DrawingScene | null =>
    content.trim() === '' ? emptyDrawingScene() : parseDrawingScene(content);
  const baseScene = read(base.content);
  const mineScene = read(mine.content);
  const theirsScene = read(theirs.content);
  if (!baseScene || !mineScene || !theirsScene) {
    return unmergeable(mine);
  }
  if (
    baseScene.version > DRAWING_SCENE_VERSION ||
    mineScene.version > DRAWING_SCENE_VERSION ||
    theirsScene.version > DRAWING_SCENE_VERSION
  ) {
    return unmergeable(mine);
  }
  return {
    status: 'clean',
    content: serializeDrawingScene(mergeDrawingScenes(baseScene, mineScene, theirsScene)),
    name: mine.name,
  };
}

registerMergeStrategy('drawing', { merge: mergeDrawingVersions });
