/**
 * The task-marker scan — where every GFM task marker sits in the SOURCE
 * (the offset of its check character and whether it is checked), in render
 * order.
 *
 * The preview's task toggles map the nth checkbox back to the nth marker,
 * so this walk must agree with the render walk about which lines became
 * task items, INCLUDING the nested ones: collectList consumes deep-indented
 * lines as an item's content (stripIndent + the recursive renderBlocks
 * re-base them), so a task marker inside a list legitimately stands at
 * four or more ABSOLUTE columns — `previewIndentWidth < 4` (the old
 * surface.ts hand-mirror) read the document column and dropped every such
 * marker, breaking the mapping exactly where lists nest (`- [x] done task`
 * / two-space `  - nested plain` / four-space `    - [ ] deep task`
 * rendered three checkboxes the scanner could only see two of). This walk
 * mirrors collectList's decisions in its own coordinates — the sibling
 * loop, the content ownership, the blank runs, the interrupt rule — built
 * from the grammar's own exported primitives (render.ts, one spelling,
 * two consumers).
 *
 * Deliberately out of the scan: blockquote interiors (the quote re-parses
 * its lines and CAN render checkboxes there) and footnote bodies — the
 * walk does not descend into either, and the toggle's state check refuses
 * a click whose checkbox the scan cannot model rather than flipping a
 * different line.
 */
import {
  ATX_HEADING,
  BLOCKQUOTE_MARKER,
  FENCE_CLOSE,
  FENCE_OPEN,
  LIST_BULLET,
  LIST_ORDERED,
  THEMATIC_BREAK,
  canListInterrupt,
  endsParagraphOpen,
  indentWidth,
  isBlank,
  isListItemStart,
  listMarkerKind,
  markerPadding,
  matchListItem,
  startsLazyBlock,
  stripIndent,
} from './render';

export interface TaskMarkerHit {
  /** The check character's offset in the source string. */
  at: number;
  checked: boolean;
}

