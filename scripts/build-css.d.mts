/**
 * Type declarations for scripts/build-css.mjs, consumed by
 * src/css-bundle.test.ts (tsc maps the `.mjs` import to this `.d.mts`).
 */

export interface CssBundleLink {
  tag: string;
  href: string;
}

export interface CssBundleResult {
  skipped: boolean;
  links: number;
  sourceBytes: number;
  bundleBytes: number;
  href: string | null;
}

export declare function appStylesheetLinks(html: string): CssBundleLink[];

export declare function bundleStyles(distDir: string): Promise<CssBundleResult>;
