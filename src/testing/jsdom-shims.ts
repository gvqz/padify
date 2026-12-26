/**
 * The jsdom shims, ONE copy (the audit's fixture-module entry: seven
 * files carried near-identical scrollIntoView shims and four carried
 * innerText ones — copy-pasted, so a fix to one was a fix to one).
 *
 * jsdom does not implement either: scrollIntoView depends on a rendering
 * engine, innerText on CSS layout. The app calls both on real paths
 * (the tab switch's reveal, the text projection), and textContent agrees
 * with innerText on every string these suites use.
 *
 * Import-time side effect, on purpose: the shims are idempotent (each
 * define guarded by the same typeof check the copies used), so a file
 * importing this twice — or two files importing it in one worker —
 * still lands exactly one shim.
 */

if (typeof HTMLElement.prototype.innerText === 'undefined') {
  Object.defineProperty(HTMLElement.prototype, 'innerText', {
    get(this: HTMLElement) {
      // A leftover copy's `typeof ... === 'undefined'` probe (or any
      // reflection) reads the property off the PROTOTYPE object itself —
      // not a Node, so the brand check would throw. Answer undefined.
      if (!(this instanceof Node)) return undefined;
      return this.textContent;
    },
    configurable: true,
  });
}

if (typeof Element.prototype.scrollIntoView !== 'function') {
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: () => undefined,
  });
}
