import { describe, expect, it } from 'vitest';
import { FRESH_SCENE_TOOL_PRESELECT, freshSceneAppState } from './fresh-scene';

// The bare stage's one default, pinned at the pure seam: every door that
// feeds a scene into the vendor (the mount, the note-switch feed, the
// remote apply) asks this one function, so "an empty canvas arms the
// pencil" cannot drift between them — the remote apply used to skip it,
// leaving a remotely emptied stage on whatever tool was active.
describe('freshSceneAppState — the bare stage arms the pencil', () => {
  it('an element-less scene gets the pencil, over whatever appState it carried', () => {
    expect(freshSceneAppState({}, 0)).toEqual(FRESH_SCENE_TOOL_PRESELECT);
    expect(freshSceneAppState({ viewBackgroundColor: '#fff' }, 0)).toEqual({
      viewBackgroundColor: '#fff',
      ...FRESH_SCENE_TOOL_PRESELECT,
    });
  });

  it('a scene with elements keeps its appState untouched — the very object', () => {
    const appState = { viewBackgroundColor: '#fff', activeTool: { type: 'text' } };
    expect(freshSceneAppState(appState, 3)).toBe(appState);
  });

  it('the fragment is session-only vocabulary the whitelist never persists', () => {
    expect(Object.keys(FRESH_SCENE_TOOL_PRESELECT)).toEqual(['activeTool']);
    expect((FRESH_SCENE_TOOL_PRESELECT.activeTool as { type: string }).type).toBe('freedraw');
  });
});
