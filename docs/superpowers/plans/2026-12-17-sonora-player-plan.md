# Sonora Online Synced Player Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Online two-person synced music player with Sonora-style enhanced (word-by-word) lyrics: anyone in a room uploads MP3+lyrics, selects a track, and both screens play and highlight lyrics in sync; when a track ends it stops until someone picks another.

**Architecture:** Cloudflare Worker serves a static vanilla-JS app and routes `/api/rooms/*` to a per-room Durable Object (`Room`, WebSocket hibernation) that owns room state and broadcasts authoritative playback state stamped with server time. Audio/lyrics/cover bytes live in R2 under `rooms/<CODE>/<hash>/…`, streamed back through the Worker with Range support. Clients estimate clock offset from ping/pong and correct drift by seek or `playbackRate` nudges.

**Tech Stack:** Cloudflare Workers + Durable Objects + R2, Wrangler 4, vanilla HTML/CSS/JS (no build, no CDN), Node 24 built-in test runner.

**Spec:** `docs/superpowers/specs/2026-12-17-sonora-player-design.md`

## Global Constraints

- No playlist, queue, auto-advance, shuffle, or repeat: select → play synced; track end → `stopped` for everyone until a manual select/replay (Spec D2).
- Anyone in the room may control playback and upload/delete; last command wins (D3).
- Track identity is the SHA-256 hex of the audio file, scoped per room; re-upload of an existing hash is a no-op (D4).
- Lyric offset, font size, translation toggle, and blur toggle are per-client `localStorage` only, never broadcast (D5).
- Room codes: 8 chars from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`; join-check rate limit 10/min/IP inside the DO (D6).
- Lyrics are only ever the uploaded files; no online lyric fetching; plain lyrics never receive invented word timing (D7).
- Deleting a track deletes its R2 audio/lyrics/cover objects and registry entry (D8).
- Upload caps: audio 60MB, lyrics 2MB, cover 5MB — rejected with a clear Arabic error message.
- UI copy is Arabic (Egyptian-friendly); code/URLs stay LTR; lyrics alignment follows lyric language direction.
- Project folder has no git repo: checkpoints replace commits (tests-green is the checkpoint).

## Review Focus

- TTML from generators other than lrc.red (missing times, unexpected nesting/roles) → degrade to line mode, never crash. Pinned by parser tests in Task 2.
- A client stalls on buffering mid-song → on `playing` it must resync to the server position instead of staying behind. Pinned by sync-math tests (Task 2) and app wiring (Task 5).
- Autoplay blocked on the follower's browser → big local Play resumes only that client without broadcasting a re-anchor. Pinned by Task 5 wiring + browser check in Task 7.
- Two clients upload the same file at once → `complete` is idempotent by hash; one registry entry. Pinned by smoke test in Task 3.
- Oversized/unsupported files (FLAC in Safari, >60MB audio) → visible Arabic error, room state untouched. Pinned by Task 3 caps + Task 6 upload path errors.

---

### Task 1: Project scaffold

**Files:**
- Create: `package.json`, `wrangler.toml`, `.gitignore`
- Create: `public/index.html` (placeholder shell with `<div id="app">`)

**Interfaces:**
- Produces: `wrangler.toml` with Worker name `sonora`, entry `src/index.js` (created in Task 3 as a stub returning 404 for `/api/*` and delegating everything else to `env.ASSETS`), assets dir `public`, `run_worker_first` for `/api/*`, DO binding `ROOMS` class `Room`, R2 binding `MEDIA` bucket `sonora-media`, migration `v1` with `new_sqlite_classes = ["Room"]`.
- Scripts in `package.json`: `dev` = `wrangler dev --local --port 8787`, `test` = `node --test tests/parsers.test.mjs`, `smoke` = `node tests/room.smoke.mjs`, `deploy` = `wrangler deploy`.

- [ ] **Step 1:** Write `package.json` (devDependency `wrangler ^4.175.0`), `wrangler.toml`, `.gitignore` (`node_modules/`, `.wrangler/`), minimal `public/index.html`.
- [ ] **Step 2:** Create stub `src/index.js` exactly as described under Interfaces.
- [ ] **Step 3:** Run `npm install`, then `npx wrangler dev --local --port 8787 &` in background; `curl http://127.0.0.1:8787/` returns the placeholder HTML; `curl http://127.0.0.1:8787/api/rooms` returns the stub response (404 JSON).
- [ ] **Step 4:** Stop dev server. Checkpoint.

### Task 2: Pure core — parsers, ID3, sync math (+ unit tests first)

**Files:**
- Create: `public/app.js` (pure core section + guarded exports)
- Create: `tests/fixtures/sample.ttml`, `tests/fixtures/sample-enhanced.lrc`, `tests/fixtures/sample-plain.lrc`
- Test: `tests/parsers.test.mjs`

**Interfaces:**
- Produces `SonoraCore` (exported via `module.exports` when present, else `window.SonoraCore`) with exact signatures:
  - `parseTimecode(str) -> number|null` — accepts `m:ss.mmm`, `mm:ss.mmm`, `h:mm:ss.mmm`; also `ss.mmm`.
  - `parseTTML(xmlText) -> {mode:'word'|'line', lines:[{start,end,words:[{text,start,end,spaceBefore}]|null,translation?:string,bg?:string}]}` — DOMParser-based in browser; must also run in Node tests, so implement a tolerant regex/token scanner over `<p>…</p>` and `<span …>text</span>` instead of DOMParser. Times from `begin`/`end` attrs. Spans with `ttm:role="x-translation"` → line.translation (their text), `x-bg` → line.bg; default spans → words; adjacent word spans with no whitespace between tags get `spaceBefore:false`. `<p>` with no timed spans → `words:null`, text from inner text.
  - `parseLRC(text) -> same shape` — enhanced (`<mm:ss.xx>` word tags after `[mm:ss.xx]`) → word mode; plain → line mode. Sort lines by start; skip empties.
  - `parseID3(arrayBuffer) -> {title?,artist?,durationSec?,cover?:{mime:string,data:ArrayBuffer}}` — ID3v2.3/v2.4 syncsafe frame walk (TIT2/TPE1/TLEN/APIC), UTF-16/UTF-8 text; return `{}` on any failure.
  - `targetPosition(current, serverNowMs) -> number` where `current={status,anchorPos,anchorTs}` (anchorTs in server ms): playing → `max(0, anchorPos + (serverNowMs-anchorTs)/1000)`, else `anchorPos`.
  - `driftAction(driftSec, ready) -> {kind:'seek',pos:0}|{kind:'rate',rate:number}|{kind:'none'}` — semantics: caller passes signed `target-pos`; if `|drift|>0.7` → seek; elif `|drift|>0.06` → rate `clamp(1+drift*0.5, 0.94, 1.06)`; else none/rate 1. Signature: `driftAction(driftSec) -> {action:'seek'} | {action:'rate', rate} | {action:'none'}`.
  - `estimateOffset(samples) -> number` where samples are `{t0, serverTs, t1}` ms triples → offset of the min-RTT sample: `serverTs - (t0+t1)/2`.
  - `sha256Hex(arrayBuffer) -> Promise<string>` — `crypto.subtle` (browser + Node 24 global).

- [ ] **Step 1:** Write fixtures: `sample.ttml` with 3 word-timed lines including one syllable-split word (`ev`+`ery` adjacent spans), one line with `x-translation` span, one with `x-bg` span, one plain `<p>`; enhanced + plain LRC samples.
- [ ] **Step 2:** Write failing tests in `tests/parsers.test.mjs` using `node:test` + `node:assert/strict`: parseTimecode cases; TTML word timings exact (e.g. first word start 3.737), syllable `spaceBefore:false`, translation/bg extraction, plain `<p>` → `words:null`; enhanced LRC word times; plain LRC line times sorted; malformed TTML (`<tt><body><p>hi`) → line mode or empty, no throw; ID3 synthetic buffer built in-test (minimal ID3v2.3 header + TIT2/TPE1/APIC frames) → fields match; sync math: targetPosition playing/paused/stopped, driftAction thresholds (0.05→none, 0.3→rate≈1.15 clamped 1.06, 0.9→seek), estimateOffset picks min-RTT sample. If the user's real TTML exists at `Desktop\اغاني\18 - …ttml`, add a test that parses it and asserts >30 lines, first line start <10s, all words have start≤end (skip-if-missing).
- [ ] **Step 3:** Run `npm test` — expect FAIL (module missing/functions undefined).
- [ ] **Step 4:** Implement `public/app.js` pure core to the Interfaces above. No DOM access outside guards; browser init stub guarded by `typeof document !== 'undefined'`.
- [ ] **Step 5:** Run `npm test` — expect PASS. Checkpoint.

### Task 3: Worker + Room Durable Object + smoke test

**Files:**
- Modify: `src/index.js` (candidate routing below)
- Create: `src/room.js`
- Create: `tests/room.smoke.mjs`

**Interfaces:**
- Consumes: nothing from frontend.
- Produces HTTP API (all under `/api/rooms/<CODE>` unless noted):
  - `POST /api/rooms` → `{code}` (8-char code, creates DO state `{tracks:{}, current:{hash:null,epoch:0,status:'idle',anchorPos:0,anchorTs:0}}`).
  - `GET /api/rooms/<CODE>` → `{exists:boolean, trackCount:number}`; rate-limited 10/min/IP → 429.
  - DO fetch paths (relative to stub): `/`, `/tracks` (GET list), `/tracks/check` (POST `{hash}` → `{exists, track?}`), `/tracks/<hash>/audio` (PUT upload ≤60MB; GET range-stream), `/tracks/<hash>/lyrics` (PUT text ≤2MB with `?ext=`, GET text), `/tracks/<hash>/cover` (PUT ≤5MB image; GET image), `/tracks/complete` (POST metadata → registers idempotently by hash, broadcasts `trackAdded`), `/tracks/<hash>` (DELETE → R2 cleanup + `trackRemoved` broadcast; if current.hash matches → status `idle`, hash null, broadcast `state`), `/ws` (WebSocket upgrade, hibernation).
  - WS client→server: `join{name}`, `ping{t0}`, `select{hash}`, `play{}`, `pause{}`, `seek{pos}`, `ended{epoch}`, `buffering{flag}`, `stateRequest{}`.
  - WS server→client: `welcome{code,tracks,current,members}`, `pong{t0,serverTs}`, `presence{members}`, `state{current,serverPos}`, `trackAdded{track}`, `trackRemoved{hash}`, `peerBuffering{clientId,flag}`.
  - `serverPosNow()` semantics per Spec §Architecture; `ended` transitions to `stopped` only if `epoch===current.epoch && status==='playing'`; `play` in `stopped` restarts same track (`status:'playing'`, anchorPos 0, anchorTs now, epoch unchanged); `select` sets `epoch+1`, status `playing`, anchorPos 0.
  - Member identity: `clientId` from `crypto.randomUUID()` per socket stored via `serializeAttachment({clientId,name})`; `presence` lists `{clientId,name}[]`.
- `src/index.js` routing: `/api/rooms` POST handled directly; `/api/rooms/<CODE>/*` forwarded to `env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(request)`; anything else → `env.ASSETS.fetch(request)`.

- [ ] **Step 1:** Write `tests/room.smoke.mjs`: assumes `wrangler dev --local` running at `http://127.0.0.1:8787`; creates room; asserts code format; PUTs tiny audio bytes for hash `aaaa…` (64 hex), lyrics text, then `complete`; asserts `check` exists; opens two WebSockets (global `WebSocket`), joins as "A"/"B", waits for `welcome`; A sends `ping` asserts `pong` with `serverTs`; A sends `select`, asserts B receives `state` status playing epoch 1; A sends `pause`, asserts B `state` paused; B sends `seek{5}`, asserts A receives state with anchorPos 5; B sends `ended{epoch:1}` (status is paused → must be ignored), asserts no `stopped`; A sends `play`, then `ended{epoch:1}` → both receive `stopped`; second `complete` same hash → still one track; DELETE track → `trackRemoved` received; prints PASS lines, exits nonzero on failure.
- [ ] **Step 2:** Run smoke script against Task 1 stub → expect FAIL (route not implemented).
- [ ] **Step 3:** Implement `src/room.js` and `src/index.js` per Interfaces (R2 range GET: parse `Range: bytes=a-b`/suffix, `MEDIA.head` for total, `MEDIA.get` with `{range:{offset,length}}`, respond 206 + `Content-Range` + `Accept-Ranges: bytes`; no range → stream full with `Accept-Ranges`).
- [ ] **Step 4:** Start `wrangler dev --local --port 8787`, run `npm run smoke` → expect all PASS. Also `curl -H 'Range: bytes=2-5' …/audio` returns 206 with 4 bytes. Stop server. Checkpoint.

### Task 4: Entry screens + Sonora layout shell

**Files:**
- Modify: `public/index.html`, `public/styles.css`, `public/app.js` (browser init)

**Interfaces:**
- Consumes: Task 3 HTTP API (`POST /api/rooms`, `GET /api/rooms/<CODE>`), Task 2 `SonoraCore`.
- Produces DOM ids used by all later tasks: `#entryScreen` (`#btnCreateRoom`, `#joinCode`, `#joinName`, `#createName`, `#entryError`), `#playerScreen` (`#bgLayer`, `#coverImg`, `#trackTitle`, `#trackArtist`, `#lyricsScroll`, `#lyricsInner`, `#waveCanvas`, `#btnPlay`, `#timeLabel`, `#btnLibrary`, `#btnSettings`, `#btnFullscreen`, `#presenceBar`, `#btnCopyLink`, `#drawer`, `#drawerClose`, `#trackList`, `#trackSearch`, `#dropZone`, `#fileInput`, `#uploadList`, `#settingsPop` (`#offsetMinus`, `#offsetPlus`, `#offsetValue`, `#fontRange`, `#toggleTranslation`, `#toggleBlur`), `#resumeFollow`, `#stoppedOverlay` (`#btnStoppedLibrary`, `#btnReplay`), `#autoplayOverlay` (`#btnAutoplayPlay`), `#emptyState`, `#bufferBadge`).
- Routing: pathname `/r/<CODE>` or `?room=<CODE>` → player screen in "joining" mode (name prompt inline if no stored name for that code); `/` → entry screen. On create: POST → `history.replaceState` to `/r/<CODE>` → enter room.

- [ ] **Step 1:** Write `index.html` skeleton with all ids above + Arabic copy; `styles.css` implementing reference layout: fixed 100dvh app, left column cover (rounded 18px, shadow) + title/artist, right lyrics column (`text-align:right`, font-weight 700, clamp(28px,4.2vw,54px)), `.line` dim states (`.past{opacity:.38}`, `.next{opacity:.3; filter:blur(1.5px)}` toggled by blur setting), `.line.active .w` gradient fill via `--p`, translation `.tr` shown only on active line, waveform canvas full-width bottom strip ~72px, drawer slide-over from right (above lyrics), entry card centered over gradient background, stopped/autoplay overlays centered. Tablet/mobile: stack columns (cover smaller, lyrics below).
- [ ] **Step 2:** Browser init in `app.js`: screen routing, name/code persistence keys `sonora:name:<CODE>`, create/join handlers with error display, copy-link, fullscreen toggle, settings popover wiring to localStorage keys `sonora:prefs` (fontScale, showTranslation, blurNeighbors) — offset handled in Task 5.
- [ ] **Step 3:** Run dev server; open `/` and `/r/TESTROOM` → entry renders, create navigates to `/r/<CODE>` (player shell visible, empty state), no console errors. Screenshot entry + empty player for the record. Checkpoint.

### Task 5: Playback engine, sync loop, lyrics rendering

**Files:**
- Modify: `public/app.js`, `public/styles.css`

**Interfaces:**
- Consumes: Task 3 WS protocol; Task 2 `SonoraCore.{parseTTML,parseLRC,targetPosition,driftAction,estimateOffset}`.
- Produces: `Player` object in app.js with `{audio, state, epoch, offsetMs, lyricOffsetSecFor(hash), loadTrack(track), applyRemoteState(msg), sendCmd(msg)}`; WS connect to `/api/rooms/<CODE>/ws` (ws/wss by page protocol); ping every 5s feeding `estimateOffset`; 250ms correction tick using `driftAction`; lyrics render from fetched `/lyrics` text (`.ttml` → parseTTML, `.lrc` → parseLRC; failures → line-mode fallback/empty notice); rAF loop updates active line word `--p`, line classes, follow scroll (`scrollIntoView({block:'center'})` on line change when follow on; wheel/touchstart on `#lyricsScroll` → follow off + show `#resumeFollow`); line click → seek broadcast; waveform: fetch audio arrayBuffer once per hash → `decodeAudioData` → peaks cached in Map → canvas draw (played portion accent); pointer seek on canvas broadcasts on pointerup, previews locally during drag; `ended` event → send `ended{epoch}` once; `stopped` remote state → pause, currentTime 0, show `#stoppedOverlay`; play/pause buttons broadcast (except autoplay-resume local-only path); `buffering` send on `waiting`/`playing` events.

- [ ] **Step 1:** Implement WS client + welcome/presence/state handlers + ping loop + correction tick + autoplay-blocked detection (`audio.play()` rejection while remote status playing → show `#autoplayOverlay`; its button plays locally only).
- [ ] **Step 2:** Implement track loading: on `state`/`welcome`, if `current.hash` changed → set audio src to `/api/rooms/<CODE>/tracks/<hash>/audio`, fetch lyrics + cover, render lines, compute waveform peaks async (fallback flat bars).
- [ ] **Step 3:** Implement lyrics DOM render + rAF word fill + follow/manual scroll + line-click seek + stopped/empty overlays + transport wiring + settings wiring for offset (per-hash `sonora:offset:<hash>` seconds, ±0.1 steps, range −2…+2 clamp, displayed in ms).
- [ ] **Step 4:** Verify with dev server + two browser contexts: select a track in A → B plays same position (±0.3s eyeball via time label), lyrics highlight same line; pause/seek from B reflects in A; let a short track end → both stop with overlay; console clean. Checkpoint.

### Task 6: Upload flow + library drawer

**Files:**
- Modify: `public/app.js`, `public/index.html`, `public/styles.css`

**Interfaces:**
- Consumes: Task 3 `check`/`PUT`/`complete`/`DELETE` endpoints; Task 2 `sha256Hex`, `parseID3`.
- Produces: `pairDroppedFiles(files) -> [{audio, lyrics?:{file,ext}, cover?:File}]` (pure-ish, exported in SonoraCore for tests: group by lowercased basename-without-extension; lyrics ext `ttml` preferred over `lrc`; standalone lyrics ignored), upload pipeline per pair: hash → `check` (exists → mark "موجودة أصلًا", skip) → PUT audio (with progress via XMLHttpRequest for % display) → PUT lyrics if any → extract ID3 cover via `file.slice(0, 4MB)` → PUT cover if any → POST `complete` with metadata (title/artist from ID3 else filename `Artist - Title` split else basename; durationSec from temp `Audio` metadata or ID3 TLEN) → drawer refresh via `trackAdded` broadcast. Drawer: render track list from `welcome.tracks` + broadcasts; search filter; item click → send `select`; delete button → confirm → DELETE call; storage usage line = sum of known sizes.
- Also export `pairDroppedFiles` tests: audio+ttml same basename pair; audio+lrc; audio alone; lyrics alone dropped; cover image sidecar picked; case-insensitive basename.

- [ ] **Step 1:** Add failing pairing tests to `tests/parsers.test.mjs` (fake File-like `{name}` objects suffice if `pairDroppedFiles` only reads `.name`).
- [ ] **Step 2:** Run `npm test` → FAIL (function missing). Implement `pairDroppedFiles` in pure core.
- [ ] **Step 3:** Implement upload pipeline + drawer UI (dropzone overlay on dragover window-wide, progress rows in `#uploadList`, Arabic error messages for caps/network).
- [ ] **Step 4:** Run `npm test` PASS; manual dev check: drop `Never Fade Away` MP3+TTML pair → track appears in both contexts with TTML badge; re-drop → "already exists"; delete → gone in both. Checkpoint.

### Task 7: Verification, deploy prep, handover

**Files:**
- Create: `README.md` (run/deploy instructions in Arabic + English commands)

**Interfaces:**
- Consumes: Tasks 1–6. Produces: deployed URL or exact pending commands.

- [ ] **Step 1:** Full local pass: `npm test` PASS; fresh `wrangler dev --local`; `npm run smoke` PASS; upload real MP3+TTML; screenshot at a known lyric timestamp (mid-word fill, blurred neighbours, translation fixture if available) and compare against the reference layout; two-context sync check incl. ended→stopped.
- [ ] **Step 2:** Run `npx wrangler whoami`. If logged in: `npx wrangler r2 bucket create sonora-media` (ignore exists error), `npx wrangler deploy`; verify `GET /`, create-room, and WS join against the production URL; record URL in README.
- [ ] **Step 3:** If not logged in: write README with the exact user steps (`npx wrangler login` → approve in browser; bucket create; deploy) and state clearly the app is verified locally but not yet deployed. Checkpoint.
