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
 *  • "UNCHANGED" ignores the volatile fields. `version`, `versionNonce`
 *    and `updated` move on every pointer twitch and on the vendor's
 *    in-place repairs (index synchronization on load); an element whose
 *    visible content equals the base's was not edited.
 *  • ORDER follows the elements' fractional `index`; the vendor repairs
 *    any duplicate a union produces the next time it replaces the scene.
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
import {
  DRAWING_APP_STATE_KEYS,
  DRAWING_SCENE_VERSION,
  emptyDrawingScene,
  parseDrawingScene,
  serializeDrawingScene,
  type DrawingPersistedAppState,
  type DrawingScene,
  type DrawingSceneElement,
} from './scene';

/** The fields that move without the element's content moving. */
const VOLATILE_ELEMENT_KEYS: ReadonlySet<string> = new Set(['version', 'versionNonce', 'updated']);

/**
 * An element's content identity — every field but the volatile ones, in a
 * stable key order, so two serializations of the same stroke compare equal
 * however their keys were ordered. An element without a string id gets a
 * prefixed marker so it can never collide with a real one.
 */
function elementIdentity(element: DrawingSceneElement): string {
  const keys = Object.keys(element)
    .filter((key) => !VOLATILE_ELEMENT_KEYS.has(key))
    .sort();
  const record: Record<string, unknown> = {};
  for (const key of keys) {
    record[key] = element[key];
  }
  return JSON.stringify(record);
}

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
      baseGhosts.add(elementIdentity(element));
    } else {
      baseById.set(id, element);
    }
  }
  const mineById = new Map<string, DrawingSceneElement>();
  const mineGhosts = new Set<string>();
  for (const element of mine.elements) {
    const id = elementId(element);
    if (id === null) {
      mineGhosts.add(elementIdentity(element));
    } else {
      mineById.set(id, element);
    }
  }
  const theirsById = new Map<string, DrawingSceneElement>();
  const theirsGhosts = new Set<string>();
  for (const element of theirs.elements) {
    const id = elementId(element);
    if (id === null) {
      theirsGhosts.add(elementIdentity(element));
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
      const mIdent = elementIdentity(m);
      const tIdent = elementIdentity(t);
      if (mIdent === tIdent) {
        // Same content, volatile fields apart: the vendor's own
        // reconciliation picks the better-versioned record.
        merged.push(pickEdited(m, t));
        continue;
      }
      if (b !== undefined) {
        const bIdent = elementIdentity(b);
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
      if (t === undefined && b !== undefined && elementIdentity(m) !== elementIdentity(b)) {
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
      if (m === undefined && b !== undefined && elementIdentity(t) !== elementIdentity(b)) {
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
    elements.find((element) => elementId(element) === null && elementIdentity(element) === ghost);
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
  // for equals, so both devices serialize the same array.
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
    elements: merged,
    appState: mergeDrawingAppState(base.appState, mine.appState, theirs.appState),
  };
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
