/**
 * Mermaid diagrams — the G4 act, end-to-end: a ```mermaid fence renders
 * the diagram (the preview's hydration pass — parseMermaidToExcalidraw →
 * excalidraw's SVG export) in place of its code fallback, and a diagram
 * that cannot parse keeps the code standing (the reader sees what they
 * wrote, exactly like the share viewer's permanent fallback).
 */
import { expect, test, type Page } from '@playwright/test';

import { useZeroPageErrorBar } from './helpers';
useZeroPageErrorBar();

async function bootSource(page: Page, content: string): Promise<void> {
  await page.goto('/');
  await page.locator('#addTabTypeMenu').click();
  await page
    .locator('#addTabTypeMenuPopover .tab-type-menu-item', { hasText: 'Markdown note' })
    .click();
  // Split mode: the preview pane renders beside the source (the diagram
  // hydrates there — a source-only view carries no preview to hydrate).
  await page.locator('[data-md-view="split"]').click();
  const source = page.locator('#note .markdown-source');
  await expect(source).toBeVisible();
  await source.fill(content);
  // The pane announces on input; the debounced preview re-render follows.
  await expect(page.locator('#note .markdown-preview .md-mermaid')).toBeVisible({
    timeout: 10_000,
  });
}

test.describe('markdown mermaid — the diagram act', () => {
  test('a mermaid fence hydrates into a diagram; the code fallback stands until it lands', async ({
    page,
  }) => {
    await bootSource(page, '```mermaid\ngraph TD; A[Start] --> B{Choice}; B --> C[End];\n```');

    const container = page.locator('#note .markdown-preview .md-mermaid');
    await expect(container).toBeVisible();

    // The fallback is the fence's own code block — visible immediately.
    await expect(container.locator('code.language-mermaid')).toBeVisible();

    // Hydration swaps the code for the diagram (the engines ride a lazy
    // chunk on their first load — the wait covers the parse + export).
    await expect(container.locator('svg')).toBeVisible({ timeout: 15000 });
    await expect(container.locator('code.language-mermaid')).toHaveCount(0);

    // The diagram is a real excalidraw export: an SVG carrying the
    // scene's shapes (three nodes' worth of geometry), sized to its card.
    const box = await container.locator('svg').boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThan(0);
    expect(box!.height).toBeGreaterThan(0);
  });

  test('a diagram that cannot parse keeps its code fallback standing', async ({ page }) => {
    await bootSource(page, '```mermaid\ngraph TD; this is not a diagram <<<\n```');

    const container = page.locator('#note .markdown-preview .md-mermaid');
    await expect(container).toBeVisible();

    // The parse fails, and the source stays legible in its code block —
    // no diagram, no blank. The failure itself is the wait: the block
    // stamps data-mermaid-failed when hydration's attempt rejects, so
    // the test polls the observable instead of sleeping a fixed 3000ms
    // that raced the slowest runner.
    await expect(container).toHaveAttribute('data-mermaid-failed', '1', { timeout: 15_000 });
    await expect(container.locator('code.language-mermaid')).toBeVisible();
    await expect(container.locator('svg')).toHaveCount(0);
  });

  test('editing the diagram rebuilds it (the cache keys on source)', async ({ page }) => {
    await bootSource(page, '```mermaid\ngraph TD; A --> B;\n```');
    const container = page.locator('#note .markdown-preview .md-mermaid');
    await expect(container.locator('svg')).toBeVisible({ timeout: 15000 });

    // Mark the built SVG; a changed source must replace it with a fresh
    // one (the stale mark cannot survive the container's replacement —
    // the re-render re-emits the fence's code, hydration rebuilds).
    await container.locator('svg').evaluate((el) => el.setAttribute('data-stale', '1'));

    const source = page.locator('#note .markdown-source');
    await source.fill('```mermaid\ngraph TD; A --> B;\nB --> C;\nC --> D;\nD --> A;\n```');
    await expect(container.locator('svg:not([data-stale])')).toBeVisible({ timeout: 15000 });
    await expect(container.locator('svg[data-stale]')).toHaveCount(0);
  });

  test("a chart that asks for a named theme renders in that theme's palette", async ({ page }) => {
    // The GiellaLT reference chart: `theme: 'forest'` is config the engine
    // itself drops — the pass translates the name to mermaid's own palette
    // (mermaid-themes.generated.ts) ahead of the definition's directives.
    await bootSource(
      page,
      [
        '```mermaid',
        '%%{init: {"pie": {"textPosition": 0.5}, \'theme\':\'forest\',',
        ' "themeVariables": {"pieOuterStrokeWidth": "5px"}} }%%',
        'pie showData',
        'title Key elements in Product X',
        '"Calcium" : 42.96',
        '"Potassium" : 50.05',
        '"Magnesium" : 10.01',
        '"Iron" :  5',
        '```',
      ].join('\n'),
    );

    const container = page.locator('#note .markdown-preview .md-mermaid');
    await expect(container.locator('svg')).toBeVisible({ timeout: 15000 });
    await expect(container.locator('code.language-mermaid')).toHaveCount(0);

    // Forest's pie1 — mermaid's own computed value — is in the pie the
    // reader sees. The pele SVG may ride inside the excalidraw export
    // either inlined or as an embedded image's data URL; both carry it.
    const themed = await container.locator('svg').evaluate((el) => {
      const markup = el.outerHTML;
      if (markup.includes('cde498')) {
        return markup;
      }
      for (const image of [...el.querySelectorAll('image')]) {
        const href =
          image.getAttribute('href') ??
          image.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ??
          '';
        const comma = href.indexOf(',');
        if (comma === -1) {
          continue;
        }
        const body = href.slice(comma + 1);
        const text = href.includes('base64') ? atob(body) : decodeURIComponent(body);
        if (text.includes('cde498')) {
          return text;
        }
      }
      return markup;
    });
    expect(themed).toContain('#cde498');
  });
});
