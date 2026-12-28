# Music: the decisions ahead — a deep brainstorm

**Why this document:** the owner asked for maximum song coverage, the fastest possible perceived play, and visuals that stay simple no matter how much machinery lives underneath — with nothing assumed to be right just because a previous analysis said so. This is the decision record: every open question framed as a real decision, with options, my recommendation, and what it costs. Nothing here is the source of truth; it's the best map I can draw.

**What it draws on:** the full architecture (engine, resolver, providers, queue, autoplay, taste, caches, sync), every music issue in the tracker (#100–104, #109, #112, #117, #129, #132, #180, #186, #196), docs/CLOUD_SETUP.md's yt-dlp ladder, the Apple Music comparison, the owner's direction (box stays lean, no ML on the server, never a 30-second preview pretending to be a song, never the wrong song), and fresh reading of the code (`server/music.ts` 3,624 lines; `FREE_QUEUE_CAP = 200`; `YT_RACE_HEADSTART_MS = 3,500`; resolve cache 3h; charts 6h; prefetch at 15%/50%).

---

## Owner decisions — 2026-12-25

The owner read the brainstorm and ruled on the open questions. Recorded here so the next music PRs link to one place:

1. **JioSaavn: removed.** "Seemed pretty bad" — the call was the one this document recommended, and it shipped the same day (the resolver, the DES-keyed URL decrypt, the `_96`→`_320` surgery, the `'saavn'` source tag — all gone from `server/music.ts`; SoundCloud + Audius remain the HTTP fallback rungs). The coverage cost (Bollywood) is accepted.
2. **The chooser's threshold is a fine line** — the owner's words. Working answer until telemetry says otherwise: **explicit taps** autoplay the best gate-passing candidate with a visible "Not this song? Fix it" affordance for ~10s (coverage-feeling wins); **autoplay** is strict — high-confidence plays, medium offers the chooser, low refuses. The split is the point: a user's tap is already intent; the algorithm's pick must prove itself.
3. **Storage isn't a real problem once users can manage it** — D10's shape is settled: pin-for-offline gets a user-visible budget inside the storage/settings surface (meter + cap the user can change), not a hidden hard limit. The 128 MB disk-cache default stays as the *default*, not the ceiling.
4. **Adventurousness: one slider, not a settings city.** The owner wavered ("maybe… or maybe not") — the honest resolution is that the Quiet↔Adventurous control is already the third of the visual contract's three settings (volume, crossfade, adventurousness), it is one range input, and it is trivially removable if nobody touches it. Ship it with the mid default (50/30/20 familiar/adjacent/discovery); revisit only if usage says nobody moves it.
5. **Autoplay stays on by default** — today's always-on + first-time toast is the answer, not the question.

Everything else stands as sequenced in §9; "I agree with a lot of what you said" is recorded as directional ratification of the prime directive and the sequencing, not a blank check for every line.

## The ladder, shipped so far (2026-12-25, session II)

| Rung | Status |
|---|---|
| D13 sink hiccup (#196) | **Shipped** (`60b6f7b`) — the clock is the discriminator; issue closed |
| D1 preview removal | **Shipped** (`60b6f7b`) — the honest no, the preview mode/seek cap/bar chip all gone |
| D2-lite client duration check | **Shipped** (`60b6f7b`) — half-the-catalog-length sources never become audible |
| D3 persistent source mapping | **Shipped** (`ce5a5b0`) — `track_sources`; repeat plays re-enter the same recording |
| D7 adaptive race | **Shipped** (`ce5a5b0`) — headstart 3.5s → 1.75s; remembered HTTP sources never race |
| D15 docs sweep | **Shipped** (`7072f08`) — the proxy tells the truth; preview claims retire to history |
| D6 providers | **Shipped** (`3317ba3` removal + `006284d` probation) — JioSaavn gone; 3-strike benching, capabilities says degraded |
| D9 crossfade setting | **Shipped** (`129f71a`) — Off/Short/Normal in the bar; no fade within a seeded context |
| D14 storefront from locale | **Shipped** (`3f89ec2`) — the catalog speaks to the listener's region (the artist-picker/seed halves stay behind D4/D5) |
| **D2-full identity gate + chooser** | **Next** — the correctness ceiling; week-class resolver work |
| **D4 queue model** | **Next** — the structural unlock; the largest client refactor |
| **D5 lanes + feedback + reasons** | After D4 |
| **D8 perceived-speed package** | After D4 (view-warming, optimistic tap states, first-audio ratchet) |
| **D10 offline pins** | After D4 (the user-managed storage budget, per the owner's decision) |
| D11 Last.fm | Parked (the owner's call stands) |
| D12 sidebar mini-player | Parked until after D4/D5 |

---

## 0. The one-paragraph state of things

Padify's music feature is architecturally serious: three cache layers (server URL cache, RAM blobs, IndexedDB disk), a deduplicated resolver with a fallback race, alternates, retries, a signed proxy for IP-bound/HLS streams, a taste log, weighted shuffle, crossfade, Media Session, cloud sync with tombstoned merges. Its two structural weaknesses are (1) **it cannot promise the right recording** — ranking by duration/Topic-channel/views trusts the search engine's order, so a cover, sped-up edit, or wrong upload with a coincidentally close length wins silently; and (2) **perceived latency is dominated by the resolve step** it works so hard to hide. Every other problem (queue self-fill, cold-start bias, preview fallback, provider rot) is downstream of those two.

## 1. The prime directive — pick it, then say it out loud

Before any individual decision, the feature needs ONE sentence everyone codes against. My proposal:

> **Padify plays the right song or says it couldn't — never a wrong song, never a preview pretending to be one — and it makes the right song feel instant.**

That sentence contains the ranking of the owner's two goals when they collide: coverage and speed are both maximized *subject to* correctness. The rest of this document is about getting coverage and perceived speed as close to the ceiling as that constraint allows — and the ceiling is higher than "some songs are just unavailable," because most unavailability today is *machinery* (search-order trust, cache expiry re-ranking, provider rot, race timings), not *reality*.

## 2. Coverage — how to actually maximize it

Coverage today = "YouTube search ranked well enough, SoundCloud/Audius/JioSaavn raced behind a 3.5s head start, preview if all else fails." Each layer loses songs for a different, fixable reason.

### 2.1 The identity gate (the biggest coverage AND correctness win — they are the same project)

Replace "rank candidates and pray" with "only verified matches may play."

- **Title**: normalized exact match after stripping filler tokens (Official Video/Audio, HD, Lyrics, Remaster, Visualizer, Prod. by…).
- **Artist**: catalog artist or an explicitly billed collaborator; for non-Topic uploads the channel must agree with the artist (a "Topic" or official-artist channel is itself strong evidence).
- **Version tokens are hard constraints**: live / remix / acoustic / instrumental / cover / karaoke / slowed / sped up / nightcore / 8d / slowed+reverb reject the candidate unless the catalog title itself asks for that version.
- **Duration**: tight tolerance vs. catalog duration (calibrate on real samples; catch edits and previews without rejecting harmless padding). Catalog rows with no duration need a stronger signal (exact title on the artist's own channel) or fall to the chooser.
- **Client-side second opinion**: on `loadedmetadata`, compare the audio element's real duration with the catalog's expected duration; a 30s file for a 4-minute song is rejected before it's ever audible, at zero server cost.

What this buys on coverage: the resolver can finally *accept the second and third candidates* it already fetches, because it knows which ones are safe. Today a flaky top result poisons the track; with a gate, the alternate list becomes real coverage. Wrong-song and unavailable-song counts both drop.

**The chooser is coverage, not a failure state.** When confidence is genuinely ambiguous, the row offers "Pick the match" (title · channel · duration) and remembers the choice. A human's one tap is worth more than any scoring tweak — and every resolved-by-human mapping permanently widens coverage for that track.

### 2.2 Providers — bench them on evidence, not vibes

| Provider | My read | Decision |
|---|---|---|
| YouTube (yt-dlp) | The catalog. Keep; make it stricter and *less used per play* (see §3.2). | Keep |
| Audius | Official API, real stream endpoint, indie/electronic niche. The best-behaved fallback. | Keep, first-class fallback |
| SoundCloud | Scraped client_id, unofficial, HLS-through-proxy is heavy for the small box; identity is hard (remix sea). But official-artist uploads DO pass an identity gate, which is exactly the case where it adds coverage. | Keep behind the gate; drop it the day the scraped client_id breaks twice in a quarter — it's on probation, not trusted |
| JioSaavn | Undocumented endpoint, hard-coded decryption, `_96`→`_320` string surgery. Highest fragility and ToS risk in the stack. | **Recommend remove.** If the owner wants maximum regional coverage, keep it quarantined: gate + a per-provider health probe + self-benching, and accept it may die any week. My honest recommendation is that the legal/fragility profile isn't worth the coverage. |

Self-benching (the general rule): every provider answers a periodic health probe (a known track it should find + stream). Three consecutive failures ⇒ benched for N hours, `/api/music/capabilities` reports degraded honestly, and the UI says "some sources are having trouble" instead of pretending. Dead providers cost latency today because they're still raced.

### 2.3 The catalog side (coverage starts before audio)

- **Storefront from locale**, not the US feed for everyone (`navigator.language`/region → `us/gb/fr/de/…` mapping already exists as a storefront list).
- **Search fallback stays**: iTunes failing over to the YouTube-facing search is good coverage behavior — but its rows must carry the YouTube identity so they skip re-matching later.
- **"Search by title" is a feature, not a fallback**: users who know exactly what they want (an obscure remix that WILL fail the gate against an iTunes row) should have the direct path as a first-class door, because there the user's pick IS the verification.

### 2.4 What we do NOT chase

- Lyrics, music videos, editorial playlists, social, Lossless/spatial — none of these are coverage of *songs the user can hear*, which is the goal. They're feature parity items (§7), parked.
- More providers. The marginal provider adds less than the gate does. Free-tier APIs that require keys add ops burden on a hands-off box; Audius is the exception because it's keyless and official.

## 3. Perceived speed — the real budget, and where it goes

Measure-able plan, from the user's finger to sound:

| Path | Today (approx.) | After |
|---|---|---|
| Cached blob (this device) | ~instant | instant (unchanged — this is the gold standard) |
| Server URL-cache hit (repeat on new device) | ~0.3–1s | same, but **many more hits** (see 3.2) |
| Cold resolve | 4–10s+ (search + extract + probe, headstart 3.5s) | 1.5–3s typical, hard-capped by the chooser |

### 3.1 Make the wait *feel* shorter (cheap, do regardless)

- **Optimistic tap state**: the row's play affordance flips to a live "Finding it…" state the instant it's tapped — the app visibly started; it's not dead. Today the first visible feedback is the toast/row-change late in the ladder.
- **The progress bar is not a loading bar.** Never show a spinner doing nothing; show the resolve ladder's current rung ("matching… → verifying… → starting…"). Honesty reads as speed.
- **First sound as the only metric that matters**: instrument time-to-first-audible-sample in the perf lab and ratchet it like the coverage ratchet.

### 3.2 Kill the cold-resolve cost structurally (the biggest win available)

**Persist the chosen source, refresh only the URL.** Today `music_resolutions` caches the *stream URL* for 3 hours; after expiry the track is *re-searched and re-ranked*, which is both slow and the source of playback inconsistency (same song, different upload each time).

Split into two lifetimes:

- `track_sources`: catalog key → {provider, provider id, expected duration, evidence, chosen_at} — **long-lived** (months; re-verified only if it dies).
- `music_resolutions`: source → signed stream URL — 3h, as today (safely under googlevideo URL lifetime).

Every repeat play, every second device, every shuffle revisit becomes a URL-refresh instead of a search. This one change moves the majority of "plays" into the URL-hit bucket — the perceived-speed ceiling rises for the whole feature. It also makes playback *consistent* (the same recording every time), which is itself a correctness win.

**Adaptive race headstart.** 3.5s of guaranteed YouTube head start is a long time to hold a fallback answer hostage. Make it adaptive: ~1.5–2s on first plays (speed favors the user), ~0 for tracks whose *remembered* source is an HTTP provider (no reason to re-race YouTube when the user has been listening to the Audius copy all week). Revisit with real telemetry.

### 3.3 Warm the world before the tap

- Keep 15%/50% prefetch (it's good).
- Add **view-warming**: when a list is open (search results, playlist, chart), the top N *visible* rows warm the resolve cache in the background, throttled (1–2 concurrent, paused on `saveData`, paused when the music surface is closed). The first tap on the first visible song should almost always be a warm hit. **Careful**: warming resolves URLs, never audio bytes — no bandwidth.
- **Ambience stays local** (already perfect: zero network, instant).

### 3.4 Perceived speed is also *emotional*

- **Never stall the queue**: if the next track isn't ready at end-of-track, start the *second* next one and slide the unready track to "still finding…" — a queue that keeps moving reads as fast even when a resolve is slow. (Needs the queue rewrite's model to do cleanly.)
- Crossfade stays opt-in-ish (default short; §6 D9) — forced 2.5s fades on gapless albums read as *slowness*.

## 4. The queue — model it like the user thinks

The single array (start-list + adds + 200 autoplay rows, all mixed) is the root of the queue's weirdness. Model intent explicitly:

```
history        — what actually played (truthful Previous)
current        — the row playing
user queue     — "play next"/"add to queue" (the user's explicit order)
context        — the list being traversed (playlist/album/chart/search)
autoplay tail  — 1–3 generated rows, ephemeral, clearly marked, rotated
```

- Playing a list starts the *context* at that row; the rest of the list follows naturally.
- Autoplay picks live ONLY in the tail, generated on demand, **never persisted into the 200-row queue** — this kills the self-kill bug (`appendAutoplayPick` refusing at `FREE_QUEUE_CAP`) and the cross-session autoplay mud.
- The UI is still ONE simple list — sections, not tabs: "Now playing / Up next (yours) / From {playlist} / Picked for you." Complexity underneath, one list on top.
- Repeat applies to the user's set (context + queue), not the tail. Shuffle = one fixed order per set (persisted), not a taste-weighted re-roll (taste weighting belongs to autoplay — shuffle should mean shuffle).
- Previous walks real history; the >3s = restart rule is right, keep it.
- One next-track decision function, shared by next/prefetch/crossfade/end-of-track (the "one plan, four consumers" bug class dies).

## 5. Autoplay & taste — smarter without a model, on the user's device

Keep the local, explainable arithmetic — the box stays lean, and the owner explicitly doesn't want ML infrastructure. What changes:

- **Lanes, not score soup** (the heart-vs-related-+18 imbalance fix): pick a lane first, then a track. `Familiar` (favorites, high affinity) / `Adjacent` (related, session artists) / `Discovery` (unheard, related-weighted) — default mix roughly 50/30/20, user-tunable (Quiet ↔ Adventurous). A heart competes only inside Familiar, where it belongs.
- **Random tie-breaks everywhere** — the cold-start chart-order bias and the stable-sort pool bias both die with one line of jitter.
- **Explicit feedback beats inference**: "Not for me" (track), "Less like this artist" (artist), "More like this" (seeds a lane), "Reset recommendations." A skip at 26% is not the same as a skip at 90% — record *why* the track ended (user-next vs natural end vs interrupt).
- **Show the reason** — "Because you finished X", "New from an artist you played tonight" — one quiet line; autoplay becomes legible instead of magical.
- **Sync honesty**: taste counters merge by max today (two devices undercount). Decide: accept (privacy-simple) or merge additively with a last-writer-wins tiebreak. Also fix the comment drift: taste data DOES ride cloud sync; the UI and docs must say so.

## 6. The decision list (the owner's part)

Each with my recommendation and what it costs. The order is my recommended execution order.

| # | Decision | My recommendation | Cost / trade |
|---|---|---|---|
| D1 | 30s preview fallback | **Remove entirely.** Failure is the explicit "No full version found — pick a match / retry / unavailable" state. (Owner already leaned this way; this makes it final.) | Some tracks show unavailable instead of playing 30s. Honesty > fake playback. |
| D2 | Identity gate | Ship it (§2.1) + client duration check + the chooser. | Resolver work; a week-class change to `server/music.ts`. Biggest single quality win available. |
| D3 | Persistent source mapping | Ship it (§3.2). New small table; URL cache stays 3h. | Schema addition; migration trivial (map built lazily from existing resolutions). |
| D4 | Queue model | Rewrite to the 5-segment model (§4), one next-track function. | The largest client refactor; e2e suite rework. Worth it — every later feature leans on it. |
| D5 | Autoplay lanes + feedback + reasons | After D4 (§5). | UI + taste-log fields; no server anything. |
| D6 | Providers | Audius keep; SoundCloud on probation behind the gate; **JioSaavn: removed** (owner-ratified 2026-12-25, shipped same day). Self-bench any survivor on health probes; capabilities report degradation honestly. | Small coverage loss (Bollywood) traded for a stack that can't be held hostage by one undocumented endpoint. |
| D7 | Race timing | Headstart 3.5s → ~1.5–2s adaptive; 0 for remembered HTTP sources. Tune on telemetry. | Slightly more provider load during races. |
| D8 | Perceived-speed package | Optimistic tap states + rung-honesty + view-warming (URL-only) + time-to-first-audio ratchet. | View-warming burns a few extra resolves; capped by throttle. |
| D9 | Crossfade | Setting: Off / Short / Normal + "no crossfade within one album/playlist context." Default Short. | Small settings UI; engine already parameterized. |
| D10 | Offline honesty | Cached badges on rows, "pin for offline" (explicit, capped, with a storage meter), keep prefetch-only caching otherwise. | Cache already exists; this is UI + a pin list. |
| D11 | #186 Last.fm | **Keep parked.** The taste log already gives the private signal; a shared public profile is the only delta, and it needs credentials on a hands-off box. | Revisit only if the owner wants the public-facing radio log. |
| D12 | #180 sidebar mini-player | Defer until after D4/D5 — it's a second presenter for one state engine; the engine should be in its final shape first. | None today; keep the anchor (break-reminder slot) unclaimed. |
| D13 | #196 Firefox sink error | Fix in the engine ladder: a one-shot `OnMediaSinkAudioError` with an advancing clock is a hiccup, not a dead stream — re-check `!paused && currentTime` advanced before walking the fatal ladder. | Small, isolated, protects every host without an audio device. Do this regardless of everything else. |
| D14 | Cold start | Storefront from locale; seed from the first list the user actually plays; a 3-tap artist-picker on first music open (optional, skippable). | Small; big first-run feel. |
| D15 | Comment/doc drift | The "audio never touches the server" comments are false (proxy exists) — fix the docs, keep the proxy narrow and honest. | An afternoon of wordsmithing; prevents the next wrong assumption. |

**Deliberately not in the list:** ML/embeddings (no — box lean, client arithmetic is enough and explainable), new licensed sources (out of scope for a free front-end), more providers (§2.4), feature parity with Apple Music beyond §7's parking lot.

## 7. The Apple Music gap list, triaged (what "half-baked" means concretely)

For each, where it lands after the decisions above:

- **Queue's missing second door** — fixed by D4 (context + user queue are both first-class).
- **Radio without a station** — the "More like this" seed action (D5) *is* the station; one button, a lane mix pinned to Adjacent, infinite tail. Cheap once D4 lands.
- **Lyrics** — stays out (§2.4). Revisit only if a licensed/legal source appears.
- **Replay with no face** — the taste log has the data; a small "your year/month in sound" view is a nice-to-have AFTER the core; also feeds Familiar-lane stats.
- **Downloads invisible** — D10 fixes visibility; pinning is the honest subset of "downloads."
- **Search's single axis** — after D2, search results carry identity confidence; a subtle "verified ✓" on rows that will play clean vs. "pick the match" on ambiguous ones turns search into the two-axis tool without a mode switch.

## 8. Simple on top, honest underneath — the visual contract

Whatever the machinery does, the surface rules are:

1. **One row per song, one state per row**: ▶ / Finding… / ✓ cached / ⚠ pick a match / ✕ unavailable. No provider names, no scores, no "yt-dlp" anywhere.
2. **One queue, sectioned** — not tabs, not two surfaces.
3. **Failure is a state, not a toast** — a red row the user can act on (retry, pick match, skip), that clears itself when it resolves.
4. **Settings stay three**: volume, crossfade, familiar↔adventurous. Everything else self-tunes.
5. **The box never shows in the UI** — no "server" language, no degraded-api jargon; "some sources are having trouble" is the ceiling of technicality.

## 9. Sequencing (what I'd actually do, in order)

1. **D13** (sink hiccup fix) — tiny, independent, protects hosts.
2. **D1 + D2-lite** (remove preview fallback; client duration check) — the correctness floor; everything after builds on honest failures.
3. **D3** (source mapping) + **D7** (adaptive race) — the perceived-speed ceiling rises; playback consistency.
4. **D2-full** (identity gate + chooser) — correctness ceiling; coverage rises because alternates become usable.
5. **D4** (queue model) — the structural unlock.
6. **D5** (lanes, feedback, reasons) + **D8** (optimistic states, view-warming, ratchet).
7. **D9, D10, D14** (crossfade setting, offline pins, cold start).
8. **D6** (JioSaavn removal, probation wiring) any time — independent.
9. Docs sweep (D15) and the deferred items (D11, D12) stay parked with reasons recorded.

Also worth saying out loud: `server/music.ts` at 3,624 lines is past the size where the resolver's parts (search / identity / race / providers / cache / proxy) should be one file. Split it when D2/D3 touch it — not as a standalone refactor.

## 10. Open questions for the owner (answered 2026-12-25 — see the Owner decisions section)

1. **JioSaavn** — answered: removed.
2. **The chooser's threshold** — answered: fine line, split by intent (taps lenient with an escape hatch; autoplay strict).
3. **Pin-for-offline cap** — answered: a user-managed budget in settings, not a hidden limit.
4. **Adventurousness default** — answered: one slider, mid default (50/30/20).
5. **Autoplay on/off default** — answered: on.

---

*Where this lives: `docs/MUSIC-DECISIONS.md` in the repo (this copy is the same text). The open tracker issues (#180, #186) each keep their own scope; #196 shipped (D13) and is closed. This document is the umbrella the next music PRs should link to.*
