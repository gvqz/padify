Padify
======

An offline-capable notepad that grew into a full writing workspace: five note
types (plain, rich text, Markdown, task lists, drawings), optional cloud
sync, share links, snapshots, and a built-in music player — while staying
quick, dark-mode enabled and mobile-compatible. Runs entirely in your
browser — notes are stored locally and keep working without a connection.

Built as a Progressive Web App using the [Service Worker API](https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API), so it keeps working even when you're offline.

## Notable features

- Write notes in plain text or with rich formatting, autosaved [locally](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB) in an IndexedDB store (localStorage-compatible fallback included)
- Multiple notes in a sidebar — plus bold, italic, underline and strikethrough that render right in the editor
- **Voice typing** — dictate into the note with the Web Speech API (mic icon or alt/option + v)
- **Optional cloud sync** — create a free account and your notes back up automatically, restoring on any device you sign in on (see [docs/CLOUD_SETUP.md](docs/CLOUD_SETUP.md))
- **Share links** — publish a read-only copy of a note with a chosen expiry (1–90 days) and cancel it at any time (cloud accounts; see [docs/CLOUD_SETUP.md](docs/CLOUD_SETUP.md))
- [Installable](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Developer_guide/Installing) on supported browsers for offline usage
- "Add To Home Screen" on supported mobile devices
- Dark mode
- Writing timer
- Word and character count with note statistics
- **Trash** — deleted notes wait 30 days, restorable from any synced device under the same id (share links survive); "delete forever" propagates everywhere
- **Snapshots** — restore notes from previously saved versions
- **Conflict review** — a note edited on two devices merges automatically when the edits don't overlap; when they do, a badge opens a tracked-changes review (restore my version / keep the current one / keep both)
- **Changed-while-away peek** — opening a note whose words arrived from another device while it sat unopened shows what changed since your last look, marked inline, once
- Keyboard shortcuts for common actions
- Full-screen mode for distraction-free writing
- Optimal line length for a better reading experience
- Floating window (Picture-in-Picture) to take notes on top of other apps
- Multiple notes in **tabs** on the main page, with **bold / italic / underline / strikethrough** formatting that renders right in the editor
- Download notes as **plain text**, **PDF**, **HTML**, and **DOCX**
- Monospaced, serif, handwritten, pixel, typewriter and other writing fonts (eight in total)
- Optional typewriter sound, break reminders, and a built-in music player — song search and playback (local favorites, queue and playlist) — plus a 12-track ambience player (rain, fireside, crickets, …)
- Unicode character picker — 5,400+ symbols, math, arrows, currency, box drawing, braille and emoji with search, favorites and recents (`Ctrl/Cmd + Shift + O`)
- Privacy-focused — nothing is collected, there are no analytics or trackers, and with cloud sync off nothing you type ever leaves the device

## Retired mini tools

The standalone companion-tool pages (Rich Text Notes, Markdown Editor, Voice Notes, Simple Kanban, Text Tools, Text Diff, Teleprompter, Drawingpad, Tasks) have been removed from the app. Their feature references retired into git history (the last copies live at `f2d83e3^:legacyfeatures/`); the rebuilds shipped as note types — Drawingpad is the Drawing note (`docs/DRAWINGPAD_PLAN.md`), Tasks is the Task list — and the two tools not yet rebuilt (Text Tools, Text Diff) are parked on the issue tracker.

## Privacy

Everything stays on your device by default: notes, snapshots, settings. Nothing is collected, no analytics or trackers exist. Cloud sync and share links are strictly opt-in.

Be equally clear about what opting in means: when a user signs in, their notes (and any attachments or shared links they create) are **stored in plaintext on the sync server** — the app owner's self-hosted project (see [docs/CLOUD_SETUP.md](docs/CLOUD_SETUP.md)). Storage is locked to the account and revocable, but it is not end-to-end encrypted: the server operator can read the synced content. Sign out and new edits never leave the device again.

## Running locally

The app is built with TypeScript and Vite — a build (or the dev server) is
required; raw TypeScript sources and build-time HTML includes mean a plain
static file server cannot serve the repo root.

1. Install dependencies with Bun (the lockfile owner) and start the dev server:

   ```bash
   bun install --frozen-lockfile
   bun run dev
   ```

2. Open `http://localhost:3000` in your browser (the dev server proxies
   `/api` to a local API when one is running on `:3041` — see below).

3. Everything works offline-first without the API; to exercise cloud sync,
   share links and the other server-backed features locally, run the Bun
   API server (see `server/` and `docs/CLOUD_SETUP.md`):

   ```bash
   bun server/index.ts
   ```

## License

MIT — see [LICENSE.txt](LICENSE.txt)

## Development

The app is built with [TypeScript](https://www.typescriptlang.org/) and [Vite](https://vitejs.dev/).

```
bun install --frozen-lockfile   # install dependencies from bun.lock (the canonical lockfile)
bun run dev                     # dev server with HMR at http://localhost:3000
bun server/index.ts             # local Bun API on :3041 (cloud/share features; optional offline)
npm run build                   # typecheck + production build into dist/ (+ service worker)
npm run preview                 # serve the production build locally
npm run typecheck               # strict TypeScript check only (Node 26.15.0)
npm run lint                    # eslint (or: npm run lint:fix)
npm run test                    # vitest, single run under Node (do not run under Bun; or: npm run test:watch)
npm run format:check            # prettier check (npm run format writes)
npm run test:e2e                # playwright against a real API (requires bun + chromium)
```

Bun owns installs and the dev/API runtime; Node 26.15.0 runs the tooling and tests.

CI runs typecheck, lint, format check, tests and the production build on
every push and pull request (`.github/workflows/ci.yml`).

### Project layout

- `index.html` — main app entry, references `/src/main.ts`
- `src/` — application code as strict TypeScript modules
  - `src/unicode/` — the character picker (`picker.ts`) and the generated symbol database
- `public/` — static assets copied verbatim to the build (css, fonts, sounds, images, the share viewer)
- `scripts/build-sw.mjs` — post-build step that generates `dist/sw.js` with a precache manifest of every build artifact
- `scripts/gen-unicode-data.mjs` — regenerates `src/unicode/symbols-data.ts` from the Unicode Character Database (`bun run gen:unicode`)

The service worker is generated from the build output, so every hashed asset is
precached automatically. Code-split chunks (the Unicode database, PDF/DOCX
exporters) are fetched on first use, keeping the initial payload small.

## For AI coding agents

If you are an agent (or a human scripting one): read [AGENTS.md](AGENTS.md) first —
it points to [SANDBOX_QUIRKS.md](SANDBOX_QUIRKS.md) (commit identity policy, the
Bun/Node toolchain split, CI shape, token rules, deployment quirks) and
[VISUAL_REVIEW.md](VISUAL_REVIEW.md) (the owner-reviewed UI backlog). Set the
canonical commit email before your first commit; the CI workflow enforces it.
