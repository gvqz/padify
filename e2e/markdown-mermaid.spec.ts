/**
 * Mermaid diagrams — the G4 act, end-to-end: a ```mermaid fence renders
 * the diagram (the preview's hydration pass — parseMermaidToExcalidraw →
 * excalidraw's SVG export) in place of its code fallback, and a diagram
 * that cannot parse keeps the code standing (the reader sees what they
 * wrote, exactly like the share viewer's permanent fallback).
 */
import { expect, test, type Page } from '@playwright/test';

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

    // Give the hydration pass its full window; the parse fails, and the
    // source stays legible in its code block — no diagram, no blank.
    await page.waitForTimeout(3000);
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
});
