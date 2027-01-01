/**
 * The slice of jsdom the simulator uses, declared locally: the repo carries
 * no @types/jsdom (vitest reaches jsdom through its own environment, typed
 * loosely), and the root typecheck walks this directory. Only the members
 * the harness touches are declared; anything else is a type error here,
 * which is the point.
 */

declare module 'jsdom' {
  export interface JSDOMOptions {
    url?: string;
    pretendToBeVisual?: boolean;
  }

  export class JSDOM {
    constructor(html?: string, options?: JSDOMOptions);
    readonly window: Window;
  }
}
