# Voice transcription — on-device Whisper for voice notes

*Shipped 2026-12-02. The decided direction of issue #174, rebuilt with real
repo context per the owner's ask ("the original brainstorm was not made with
much context to the repo"). The brainstorm chat stays in
`legacyfeatures/transcription brainstorming.txt`; this file is what actually
shipped and why.*

## The decision — on-device, and therefore server-free

Server-side STT (the box or a third-party API) was declined twice over:
privacy (a voice note that leaves the device is a different promise than the
rest of the app) and the incident record (2026-12-01 — the box died once
already; giving it GPU-shaped CPU work or new credentials is how it dies
again). Web Speech API cannot transcribe a saved recording at all — it is a
mic-only API, which is why it stays exactly where it is (live dictation,
`src/voice.ts`) and does not grow this feature.

So: **quantized Whisper, entirely on-device** — `onnx-community/whisper-base`
(multilingual, q8, ~77 MB downloaded once, cached by the browser's Cache
Storage) via Transformers.js 3.8.1 / ONNX Runtime Web. No server round trip,
no new credentials, offline-capable after the first opt-in download.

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
  file: `script-src 'self' 'wasm-unsafe-eval'`, `connect-src 'self' https:`
  (the model host). Both deploy dialects carry it (`_headers` + `.htaccess`).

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
       │                                   ├─ transformers.js pipeline, q8, WASM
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
  editor's typed ops (undoable, caret-disciplined). The note body stays
  user-owned until the user says otherwise. The panel's hint ("Machine
  transcript — check it before you keep it") is issue #174's trust affordance.
- **The boot sweep** drops sidecar rows whose recording is gone
  (`sweepOrphanTranscripts`).

## Testing

- Unit: the sidecar store (degradation, sweep), the orchestrator (phase
  ladder, single flight, cancel, unavailable bytes, undecodable audio, the
  session fallback), the card chrome (chip states, panel, insert, sanitizer
  verdict), the build (worker CSP rule in both dialects, `vendor/ort`
  classification). The e2e and the screenshots ride `window.__padifyVoiceTranscribeStub`
  — the real model has no place in CI.
- E2E: the stubbed loop end-to-end (record → transcribe → panel → insert →
  reload answers from the cache → cancel).
- Real-engine QA (`scripts/voice-transcribe-qa.mjs`): the built app boots the
  worker, loads the self-hosted ORT wasm (200, `application/wasm`, 21.6 MB),
  reaches the model download, and reports failure honestly. The model fetch
  itself could not complete from the dev sandbox — huggingface.co
  rate-limits the IP (429 on every host, mirror included); the first real
  run happens in the owner's browser, where the download is a one-time
  ~77 MB. Evidence: `qa/evidence/vt31-*.png`.
- A known pre-existing console error (the `padify-att:` media-src block on
  the hidden hook element) surfaced again in QA — that is issue #173's
  ledger, not this feature's; playback rides the admitted blob: path.

## The deliberate leftovers

- **WebGPU lane** (encoder fp32 + decoder q4, several times faster, ~206 MB)
  is a real upgrade path but doubles the download story for one browser —
  parked until real usage asks.
- **Language steering** (a preference feeding the pipeline's `language`)
  Whisper auto-detects today; a preference is cheap if takes mix languages.
- **Auto-transcribe on capture** (a preference) — kept out: the first-run
  download must stay an explicit opt-in.
