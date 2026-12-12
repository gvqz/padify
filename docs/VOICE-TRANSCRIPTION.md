# Voice transcription — on-device Whisper for voice notes

*Shipped 2026-12-02; the two-tier upgrade landed 2026-12-03; the
2026-12-12 overhaul rebuilt the engine story per the owner's ask ("the
current architecture and models are broken… heavily research what models
to use… the user should be able to choose the model they want ONCE and
then always change it in settings… most importantly all those models
should work"). The brainstorm chat stays in
`legacyfeatures/transcription brainstorming.txt`; this file is what
actually shipped and why.*

## The decision — on-device, and therefore server-free

Server-side STT (the box or a third-party API) was declined twice over:
privacy (a voice note that leaves the device is a different promise than the
rest of the app) and the incident record (2026-12-01 — the box died once
already; giving it GPU-shaped CPU work or new credentials is how it dies
again). Web Speech API cannot transcribe a saved recording at all — it is a
mic-only API, which is why it stays exactly where it is (live dictation,
`src/voice.ts`) and does not grow this feature.

So: **quantized Whisper, entirely on-device** via Transformers.js 3.8.1 /
ONNX Runtime Web. No server round trip, no new credentials, offline-capable
after the first opt-in download. Since the 2026-12-12 overhaul the registry
(`editor/transcribe-models.ts`) is a LADDER of four rungs — every size
MEASURED from the Hub, every rung on hardware it declares:

| Rung | Repo | Quant | Download | Device |
|---|---|---|---|---|
| Quick | `onnx-community/whisper-tiny` | q8 | ~42 MB | WASM CPU |
| Standard (default) | `onnx-community/whisper-base` | q8 | ~77 MB | WASM CPU |
| Accurate | `onnx-community/whisper-small` | q8 | ~250 MB | WASM CPU |
| Max | `onnx-community/whisper-large-v3-turbo` | fp16 enc + q4 dec | ~1.6 GB | **WebGPU only** |

