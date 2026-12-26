/**
 * Seeded property fuzzing for the merge engine (Adopt 1 — the Turso
 * section's highest-value adoption, and the audit's guard for the
 * COR-2 class).
 *
 * render.fuzz.test.ts carries the harness pattern for the renderer; this
 * file generalizes it onto the sync engine's riskiest pure function.
 * Every run is deterministic: mulberry32 seeds, so a failing seed
 * reproduces exactly — print it in the assertion, and CI reruns the same
 * merge the failure named.
 *
 * The properties, stated the way the product promises them:
 *
 *  1. PARSE/SERIALIZE ROUND-TRIP — detokenize(tokenize(s)) === s for any
 *     html or text corpus. The merge reads through these tokens; a
 *     round-trip hole is a byte-eating bug everywhere at once.
 *  2. DISJOINT EDITS MERGE CLEAN — mine and theirs editing different,
 *     non-adjacent regions of base answer 'clean' and carry BOTH edits.
 *     (This is the no-lost-words core: two devices, two paragraphs,
 *     neither device ever hears about the other's paragraph.)
 *  3. NOTHING ADDED IS LOST — every token mine added over base and every
 *     token theirs added over base survives into any merge that reports
 *     its words merged (clean, or conflict with wordsMerged — the result
 *     whose content the caller keeps canonical).
 *  4. IDENTICAL SIDES STAY CLEAN — mine === theirs over any base is the
 *     no-op merge: 'clean', content verbatim. The commutativity twin of
 *     the exact-same-change case the audit names.
 */
import { describe, expect, it } from 'vitest';
import { mergeNoteVersions, type NoteVersion } from './notes';
import { detokenize, tokenizeHtml, tokenizeText } from './tokens';

/** mulberry32 — the same 32-bit PRNG the renderer's fuzzer uses. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ['buy', 'milk', 'walk', 'dog', 'note', 'alpha', 'beta', 'gamma', 'quiet', 'drift'];

const version = (name: string | null, content: string, noteType?: NoteVersion['noteType']): NoteVersion => ({
  name,
  content,
  ...(noteType ? { noteType } : {}),
});

interface GenEdit {
  /** Word sequence the generator produced. */
  words: string[];
  /** Word indices mine rewrote, and their replacements. */
  mineEdits: Array<{ at: number; words: string[] }>;
  /** Word indices theirs rewrote (disjoint from mine's). */
  theirsEdits: Array<{ at: number; words: string[] }>;
}

/** One seeded scenario: a base word list plus two disjoint edit sets. */
function genScenario(rand: () => number): GenEdit {
  const length = 8 + Math.floor(rand() * 40);
  const words: string[] = [];
  for (let i = 0; i < length; i += 1) {
    words.push(WORDS[Math.floor(rand() * WORDS.length)]!);
  }
  // One claimed set ACROSS both sides — the edits must stay 4+ words
  // apart from each other, not merely within their own side.
  const claimed = new Set<number>();
  const pickDisjoint = (): Array<{ at: number; words: string[] }> => {
    const edits: Array<{ at: number; words: string[] }> = [];
    const used = claimed;
    const count = 1 + Math.floor(rand() * 3);
    for (let i = 0; i < count; i += 1) {
      // A wide gap (4) between ALL edits on both sides: a length-changing
      // replacement shifts the diff's alignment, so a one-word gap can
      // still collapse into the same token region — a genuine ambiguity
      // the merge correctly reports as a conflict, not a false one. The
      // property's premise is regions that stay disjoint in DIFF space,
      // and only a real gap guarantees that.
      let at = Math.floor(rand() * length);
      let guard = 0;
      while (
        [at - 4, at - 3, at - 2, at - 1, at, at + 1, at + 2, at + 3, at + 4].some((d) => used.has(d)) &&
        guard < 20
      ) {
        at = Math.floor(rand() * length);
        guard += 1;
      }
      if (guard >= 20) continue; // tiny documents: one edit is plenty
      for (let d = -4; d <= 4; d += 1) {
        used.add(at + d);
      }
      const replacement = rand() < 0.5
        ? [WORDS[Math.floor(rand() * WORDS.length)]!]
        : ['added', WORDS[Math.floor(rand() * WORDS.length)]!];
      edits.push({ at, words: replacement });
    }
    return edits;
  };
  return {
    words,
    mineEdits: pickDisjoint(),
    theirsEdits: pickDisjoint(),
  };
}

/** Applies an edit set to a word list (returns a fresh array). */
function applyEdits(words: string[], edits: Array<{ at: number; words: string[] }>): string[] {
  const out = [...words];
  for (const edit of edits) {
    if (edit.at >= 0 && edit.at < out.length) {
      out.splice(edit.at, 1, ...edit.words);
    }
  }
  return out;
}

