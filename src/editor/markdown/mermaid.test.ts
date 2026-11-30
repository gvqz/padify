/**
 * Mermaid's own configuration — the `%%{init}%%` pass. The named themes
 * are the user-visible act: a definition that asks `theme: 'forest'` gets
 * mermaid's forest palette (the engine itself drops the name), and the
 * definition's own themeVariables keys still win. The pure half runs here;
 * the engine-riding half (the real parse, the SVG's series variables) runs
 * against the actual conversion library — the same thing the preview's
 * hydration pass calls.
 */
import { describe, expect, it } from 'vitest';
import { parseMermaidToExcalidraw } from '@excalidraw/mermaid-to-excalidraw';
import { MERMAID_THEME_VARIABLES } from './mermaid-themes.generated';
import { mermaidParsePlan, readMermaidInit } from './mermaid';

const GIELLALT_CHART = [
  '%%{init: {"pie": {"textPosition": 0.5},',
  " 'theme':'forest',",
  ' "themeVariables": {"pieOuterStrokeWidth": "5px"}} }%%',
  'pie showData',
  'title Key elements in Product X',
  '"Calcium" : 42.96',
  '"Potassium" : 50.05',
  '"Magnesium" : 10.01',
  '"Iron" :  5',
].join('\n');

describe("readMermaidInit — the definition's own directives", () => {
  it("reads the GiellaLT chart's directive: theme from single quotes, the pie section untouched", () => {
    const init = readMermaidInit(GIELLALT_CHART);
    expect(init.theme).toBe('forest');
    expect(init.fontSize).toBeUndefined();
    expect(init.themeVariableKeys).toEqual(['pieOuterStrokeWidth']);
  });

  it('reads the initialize alias and double-quoted bodies alike', () => {
    expect(readMermaidInit('%%{initialize: {"theme":"dark"}}%%\npie\n"x":1').theme).toBe('dark');
    expect(readMermaidInit('%%{init: {"theme": "neutral"}}%%\npie\n"x":1').theme).toBe('neutral');
  });

  it("later directives win per key — the engine's own merge order", () => {
    const src = '%%{init: {"theme":"forest"}}%%\n%%{init: {"theme":"dark"}}%%\npie\n"x":1';
    expect(readMermaidInit(src).theme).toBe('dark');
  });

  it('malformed config rides along as nothing — the diagram still parses', () => {
    expect(readMermaidInit('%%{init: {theme: forest}}%%\npie\n"x":1').theme).toBeUndefined();
    expect(readMermaidInit('%%{init: not json at all}%%\npie\n"x":1').theme).toBeUndefined();
    expect(readMermaidInit('%%{init: [1,2]}%%\npie\n"x":1').theme).toBeUndefined();
  });

  it('non-config directives (%%{wrap}%%) are not config', () => {
    expect(readMermaidInit('%%{wrap}%%\nsequencediagram\nA->>B: hi').theme).toBeUndefined();
  });

  it('lifts themeVariables.fontSize — the engine reads it from the caller only', () => {
    const init = readMermaidInit(
      '%%{init: {"themeVariables": {"fontSize": "28px"}}}%%\npie\n"x":1',
    );
    expect(init.fontSize).toBe('28px');
    expect(init.themeVariableKeys).toEqual(['fontSize']);
  });
});

describe('mermaidParsePlan — the theme palette rides in ahead of the definition', () => {
  it('a definition without config passes through byte-identical', () => {
    const src = 'pie showData\n"Calcium" : 42.96\n"Potassium" : 50.05';
    const plan = mermaidParsePlan(src);
    expect(plan.input).toBe(src);
    expect(plan.config).toBeUndefined();
  });

  it('an unknown theme passes through too (nothing to translate)', () => {
    const src = '%%{init: {"theme":"solarized"}}%%\npie\n"x":1';
    const plan = mermaidParsePlan(src);
    expect(plan.input).toBe(src);
    expect(plan.config).toBeUndefined();
  });

  it('a named theme prepends its palette directive, the definition intact behind it', () => {
    const plan = mermaidParsePlan(GIELLALT_CHART);
    expect(plan.input.startsWith('%%{init: {"themeVariables":')).toBe(true);
    // The whole original definition rides after the injected directive.
    expect(plan.input.endsWith(GIELLALT_CHART)).toBe(true);
    // Forest's series colors are in the injected palette...
    expect(plan.input).toContain('"pie1":"#cde498"');
    // ...and the injected palette omits the definition's own themeVariables
    // keys — their directive keeps the only pieOuterStrokeWidth in the
    // input (the injected prefix carries none).
    const injected = plan.input.slice(0, plan.input.length - GIELLALT_CHART.length);
    expect(injected).not.toContain('pieOuterStrokeWidth');
  });

  it("the definition's own themeVariables keys are omitted from the palette", () => {
    const src = '%%{init: {"theme":"forest", "themeVariables": {"pie1": "#123456"}}}%%\npie\n"x":1';
    const plan = mermaidParsePlan(src);
    // pie1 is theirs — the injected palette must not carry it, so their
    // value wins the engine's merge (mermaid's override precedence).
    expect(plan.input).not.toContain('"pie1":"#cde498"');
    expect(plan.input).toContain('"pie2"');
  });

  it('the palette directive slots in after a front-matter block, never before it', () => {
    const src = '---\ntitle: A chart\n---\n%%{init: {"theme":"forest"}}%%\npie\n"x":1';
    const plan = mermaidParsePlan(src);
    expect(plan.input.startsWith('---\ntitle: A chart\n---\n')).toBe(true);
    expect(plan.input.split('\n')[3].startsWith('%%{init:')).toBe(true);
  });

  it("fontSize lifts into the caller config — the engine's one reading of it", () => {
    const plan = mermaidParsePlan(
      '%%{init: {"themeVariables": {"fontSize": "28px"}}}%%\npie\n"x":1',
    );
    expect(plan.config).toEqual({ themeVariables: { fontSize: '28px' } });
  });

  it('theme and fontSize together: the palette directive and the config both carry', () => {
    const src =
      '%%{init: {"theme":"neutral", "themeVariables": {"fontSize": "24px"}}}%%\npie\n"x":1';
    const plan = mermaidParsePlan(src);
    expect(plan.input).toContain('"pie1":"#F4F4F4"');
    expect(plan.config).toEqual({ themeVariables: { fontSize: '24px' } });
  });
});

