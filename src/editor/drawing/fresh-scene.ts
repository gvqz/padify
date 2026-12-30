/**
 * The bare stage's one default: a fresh, element-less scene arms the pencil.
 *
 * The vendor's own default tool is selection, and selection on an EMPTY
 * canvas answers a drag with nothing — the hands-on review's "the canvas
 * silently does nothing" find. So every door that feeds a scene into the
 * vendor overlays this fragment when the scene has no elements, and a
 * scene that carries strokes keeps the tool it has (editing what exists is
 * the job there). The tool is session-only by design — scene.ts's
 * whitelist drops `activeTool`, so a stored pick can never fight it and
 * the announce guard never sees it.
 *
 * Vendor-free on purpose (canvas.ts is the one module that knows the
 * vendor exists): the rule is pure, so the surface and the island can
 * both ask it, and a unit test can pin it without loading React.
 */

/** The appState fragment a fresh empty canvas mounts with. */
export const FRESH_SCENE_TOOL_PRESELECT: Readonly<Record<string, unknown>> = {
  activeTool: { type: 'freedraw' },
};

/**
 * The scene's appState with the bare stage's default applied: the pencil
 * when nothing is drawn, the scene's own appState untouched otherwise (the
 * very object, not a copy — nothing downstream re-checks identity, but
 * the untouched path stays free). The fragment wins on an empty stage; a
 * stored pick can never compete, because the whitelist never persists
 * `activeTool`.
 */
export function freshSceneAppState(
  appState: Record<string, unknown>,
  elementCount: number,
): Record<string, unknown> {
  if (elementCount !== 0) {
    return appState;
  }
  return { ...appState, ...FRESH_SCENE_TOOL_PRESELECT };
}
