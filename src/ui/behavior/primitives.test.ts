/**
 * The shared interaction primitives, pinned. These are the load-bearing
 * seams the whole UI stands on — one dismissal registry, one rove-focus
 * arithmetic, one single-question dance, one backdrop rule — and until
 * now none of them had a direct test: they were exercised only through
 * the surfaces that use them. The primitives are small on purpose; the
 * tests here are the contract each consumer leans on.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  dynamicLayerRegion,
  registerLayer,
  resetLayersForTests,
  type LayerRegion,
} from './layers';
import { roveFocus } from './rove-focus';
import { createSingleQuestion, type QuestionFace } from './single-question';
import { attachBackdropDismiss } from '../backdrop-dismiss';

beforeEach(() => {
  resetLayersForTests();
  document.body.innerHTML = '';
});

afterEach(() => {
  resetLayersForTests();
});

describe('the layers registry — one sweep, every dismissable', () => {
  function makeRegion(name: string, options: Partial<LayerRegion> = {}): {
    region: LayerRegion;
    state: { open: boolean };
    outside: HTMLElement;
  } {
    const panel = document.createElement('div');
    panel.id = `panel-${name}`;
    const trigger = document.createElement('button');
    trigger.id = `trigger-${name}`;
    document.body.append(trigger, panel);
    const state = { open: false };
    const region: LayerRegion = {
      elements: [trigger, panel],
      isOpen: () => state.open,
      setOpen: (open: boolean) => {
        state.open = open;
      },
      ...options,
    };
    return { region, state, outside: document.createElement('div') };
  }

  it('opening one layer closes every other open layer', () => {
    const a = makeRegion('a');
    const b = makeRegion('b');
    const handleA = registerLayer(a.region);
    const handleB = registerLayer(b.region);

    handleA.open();
    expect(a.state.open).toBe(true);
    handleB.open();
    // The second open swept the first away — two menus can never hang
    // at once (the class of bug the registry exists for).
    expect(a.state.open).toBe(false);
    expect(b.state.open).toBe(true);
  });

  it('a pointer press outside an open layer closes it', () => {
    const a = makeRegion('a');
    const handle = registerLayer(a.region);
    handle.open();

    const elsewhere = document.createElement('div');
    document.body.append(elsewhere);
    elsewhere.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true }),
    );

    expect(a.state.open).toBe(false);
  });

  it('a pointer press INSIDE a layer keeps it — the trigger survives its own click', () => {
    const a = makeRegion('a');
    const handle = registerLayer(a.region);
    handle.open();

    document
      .getElementById('panel-a')!
      .dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));

    expect(a.state.open).toBe(true);
  });

  it('Escape closes every open layer that does not own its Escape', () => {
    const plain = makeRegion('plain');
    const own = makeRegion('own', { handlesOwnEscape: true });
    registerLayer(plain.region);
    registerLayer(own.region);
    plain.state.open = true;
    own.state.open = true;

    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );

    expect(plain.state.open).toBe(false);
    // The music row-menu family closes itself and consumes the key — the
    // registry must not race it.
    expect(own.state.open).toBe(true);
  });

  it('window blur sweeps every open layer', () => {
    const a = makeRegion('a');
    registerLayer(a.region);
    a.state.open = true;

    window.dispatchEvent(new Event('blur'));

    expect(a.state.open).toBe(false);
  });

  it('the click net closes a keyboard-opened menu outside its elements', () => {
    const a = makeRegion('a');
    registerLayer(a.region);
    a.state.open = true; // keyboard-opened: no pointerdown ever fired

    const elsewhere = document.createElement('div');
    document.body.append(elsewhere);
    elsewhere.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(a.state.open).toBe(false);
  });

  it('a detached click target is judged INSIDE — a mid-dispatch re-render cannot dismiss', () => {
    const a = makeRegion('a');
    registerLayer(a.region);
    a.state.open = true;

    const detached = document.createElement('button');
    // Not appended: the tasks hub's month navigation replaces the markup
    // mid-click, and contains() on a detached node answers nobody.
    detached.dispatchEvent(new MouseEvent('click', { bubbles: false }));

    expect(a.state.open).toBe(true);
  });

  it('dynamic regions re-read their elements live', () => {
    const state = { open: false };
    let trigger: HTMLElement = document.createElement('button');
    document.body.append(trigger);
    const region = dynamicLayerRegion(
      {
        isOpen: () => state.open,
        setOpen: (open: boolean) => {
          state.open = open;
        },
      },
      () => [trigger],
    );
    const handle = registerLayer(region);
    handle.open();

    // The row's trigger is REMOUNTED between opens — a new element, same
    // region.
    trigger = document.createElement('button');
    document.body.append(trigger);

    handle.open();
    expect(state.open).toBe(true);
    // A press on the NEW trigger is inside the layer.
    trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(state.open).toBe(true);
  });
});

describe('roveFocus — the one wrap arithmetic', () => {
  function items(n: number): HTMLElement[] {
    return Array.from({ length: n }, (_, i) => {
      const el = document.createElement('button');
      el.dataset.i = String(i);
      document.body.append(el);
      return el;
    });
  }

  it('focuses the item at the index, wrapping at both ends', () => {
    const els = items(3);
    roveFocus(els, 1);
    expect(document.activeElement).toBe(els[1]);
    // ArrowUp on the first item lands on the last.
    roveFocus(els, -1);
    expect(document.activeElement).toBe(els[2]);
    // A step past the end wraps to the first.
    roveFocus(els, 3);
    expect(document.activeElement).toBe(els[0]);
  });

  it('an empty list is a no-op, not a crash', () => {
    expect(() => roveFocus([], 0)).not.toThrow();
  });
});

describe('createSingleQuestion — the one question dance', () => {
  function makeFace(): QuestionFace {
    const dialog = document.createElement('dialog') as HTMLDialogElement;
    const confirm = document.createElement('button');
    const cancel = document.createElement('button');
    document.body.append(dialog, confirm, cancel);
    return { dialog, confirm, cancel };
  }

  it('answers confirm from the confirm button and detaches its listeners', async () => {
    const question = createSingleQuestion<QuestionFace>();
    const face = makeFace();
    const answer = question.ask(face);

    face.confirm.click();
    await expect(answer).resolves.toBe('confirm');

    // Detached: a second click on the shared button answers nothing.
    const second = question.ask(face);
    face.cancel.click();
    await expect(second).resolves.toBe('cancel');
  });

  it('a second ask settles the standing question cancelled — one click, one promise', async () => {
    const question = createSingleQuestion<QuestionFace>();
    const face = makeFace();
    const first = question.ask(face);
    const second = question.ask(face);

    await expect(first).resolves.toBe('cancel');
    // The superseded ask settled; the live one still answers itself.
    face.confirm.click();
    await expect(second).resolves.toBe('confirm');
  });

  it('Escape (the native cancel event) answers cancelled', async () => {
    const question = createSingleQuestion<QuestionFace>();
    const face = makeFace();
    const answer = question.ask(face);

    face.dialog.dispatchEvent(new Event('cancel'));
    await expect(answer).resolves.toBe('cancel');
  });

  it('settleStanding answers the standing question cancelled — the backdrop twin', async () => {
    const question = createSingleQuestion<QuestionFace>();
    const face = makeFace();
    const answer = question.ask(face);

    question.settleStanding();
    await expect(answer).resolves.toBe('cancel');
  });
});

describe('attachBackdropDismiss — the exact backdrop rule', () => {
  function mountedDialog(): HTMLDialogElement {
    const dialog = document.createElement('dialog') as HTMLDialogElement;
    document.body.append(dialog);
    return dialog;
  }

  function pressAndClick(dialog: HTMLDialogElement, clientX: number): void {
    dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX }));
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX }));
  }

  it('a press on the shell landing outside the box dismisses', () => {
    const dialog = mountedDialog();
    let closed = 0;
    attachBackdropDismiss(dialog, () => {
      closed += 1;
    });

    // jsdom's zero rect: x=0 is INSIDE (0..0), x=100 is outside.
    pressAndClick(dialog, 100);
    expect(closed).toBe(1);
  });

  it('a click inside the box (the padding strip) never throws the user out', () => {
    const dialog = mountedDialog();
    let closed = 0;
    attachBackdropDismiss(dialog, () => {
      closed += 1;
    });

    pressAndClick(dialog, 0);
    expect(closed).toBe(0);
  });

  it('a drag that starts on the surface never counts as a backdrop press', () => {
    const dialog = mountedDialog();
    let closed = 0;
    attachBackdropDismiss(dialog, () => {
      closed += 1;
    });

    // The press begins on a child (a selection drag from the surface)…
    const surface = document.createElement('span');
    dialog.append(surface);
    surface.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    // …and the click lands on the dialog, outside the box.
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 100 }));
    expect(closed).toBe(0);
  });
});
