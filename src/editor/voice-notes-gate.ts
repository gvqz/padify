/**
 * The eager gate over the voice-notes engine — the thin, katex-free…
 * the thin, voice-FREE seam that keeps the 2,600-line player, recorder
 * and transcription-card UI OFF the boot bundle.
 *
 * WHY A GATE: voice-notes.ts is one module holding three concerns —
 * the recorder session UI, the playback chrome that decorates a note's
 * audio cards, and the transcription ticker states. Notes without
 * audio (the overwhelming majority) never need any of it, yet the
 * static imports (model-port's decorate, the toolbar's record button,
 * app.ts's bar wiring) put all of it on the boot path. The gate owns
 * the module boundary: the engine loads on FIRST USE — a note that
 * actually carries a padify-att audio card, or the record button —
 * and the boot-time wiring (the record bar's buttons, the transcribe
 * ticker subscription) runs from the load itself, exactly once.
 *
 * THE HONEST DEGRADE: a paint whose root has no audio cards pays one
 * querySelectorAll and never loads the chunk. A paint WITH cards
 * loads it on the spot; the bare audio element shows until the figure
 * chrome lands (the stored note renders fine undecorated — the audio
 * element is the storage format, the wrapper is editor chrome).
 *
 * THE LOADED CHECK: every "is a session/player active?" question
 * (tab switch, voice-typing-starting, Escape) can be answered without
 * the module — nothing can be active before the module exists. The
 * gates below answer no-op until the engine is in memory, which is
 * exactly the truth.
 */

/** The voice-notes engine module — never imported statically. */
export type VoiceNotesModule = typeof import('./voice-notes');

let engine: VoiceNotesModule | null = null;
let engineLoad: Promise<VoiceNotesModule> | null = null;

/**
 * Loads the engine exactly once; the deferred boot wiring (the record
 * bar's buttons, the transcribe ticker) rides the load, so the module
 * arrives fully wired the way app.ts used to wire it at boot.
 */
export function ensureVoiceNotes(): Promise<VoiceNotesModule> {
  engineLoad ??= import('./voice-notes').then((module) => {
    engine = module;
    // The boot wiring app.ts used to own, deferred to first need: the
    // record bar's three buttons + the Escape path, and the transcribe
    // phase ticker. Both are idempotent at the module's own level
    // (recordingHooksBound / a single subscription), and this runs once.
    module.initVoiceRecording();
    module.initVoiceTranscriptionUI();
    return module;
  });
  return engineLoad;
}

/** The engine when it is already in memory, null while it loads. */
export function voiceNotesIfLoaded(): VoiceNotesModule | null {
  return engine;
}

/**
 * The paint-time decoration gate: model-port calls this after every
 * paint. No audio cards in the root → nothing to do, nothing to load.
 * Cards present → the engine loads and decorates; a root that was
 * replaced before the load lands is skipped (its own paint re-asked).
 */
export function decorateVoiceNotesWhenPresent(root: HTMLElement): void {
  if (engine) {
    engine.decorateVoiceNotes(root);
    return;
  }
  if (!root.querySelector('audio[src^="padify-att:"]')) {
    return; // the common case: no voice notes, no chunk, no cost
  }
  void ensureVoiceNotes()
    .then((module) => {
      if (root.isConnected) {
        module.decorateVoiceNotes(root);
      }
    })
    .catch(() => {
      /* degraded: the bare stored audio card stays — the chunk never came */
    });
}

/**
 * The tab-switch hook: nothing can be recording or playing before the
 * engine exists — the no-op is the truth, not a compromise. Loaded, it
 * forwards to the engine's own stop-and-cancel path.
 */
export function handleTabSwitchedWhileVoiceActiveGate(): void {
  engine?.handleTabSwitchedWhileVoiceActive();
}