describe("the real engine — a themed chart renders in mermaid's palette", () => {
  /** The pie SVG the hydration pass would build, via the same plan. */
  async function pieSvg(source: string): Promise<string> {
    const { input, config } = mermaidParsePlan(source);
    const { elements, files = {} } = await parseMermaidToExcalidraw(input, config);
    const image = elements.find((el) => el.type === 'image');
    if (image === undefined || !('fileId' in image)) {
      throw new Error("pie did not convert to the engine's image element");
    }
    const file = files[image.fileId as string];
    if (file?.dataURL === undefined) {
      throw new Error('the pie image carries no SVG data');
    }
    return file.dataURL.includes('base64')
      ? Buffer.from(file.dataURL.split(',')[1]!, 'base64').toString('utf8')
      : decodeURIComponent(file.dataURL.replace(/^data:image\/svg\+xml,/, ''));
  }

  it('the GiellaLT forest pie comes out in forest greens, not the engine default', async () => {
    const themed = await pieSvg(GIELLALT_CHART);
    // forest pie1 — mermaid's own computed value, from mermaid-themes.generated.ts
    expect(themed).toContain('--pele-series-1:#cde498');
    // The engine's Vega fallback blue is GONE — that was the untied chart.
    expect(themed).not.toContain('--pele-series-1:#4c78a8');

    // Control: the same chart WITHOUT the theme directive keeps the
    // fallback palette — the engine's fills carry the Vega blue as the CSS
    // variable's fallback, and no palette style rides in at all.
    const bare = await pieSvg(GIELLALT_CHART.replace(/^%%\{[\s\S]*?}%%\n/m, ''));
    expect(bare).toContain('var(--pele-series-1,#4c78a8)');
    expect(/--pele-series-\d+:#/.test(bare)).toBe(false);
  });

  it("the definition's own themeVariables beat the injected palette (override precedence)", async () => {
    const src = `%%{init: {"theme":"forest", "themeVariables": {"pie1": "#123456"}} }%%\npie showData\n"x":1\n"y":2`;
    const svg = await pieSvg(src);
    expect(svg).toContain('--pele-series-1:#123456');
    expect(svg).toContain('--pele-series-2:#cdffb2'); // forest pie2, untouched by them
  });

  it('every theme table entry flows: dark, neutral, default each reach their series colors', async () => {
    for (const [theme, firstSlice] of [
      ['dark', MERMAID_THEME_VARIABLES.dark!.pie1],
      ['neutral', MERMAID_THEME_VARIABLES.neutral!.pie1],
      ['default', MERMAID_THEME_VARIABLES.default!.pie1],
    ] as const) {
      const svg = await pieSvg(`%%{init: {"theme":"${theme}"}}%%\npie showData\n"x":1\n"y":2`);
      expect(svg, theme).toContain(`--pele-series-1:${firstSlice}`);
    }
  });

  it('a themed gitGraph rides the same channel (git0..7 are the git series)', async () => {
    const { input } = mermaidParsePlan(
      '%%{init: {"theme":"forest"}}%%\ngitGraph\n commit id: "one"\n commit id: "two"',
    );
    const { elements, files = {} } = await parseMermaidToExcalidraw(input);
    const image = elements.find((el) => el.type === 'image');
    const file = image && 'fileId' in image ? files[image.fileId as string] : undefined;
    const svg =
      file?.dataURL !== undefined && file.dataURL.includes('base64')
        ? Buffer.from(file.dataURL.split(',')[1]!, 'base64').toString('utf8')
        : file?.dataURL
          ? decodeURIComponent(file.dataURL.replace(/^data:image\/svg\+xml,/, ''))
          : '';
    // forest git0 — hsl with a positive hue, verbatim from mermaid's theme
    expect(svg).toContain(`--pele-series-1:${MERMAID_THEME_VARIABLES.forest!.git0}`);
  });
});
