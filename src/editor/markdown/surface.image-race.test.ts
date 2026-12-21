/**
 * The insert-image race, pinned. `insertMarkdownImageFiles` awaits per
 * file while the user can switch notes; the guard added with it refuses
 * the late edit when the surface it captured is no longer the live one —
 * the images no longer land in a detached textarea silently; the user
 * hears why instead.
 *
 * note-images is mocked so one file's prepare can be resolved BY HAND,
 * after the surface has already moved on — the exact interleaving the
 * guard exists for (the module's real prepare is injectable for its own
 * tests, but surface.ts calls it bare, so the mock rides the module).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PreparedImage, PrepareImageResult } from '../note-images';

const gate = vi.hoisted(() => ({
  deferred: null as ((result: PrepareImageResult) => void) | null,
}));

vi.mock('../note-images', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../note-images')>();
  return {
    ...actual,
    prepareImageAttachment: vi.fn(
      () =>
        new Promise((resolvePrepare) => {
          gate.deferred = resolvePrepare;
        }),
    ),
  };
});

vi.mock('../../ui/toast', () => ({
  showToast: vi.fn(),
}));

import { MarkdownNoteSurface, insertMarkdownImageFiles } from './surface';
import { showToast } from '../../ui/toast';
import { gateAttachmentAudioPreload, stripPresentationAudioPreload } from '../model/document';

function prepared(id: string, name: string): PreparedImage {
  return { id, name, mime: 'image/png', blob: new Blob() };
}

describe('insertMarkdownImageFiles — the mid-await note switch', () => {
  let firstHost: HTMLElement;
  let secondHost: HTMLElement;

  beforeEach(() => {
    vi.clearAllMocks();
    gate.deferred = null;
    document.body.innerHTML = '';
    const toast = document.createElement('div');
    toast.id = 'toast';
    document.body.append(toast);
    firstHost = document.createElement('div');
    document.body.append(firstHost);
    secondHost = document.createElement('div');
    document.body.append(secondHost);
  });

  afterEach(() => {
    // Leave the module's `live` pointing at nothing: the last display
    // below is torn down by removing the hosts, and the next test file
    // boots its own surfaces fresh.
    document.body.innerHTML = '';
  });

  it('refuses the late edit when the surface remounted while the file prepared', async () => {
    new MarkdownNoteSurface().display(firstHost, { content: 'before', noteType: 'markdown' });
    const firstTextarea = firstHost.querySelector<HTMLTextAreaElement>('textarea');
    expect(firstTextarea).not.toBeNull();

    // The insert starts against the FIRST surface; the prepare promise
    // stays pending until the test resolves it by hand.
    const pending = insertMarkdownImageFiles([new File([], 'slow.png', { type: 'image/png' })]);
    expect(gate.deferred).not.toBeNull();

    // The note switches: the old host stands down (its DOM detached) and
    // a fresh surface mounts elsewhere — `live` now points past the
    // captured textarea.
    firstHost.remove();
    new MarkdownNoteSurface().display(secondHost, { content: 'other note', noteType: 'markdown' });
    const secondTextarea = secondHost.querySelector<HTMLTextAreaElement>('textarea');
    expect(secondTextarea).not.toBeNull();

    // The file finishes preparing — after the switch.
    gate.deferred?.({ ok: true, image: prepared('slow00000001', 'slow.png') });
    await pending;

    expect(firstTextarea?.isConnected).toBe(false);
    expect(firstTextarea?.value).toBe('before');
    expect(secondTextarea?.value).toBe('other note');
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(showToast).mock.calls[0]?.[0]).toContain('switched');
  });

  it('still inserts when the surface never moved — the guard is not a veto', async () => {
    new MarkdownNoteSurface().display(firstHost, { content: 'stable', noteType: 'markdown' });
    const ta = firstHost.querySelector<HTMLTextAreaElement>('textarea');
    expect(ta).not.toBeNull();

    const pending = insertMarkdownImageFiles([new File([], 'quick.png', { type: 'image/png' })]);
    gate.deferred?.({ ok: true, image: prepared('quick0000001', 'quick.png') });
    await pending;

    expect(ta?.value).toContain('padify-att:quick0000001');
    expect(showToast).not.toHaveBeenCalled();
  });
});

describe('the attachment-audio preload gate — one spelling, both directions', () => {
  it('gates padify-att audio and leaves other audio alone (storage → DOM)', () => {
    const tpl = document.createElement('template');
    tpl.innerHTML =
      '<audio src="padify-att:voicenote01"></audio><audio src="https://example.com/x.mp3"></audio>';
    gateAttachmentAudioPreload(tpl.content);
    const audios = [...tpl.content.querySelectorAll('audio')];
    expect(audios[0]?.getAttribute('preload')).toBe('none');
    expect(audios[1]?.getAttribute('preload')).toBeNull();
  });

  it('strips the presentation gate for serialize (DOM → storage)', () => {
    const tpl = document.createElement('template');
    tpl.innerHTML =
      '<audio preload="none" src="https://example.com/x.mp3"></audio><audio src="padify-att:y"></audio>';
    stripPresentationAudioPreload(tpl.content);
    expect(tpl.content.querySelector('audio[preload="none"]')).toBeNull();
  });

  it('round-trips: gate then strip returns the ungated storage shape', () => {
    const storage = '<audio src="padify-att:roundtrip00"></audio>';
    const tpl = document.createElement('template');
    tpl.innerHTML = storage;
    gateAttachmentAudioPreload(tpl.content);
    expect(tpl.innerHTML).toContain('preload="none"');
    stripPresentationAudioPreload(tpl.content);
    expect(tpl.innerHTML).not.toContain('preload');
  });
});