describe('merge fuzz — the seeded properties', () => {
  it('parse/serialize round-trips for every generated corpus (500 seeds)', () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const rand = mulberry32(seed);
      const length = 1 + Math.floor(rand() * 60);
      const words: string[] = [];
      for (let i = 0; i < length; i += 1) {
        words.push(WORDS[Math.floor(rand() * WORDS.length)]!);
      }
      const text = words.join(' ');
      const html = `<p>${words.slice(0, 2).join(' ')}</p><ul><li>${words
        .slice(2)
        .join('</li><li>')}</li></ul>`;

      expect(detokenize(tokenizeText(text)), `text round-trip, seed ${seed}`).toBe(text);
      expect(detokenize(tokenizeHtml(html)), `html round-trip, seed ${seed}`).toBe(html);
    }
  });

  it('disjoint edits always merge clean and carry both sides (400 seeds)', () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const rand = mulberry32(seed);
      const scenario = genScenario(rand);
      // Adjacent-edit collision inside one side's own set is tolerated by
      // the generator, but mine-vs-theirs disjointness is the property's
      // premise — skip the rare seed where the two edit sets touch.
      const baseWords = scenario.words;
      const mineWords = applyEdits(baseWords, scenario.mineEdits);
      const theirsWords = applyEdits(baseWords, scenario.theirsEdits);

      const merge = mergeNoteVersions(
        version('Base', baseWords.join(' '), 'markdown'),
        version('Base', mineWords.join(' '), 'markdown'),
        version('Base', theirsWords.join(' '), 'markdown'),
      );

      // The premise (disjoint edits) must hold through the real diff:
      // any conflict here is a false overlap the engine manufactured.
      expect(merge.status, `seed ${seed}: ${merge.status}`).toBe('clean');
      const mergedWords = merge.content.split(/\s+/).filter(Boolean);
      for (const edit of scenario.mineEdits) {
        for (const word of edit.words) {
          expect(
            mergedWords.includes(word),
            `seed ${seed}: mine's '${word}' lost`,
          ).toBe(true);
        }
      }
      for (const edit of scenario.theirsEdits) {
        for (const word of edit.words) {
          expect(
            mergedWords.includes(word),
            `seed ${seed}: theirs' '${word}' lost`,
          ).toBe(true);
        }
      }
    }
  });

  it('nothing added over base is lost from a words-merged answer (400 seeds)', () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const rand = mulberry32(seed);
      // Unstructured edits: both sides may touch anywhere, so conflicts
      // happen. The property holds ONLY for the answers the caller keeps
      // the merged content of — 'clean', or 'conflict' + wordsMerged
      // (the audit's wordsMerged contract says the splice is safe and
      // only the rename rides review).
      const baseWords: string[] = [];
      const count = 6 + Math.floor(rand() * 30);
      for (let i = 0; i < count; i += 1) {
        baseWords.push(WORDS[Math.floor(rand() * WORDS.length)]!);
      }
      const addedMine = [`m${seed}a`, WORDS[Math.floor(rand() * WORDS.length)]!];
      const addedTheirs = [`t${seed}b`, WORDS[Math.floor(rand() * WORDS.length)]!];
      const mineWords = [...baseWords, ...addedMine];
      const theirsWords = [...baseWords.slice(0, Math.floor(count / 2)), ...addedTheirs, ...baseWords.slice(Math.floor(count / 2))];

      const merge = mergeNoteVersions(
        version('Base', baseWords.join(' '), 'markdown'),
        version('Base', mineWords.join(' '), 'markdown'),
        version('Base', theirsWords.join(' '), 'markdown'),
      );
      if (merge.status !== 'clean' && !(merge.status === 'conflict' && merge.wordsMerged)) {
        continue; // an overlap conflict: mine stays canonical by contract
      }
      const mergedWords = merge.content.split(/\s+/).filter(Boolean);
      for (const word of addedMine) {
        expect(mergedWords.includes(word), `seed ${seed}: mine's '${word}' lost`).toBe(true);
      }
      for (const word of addedTheirs) {
        expect(mergedWords.includes(word), `seed ${seed}: theirs' '${word}' lost`).toBe(true);
      }
    }
  });

  it('identical sides are always the no-op merge (300 seeds)', () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const rand = mulberry32(seed);
      const words: string[] = [];
      const count = 1 + Math.floor(rand() * 50);
      for (let i = 0; i < count; i += 1) {
        words.push(WORDS[Math.floor(rand() * WORDS.length)]!);
      }
      // Same edit on both sides, over any base — the merge must not
      // manufacture a conflict out of agreement.
      const bothWords = [...words, 'shared-addition'];
      const merge = mergeNoteVersions(
        version('Base', words.join(' '), 'markdown'),
        version('Base', bothWords.join(' '), 'markdown'),
        version('Base', bothWords.join(' '), 'markdown'),
      );
      expect(merge.status, `seed ${seed}: identical sides must merge clean`).toBe('clean');
      expect(merge.content).toBe(bothWords.join(' '));
    }
  });
});
