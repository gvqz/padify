/**
 * The diagram cache's cap, pinned. The cache was the app's one unbounded
 * session cache — a session of editing distinct diagrams leaked each
 * SVG by construction. The cap rides insert-order eviction; a hit
 * re-seats the entry at the young end, so what's on screen survives a
 * churn of one-off edits elsewhere. Both halves are asserted here
 * against the real conversion engine (the same path the preview's
 * hydration takes).
 */
import { describe, expect, it } from 'vitest';
import { renderMermaidIn, diagramCacheStateForTests } from './mermaid';

function chartSource(n: number): string {
  return `pie showData\ntitle Chart ${n}\n"A": ${n}\n"B": ${n + 1}`;
}

async function hydrate(sources: string[]): Promise<void> {
  const root = document.createElement('div');
  for (const source of sources) {
    const block = document.createElement('div');
    block.className = 'md-mermaid';
    const code = document.createElement('code');
    code.textContent = source;
    block.append(code);
    root.append(block);
  }
  document.body.append(root);
  try {
    await renderMermaidIn(root);
  } finally {
    root.remove();
  }
}

describe('the mermaid diagram cache — bounded, LRU-touched', () => {
  it('evicts the oldest builds once the cap is reached', async () => {
    const sources = Array.from({ length: 30 }, (_, i) => chartSource(i));
    await hydrate(sources);

    const state = diagramCacheStateForTests(sources[0]);
    expect(state.size).toBeLessThanOrEqual(24);
    // The first six builds aged out; the last-built are the ones held.
    expect(diagramCacheStateForTests(sources[0]).holds).toBe(false);
    expect(diagramCacheStateForTests(sources[5]).holds).toBe(false);
    expect(diagramCacheStateForTests(sources[6]).holds).toBe(true);
    expect(diagramCacheStateForTests(sources[29]).holds).toBe(true);
  }, 30_000);

  it('a touched entry outlives the next cap pass — the LRU half', async () => {
    // Fill exactly to the cap.
    const first = Array.from({ length: 24 }, (_, i) => chartSource(100 + i));
    await hydrate(first);
    expect(diagramCacheStateForTests(first[0]).size).toBeLessThanOrEqual(24);

    // Touch the OLDEST entry (a re-render of the note the user is still
    // reading): it re-seats at the young end.
    await hydrate([first[0]]);
    expect(diagramCacheStateForTests(first[0]).holds).toBe(true);

    // One more build pushes the cap again — the oldest UNTOUCHED entry
    // leaves, the touched one stays.
    await hydrate([chartSource(999)]);
    expect(diagramCacheStateForTests(first[0]).holds).toBe(true);
    expect(diagramCacheStateForTests(first[1]).holds).toBe(false);
  }, 30_000);
});
