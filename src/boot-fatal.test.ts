import { beforeEach, describe, expect, it } from 'vitest';
import { resetFatalBootForTests, showFatalBootError } from './boot-fatal';

// C1: the composition root had no net — a throw anywhere in boot left a
// blank page. The fatal surface is the net: an honest overlay built from
// createElement (no stylesheet, no markup-contract dependency), the
// error's own message for the report, and a reload door.

describe('the fatal-boot surface', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    resetFatalBootForTests();
  });

  it('mounts an overlay naming the failure and the safety of local notes', () => {
    showFatalBootError(new Error('initApp exploded'));
    const overlay = document.body.querySelector('#padify-boot-fatal');
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).toContain('Padify could not start');
    expect(overlay!.textContent).toContain('stored locally');
    expect(overlay!.textContent).toContain('initApp exploded');
  });

  it('an Error-less throw still renders (the string, not "[object Object]"-silence)', () => {
    showFatalBootError('plain string failure');
    const overlays = document.body.querySelectorAll('#padify-boot-fatal');
    expect(overlays).toHaveLength(1); // idempotent: one overlay, ever
    expect(overlays[0]!.textContent).toContain('plain string failure');
  });

  it('is idempotent — a second failure never stacks a second overlay', () => {
    showFatalBootError(new Error('one'));
    showFatalBootError(new Error('two'));
    expect(document.body.querySelectorAll('#padify-boot-fatal')).toHaveLength(1);
  });
});