export function scanTaskMarkerPositions(source: string): TaskMarkerHit[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const offsets: number[] = [];
  let acc = 0;
  for (const line of lines) {
    offsets.push(acc);
    acc += line.length + 1;
  }
  const hits: TaskMarkerHit[] = [];
  walkBlocks(0, lines.length, 0, false);
  return hits;

  /** The block walk (renderBlocks' mirror) at one level: `baseIndent` is
   *  the region's content column in ABSOLUTE source coordinates (0 at the
   *  document's top level); `paragraphOpen` says whether the region's
   *  context already holds an open paragraph — an item's content region
   *  inherits it from the item's own body, because the render recursion
   *  parses the body and the content lines as ONE block flow. Lists are
   *  handed to walkList; everything else keeps the paragraph state. */
  function walkBlocks(
    from: number,
    to: number,
    baseIndent: number,
    paragraphOpenSeed: boolean,
  ): void {
    let paragraphOpen = paragraphOpenSeed;
    let index = from;
    while (index < to) {
      const line = lines[index]!;
      if (isBlank(line)) {
        paragraphOpen = false;
        index += 1;
        continue;
      }
      // The region's relative view of the line — what renderBlocks handed
      // down at this depth (stripIndent by the owning item's content
      // column). Every rule below then reads the same columns the render
      // read.
      const relative = stripIndent(line, baseIndent);
      // A fence swallows its body — task-looking lines inside are code
      // text, never checkboxes (collectFence's own close rule: same
      // character, at least as long).
      const fence = FENCE_OPEN.exec(relative);
      if (fence) {
        const fenceChar = fence[2]![0]!;
        const fenceLength = fence[2]!.length;
        let end = index + 1;
        while (end < to) {
          const closing = FENCE_CLOSE.exec(stripIndent(lines[end]!, baseIndent));
          if (closing && closing[1]![0] === fenceChar && closing[1]!.length >= fenceLength) {
            break;
          }
          end += 1;
        }
        index = end < to ? end + 1 : end;
        paragraphOpen = false;
        continue;
      }
      if (
        ATX_HEADING.test(relative) ||
        THEMATIC_BREAK.test(relative) ||
        BLOCKQUOTE_MARKER.test(relative) ||
        indentWidth(relative) >= 4
      ) {
        paragraphOpen = false;
        index += 1;
        continue;
      }
      if (isListItemStart(relative)) {
        if (paragraphOpen && !canListInterrupt(relative)) {
          // A marker that cannot interrupt an open paragraph is that
          // paragraph's own text (`2. [ ] x` under a paragraph — the
          // reference's interrupt rule); the render merges it as text, so
          // no checkbox and no hit.
          index += 1;
          continue;
        }
        index = walkList(index, to, baseIndent);
        paragraphOpen = false; // a list block closes the flow paragraph
        continue;
      }
      paragraphOpen = endsParagraphOpen(relative);
      index += 1;
    }
  }

  /** collectList's walk, scanning edition: the sibling loop, the content
   *  ownership, the blank runs — the same decisions that decide which
   *  lines become items, so the nth hit is the nth rendered checkbox.
   *  Coordinates are the region's RELATIVE text (collectList receives the
   *  content lines already re-based); the hit's offset is written back in
   *  ABSOLUTE source coordinates. Returns the index the enclosing flow
   *  resumes at. */
  function walkList(start: number, to: number, baseIndent: number): number {
    const firstRelative = stripIndent(lines[start]!, baseIndent);
    const listBaseIndent = indentWidth(firstRelative);
    const listKind = listMarkerKind(firstRelative)!;
    let flowParagraphOpen = endsParagraphOpen(firstRelative);
    let pendingBlank = false;
    let index = start;
    // contentIndent(): the last item's content column, RELATIVE to this
    // region's base (collectList's own coordinate space).
    let lastContentIndent = 0;
    let haveItem = false;

    while (index < to) {
      const line = lines[index]!;
      const relative = stripIndent(line, baseIndent);
      const lineIndent = indentWidth(relative);

      if (isBlank(line)) {
        // A blank ends the list unless the next content line still
        // belongs to it — a sibling marker of the same kind, or content
        // indented past the item's column (collectList's own reading).
        let runEnd = index;
        while (runEnd < to && isBlank(lines[runEnd]!)) {
          runEnd += 1;
        }
        const next = runEnd < to ? lines[runEnd]! : null;
        if (next === null) {
          index = runEnd;
          break;
        }
        const nextRelative = stripIndent(next, baseIndent);
        const nextIndent = indentWidth(nextRelative);
        const nextIsSibling =
          isListItemStart(nextRelative) &&
          nextIndent >= listBaseIndent &&
          listMarkerKind(nextRelative) === listKind;
        const nextIsContent = nextIndent >= lastContentIndent || nextIsSibling;
        if (!nextIsContent) {
          index = runEnd;
          break;
        }
        pendingBlank = true;
        flowParagraphOpen = false;
        index = runEnd;
        continue;
      }

      if (lineIndent < listBaseIndent && isListItemStart(relative)) {
        // A same-kind marker at a shallower column still joins this list;
        // another kind belongs to the enclosing flow.
        if (listMarkerKind(relative) !== listKind) {
          break;
        }
      }

      const item =
        lineIndent < listBaseIndent + 4 && !THEMATIC_BREAK.test(relative)
          ? matchListItem(relative)
          : null;

      // A thematic break at a shallower column than the item's content
      // belongs to the enclosing flow and ends the list.
      if (!item && THEMATIC_BREAK.test(relative) && lineIndent < lastContentIndent) {
        break;
      }

      const isSibling =
        !!item &&
        listMarkerKind(relative) === listKind &&
        (!haveItem || lineIndent < lastContentIndent);
      if (isSibling) {
        pendingBlank = false;
        if (item!.task !== null) {
          // The check character sits one past the opening bracket —
          // original coordinates: leading spaces of the RAW line, marker
          // and padding measured on it.
          const stripped = line.replace(/^ +/, '');
          const bullet = LIST_BULLET.exec(stripped);
          const ordered = LIST_ORDERED.exec(stripped);
          const markerLen = bullet ? bullet[1]!.length : ordered![1]!.length + ordered![2]!.length;
          const rest = stripped.slice(markerLen);
          const padding = markerPadding(rest);
          hits.push({
            at: offsets[index]! + (line.length - stripped.length) + markerLen + padding + 1,
            checked: item!.task === 'checked',
          });
        }
        // The item's content: lines at or past its content column (blanks
        // ride along, lazy text lines ride when the body opened a
        // paragraph) — the region the render recursion re-parses, seeded
        // with the paragraph the item's own body opened.
        const contentIndent = item!.contentIndent;
        const contentColumnAbs = baseIndent + contentIndent;
        let end = index + 1;
        while (end < to) {
          const candidate = lines[end]!;
          if (isBlank(candidate)) {
            // Blanks ride into the content when the run is followed by
            // content at or past the column, or a same-kind sibling
            // (collectList's blank branch).
            let runEnd = end;
            while (runEnd < to && isBlank(lines[runEnd]!)) {
              runEnd += 1;
            }
            const next = runEnd < to ? lines[runEnd]! : null;
            if (next === null) {
              end = runEnd;
              break;
            }
            const nextRelative = stripIndent(next, baseIndent);
            const nextIndent = indentWidth(nextRelative);
            const nextIsSibling =
              isListItemStart(nextRelative) &&
              nextIndent >= listBaseIndent &&
              listMarkerKind(nextRelative) === listKind;
            if (nextIndent >= contentIndent || nextIsSibling) {
              end = runEnd;
              continue;
            }
            break;
          }
          const candidateRelative = stripIndent(candidate, baseIndent);
          const candidateIndent = indentWidth(candidateRelative);
          if (candidateIndent >= contentIndent) {
            end += 1;
            continue;
          }
          if (flowParagraphOpen && !pendingBlank && !startsLazyBlock(candidateRelative)) {
            end += 1; // a lazy paragraph continuation — text, no hits
            continue;
          }
          break;
        }
        walkBlocks(index + 1, end, contentColumnAbs, item!.content.length > 0);
        flowParagraphOpen = endsParagraphOpen(relative);
        lastContentIndent = contentIndent;
        haveItem = true;
        index = end;
        continue;
      }

      // Content of the current item (collectList's content branch): deeper
      // lines, or lazy continuations of the open flow. Both are consumed
      // by the sibling branch's range walk above — this line reaching the
      // loop means the walk stopped short of it, which only happens for a
      // line the content branch would still take. No hits either way (a
      // lazy line is never a marker; deeper lines carry their hits
      // through walkBlocks). Consume it; the flow paragraph follows.
      if (
        haveItem &&
        (lineIndent >= lastContentIndent ||
          (flowParagraphOpen && !pendingBlank && !startsLazyBlock(relative)))
      ) {
        flowParagraphOpen = endsParagraphOpen(relative);
        index += 1;
        continue;
      }
      break;
    }
    return index;
  }
}