The Max rung's configuration is the one the onnx-community's own WebGPU
demo runs (fp16 encoder + q4 decoder) — the proven path, not an experiment;
it refuses to offer itself where `navigator.gpu` is absent rather than
downloading 1.6 GB to fail. The self-hosted ORT runtime (`vendor/ort/`,
copied by vite's `copyOrtRuntime`) is the **jsep** build — the same pair of
files covers the CPU path and the WebGPU EP, so no new runtime ships for the
rung.

**Considered and declined** (the research the overhaul asked for, kept so
nobody re-walks it): `distil-small.en` (English-only weights at 326 MB q8 —
heavier than the multilingual small rung it would sit beside, and a
multilingual app must not silently degrade); Voxtral-Mini-3B (GB-scale
memory rent, wrong pipeline shape for a sidecar feature); NVIDIA Parakeet
TDT (genuinely excellent, but its NeMo architecture has no ONNX/
Transformers.js path — upstream issue #1310); whisper-medium (769M params
with a 32-layer decoder, strictly dominated by large-v3-turbo at every
price). The q4 trap noted 2026-12-03 still holds: whisper decoders at q8 are
SMALLER than their q4, so the CPU rungs stay all-q8.

## Choose once — the setting owns every run

The 2026-12-03 chooser opened on every first Transcribe of every recording.
The overhaul's contract: the chooser opens exactly ONCE — the first click a
user ever makes. Its Start writes the setting
(`userChosenTranscribeModel`), every later click just runs, and changing the
engine is a **Settings act** (Preferences → Voice → Transcription engine;
`ui/transcribe-prefs.ts` — the select IS the registry, unavailable rungs sit
disabled with their reason, never silently missing). Legacy keys migrate on
read ('fast' → 'standard'). The error panel's retry and the panel's
Re-transcribe both pay the REMEMBERED engine — the old retry path dropped
its model argument and silently downgraded every retry after an
accurate-engine failure back to the default (fixed with the overhaul). A
remembered-but-unavailable rung (a setting carried from a WebGPU browser)
refuses before any byte moves and offers the chooser to re-pick.

The worker keeps ONE pipeline per rung resident (a rung switch pays its own
download once, then stays warm too), and every sidecar record NAMES the repo
that produced it — the panel's tag ("Via accurate (whisper-small).") makes
the cache honest: an engine change re-runs instead of serving stale words
under a new rung's claim.

## The CSP answer — the part the brainstorm could not have known

This app ships a strict CSP and a build that FAILS on any shipped
`new Function(` (`vite.config.ts`'s `forbidEvalSinks`). A browser STT engine
needs WebAssembly, and WASM needs `'wasm-unsafe-eval'`. Both facts were
verified, not assumed:

- Transformers.js 3.8.1's dist contains **zero eval sinks** — the build gate
  passes with the library bundled (verified on the real build).
- A worker's CSP rides **its own response**, not the page's. The page's
  policy never loosens — `scripts/build-headers.mjs` finds the worker chunk
  BY CONTENT (`padify-transcribe-worker:v1`, the same trick as
  `preloadDrawingChunk`) and pins a path-scoped policy onto exactly that one
  file: `script-src 'self' 'wasm-unsafe-eval'`, `connect-src 'self'` plus the
  ONE network destination the worker has — the Hugging Face Hub named
  exactly (`https://huggingface.co https://*.huggingface.co https://*.hf.co`;
  the resolve endpoints redirect each artifact through CDN subdomains chosen
  at request time — the cdn-lfs family and the Xet bridge under hf.co). The
  worker cannot phone any other host. Both deploy dialects carry it
  (`_headers` + `.htaccess`). WebGPU adds nothing to any policy: the model
  bytes ride the same Hub hosts, the EP rides the same self-hosted jsep
  wasm.

The ORT runtime (the 21 MB jsep wasm + glue) is **self-hosted same-origin**
(`vite.config.ts`'s `copyOrtRuntime` → `dist/vendor/ort/`, dev twin included)
— no CDN ever enters any policy. The service worker runtime-caches
`vendor/ort/` and the worker chunk (never precaches them) — users who never
transcribe never download a byte.

## The shape

```
voice card (rich note)
  └─ chip "Transcribe"  ──click──▶  orchestrator (editor/voice-transcribe.ts)
       │                              ├─ bytes: local store → cloud pull
       │                              ├─ decode+resample 16 kHz mono (main thread)
       │                              └─ worker (editor/padify-transcribe-worker.ts)
       │                                   ├─ transformers.js pipeline, wasm or webgpu
       │                                   └─ chunked 30 s / 5 s stride
       ├─ phase events repaint every live chip (loading %, elapsed, done, error)
       └─ result ──▶ sidecar cache (storage/transcripts.ts, IndexedDB v3)
                        └─ panel: Copy / Insert into note / Re-transcribe
```

- **Worker only** — inference never touches the main thread; decode uses the
  platform's own `AudioContext`/`OfflineAudioContext` pair (main thread has
  them universally; the worker stays a pure engine).
- **Single flight** — one transcription at a time; a second chip click while
  busy CANCELS (model files already fetched stay cached, so a restart is
  cheap). The engine stays warm after a run.
- **The transcript is derived data** — a sidecar row keyed by the attachment
  id, device-local by design: the audio bytes already sync, so any device can
  re-derive the text on its own silicon. It rides neither the cloud sync nor
  the share story (the sanitizer's voice verdict admits only the audio — the
  chip and panel are structurally incapable of entering a stored note; pinned
  by `voice-notes.transcribe.test.ts`).
- **Insert is explicit** — "Insert into note" lands the text through the
  editor's typed ops (undoable, caret-disciplined). Multi-line transcripts
  ride soft `<br>` breaks, not `<p>` blocks — verified against a bare
  fixture (2026-12-03): execCommand's insertHTML REFUSES a caret
  canonicalized into a non-editable atom (a voice card as the note's last
  child owns every "end of note" position) and unwraps `<p>` blocks at any
  text-node caret; the soft break survives both. The parked-caret fallback
  splices a zero-width anchor only to dismiss it again on EVERY exit — the
  2026-12 overhaul closed the leak where a refused insert left the anchor
  in the note.
- **The repaint contract** — the rich surface's paint replaces the whole
  note DOM on every model-made edit (a toolbar format, an undo, a paste).
  The old contract let open panels vanish and playing audio fall silent
  under the reader's fingers. The new one: the panel state is remembered per
  attachment id and the next decoration pass re-opens it; a playing card
  PARKS its position at the disconnect and RESUMES from it on the next
  paint of the same recording. User-intent exits (the pause click, a note
  switch, another card starting) still silence for real.
- **The boot sweep** drops sidecar rows whose recording is gone
  (`sweepOrphanTranscripts`).

## Testing

- Unit: the registry (ladder order, honest sizes, migration, the WebGPU
  gate), the sidecar store (degradation, sweep), the orchestrator (phase
  ladder, single flight, cancel, unavailable bytes, undecodable audio, the
  session fallback), the card chrome (chip states, chooser, choose-once,
  re-run-without-re-ask, the retry engine pin, panel restore, insert, the
  ZWSP leak pin, sanitizer verdict), the build (worker CSP rule in both
  dialects, `vendor/ort` classification). The e2e and the screenshots ride
  `window.__padifyVoiceTranscribeStub` — the real model has no place in CI.
- E2E: the stubbed loop end-to-end (record → choose once → transcribe →
  panel → insert → reload answers from the cache → cancel → re-transcribe
  re-runs the remembered engine → a second recording just runs → the
  Settings pane changes the engine and the next run pays it), plus the
  caret-around-card regressions (typing at the end of a note that ends in a
  card, arrows across it, undo of the typed run keeps the card).
- Real-engine QA (`scripts/voice-transcribe-qa.mjs`): the built app boots
  the worker, loads the self-hosted ORT wasm (200, `application/wasm`, 21.6 MB),
  reaches the model download, and reports failure honestly. The model fetch
  itself could not complete from the dev sandbox — huggingface.co
  rate-limits the IP (429 on every host, mirror included); the first real
  run happens in the owner's browser, where the download is a one-time
  ~42 MB (Quick) to ~1.6 GB (Max). Evidence: `qa/evidence/vt31-*.png`.
- **Issue #173 — CLOSED (2026-12-03).** The `padify-att:` media-src block
  on the hidden hook element (the console spam every voice-note user saw)
  is gone: the decoration sets `preload="none"` on every card pass — the
  browser never probes the unresolvable ref, and the policy never had to
  loosen (the share viewer already set the attribute; playback still rides
  the admitted blob: path). The stored verdict strips the attribute with
  the chrome, so the model never changes and setting it never repaints.

## The deliberate leftovers

- **Language steering** (a preference feeding the pipeline's `language`)
  Whisper auto-detects today; a preference is cheap if takes mix languages.
- **Auto-transcribe on capture** (a preference) — kept out: the first-run
  download must stay an explicit opt-in.
- **WebGPU for the small rungs** — the CPU rungs at fp32/q4 pay MORE
  download for speed only a GPU tier can use; the max rung is the WebGPU
  story, and it ships.
