# Sonora-style Online Synced Player — Design (v2, supersedes local-server v1)

- Date: 2026-12-17 · Status: Approved direction (Cloudflare + amendments, no playlist)
- Location: `C:\Users\bodyd\Desktop\my apps\sonora-player\`
- This version replaces the earlier Python-local-server design. The
  local server was rejected by the user: listening must be **online**
  (not LAN), either person uploads a song **with its lyrics file**, and
  both see the same enhanced-lyrics screen synced.

## Intent and why

The user loves the Sonora lyrics screen (reference screenshot): blurred
cover-art background, large right-aligned lyrics with the active line
bright and neighbours dimmed/blurred, translation sub-line, waveform
seek bar at the bottom. He wants that player online with a friend:
either uploads MP3 + lyrics (`.ttml`/`.lrc`, cover extracted from ID3
or sidecar), both watch identical word-by-word lyrics fill in sync.

## Decisions (binding for implementation)

- **D1 Hosting: Cloudflare free tier.** One Worker serves static UI +
  API; a Durable Object `Room` owns each room's state and WebSocket
  fan-out; R2 bucket `sonora-media` stores audio/lyrics/cover
  (private, served only through the Worker). R2 has no egress fees —
  decisive for audio streaming. Free-tier limits verified at deploy.
- **D2 No playlist, no auto-advance (user override).** There is an
  uploaded-track library per room, but playback is single-track and
  manual: someone selects a track → it plays synced for everyone.
  When a track ends, playback **stops for everyone** (`stopped`
  state) and waits until someone selects another track (or replays
  the same one). No queue, no next/prev auto, no shuffle/repeat.
- **D3 Anyone controls; last command wins.** No host-only lock in v1.
- **D4 Dedupe by content.** Track identity = SHA-256 of the audio
  bytes (hex). Uploading the same file again in a room is a no-op
  ("already in room").
- **D5 Per-client lyric offset.** Timing offset (±) is stored in each
  browser's localStorage per track hash; never broadcast. Font size,
  translation toggle, neighbour-blur toggle likewise local.
- **D6 Room codes are capabilities.** 8-char unambiguous codes,
  join/check endpoints rate-limited in the DO. Anyone with the link
  can listen; no accounts in v1.
- **D7 Lyrics only as uploaded.** No LRCLIB/online lyric fetching in
  v1 (wrong-version lyrics are a known failure mode for this user).
  Plain-text lyrics never get invented word timing: line mode only.
- **D8 Delete removes bytes.** Deleting a track removes its R2
  objects (audio, lyrics, cover) and its registry entry.

## What the user sees and does

1. Landing (`/`): create room (generates code + link `/r/<CODE>`) or
   join by code; both ask a display name first. Name/code persist in
   localStorage per room.
2. Player screen (Sonora layout): blurred dominant-colour background
   from cover; cover left with title/artist; lyrics right, big bold,
   active line white with per-word fill (enhanced), neighbours dimmed
   and blurred, smooth follow-scroll, translation sub-line under the
   active line when the TTML carries one, background vocals smaller;
   waveform-bar seek bar along the bottom (click/drag seeks for all);
   light transport: play/pause, restart-from-0 when stopped, volume,
   time; top bar: presence avatars (names), copy-link, library,
   settings, fullscreen.
3. Library drawer: room's uploaded tracks (title/artist, lyrics badge
   TTML/LRC/none, size), search, click to play for everyone, delete
   (uploader or anyone — v1: anyone in room), and the upload zone:
   drag & drop or picker accepts audio + matching `.ttml`/`.lrc` +
   optional cover image, paired by basename; audio-only also allowed.
4. Stopped/ended: playback halts at 0, overlay: "خلصت — اختاروا أغنية"
   with buttons (open library / replay). Empty room: prompt to upload
   the first song. Autoplay-blocked follower: big Play button that
   resumes locally only (no broadcast) — synced position continues.
5. Settings popover: lyric offset (−0.5s…+0.5s in 0.1 steps, shown in
   ms), font size slider, translation on/off, neighbour blur on/off,
   follow-scroll resume chip appears after manual scroll.

## Architecture

- `wrangler.toml`: Worker `sonora`, `src/index.js`, Static Assets
  `./public` (SPA fallback so `/r/<CODE>` serves the app),
  Durable Object `Room` (SQLite-backed, migration `v1`), R2 binding
  `MEDIA` → bucket `sonora-media`. WebSocket Hibernation API.
- `src/index.js`: routes `/api/rooms` (POST create) and
  `/api/rooms/<CODE>/*` → stub of the room DO; everything else →
  assets. Create returns `{code}`; DO validates code format.
- `src/room.js` (`Room` DO, state in DO storage):
  - State: `{code, createdAt, members implied by sockets,
    tracks: {hash: {hash,title,artist,durationSec,lyricsType,
    coverExt|null,size,addedBy,addedAt}},
    current: {hash|null, epoch, status:
    'idle'|'playing'|'paused'|'stopped', anchorPos, anchorTs}}`.
  - `serverPosNow()`: playing → `anchorPos + (now-anchorTs)/1000`
    clamped ≥0; else `anchorPos`.
  - HTTP (invoked via stub fetch): `GET /api/rooms/<CODE>` →
    `{exists, trackCount}` (join check, rate-limited per IP);
    `GET .../tracks` → track list; `POST .../tracks/check {hash}` →
    `{exists}`; `PUT .../tracks/<hash>/audio` → stream to R2
    `rooms/<CODE>/<hash>/audio` (≤60MB, content-type audio/*);
    `PUT .../tracks/<hash>/lyrics` (text ≤2MB, ext from `?ext=ttml|lrc`);
    `PUT .../tracks/<hash>/cover` (≤5MB image);
    `POST .../tracks/complete {hash,title,artist,durationSec,
    lyricsType,coverExt}` → verifies audio object exists, registers
    track (idempotent by hash), broadcasts `trackAdded`;
    `DELETE .../tracks/<hash>` → removes R2 objects + entry,
    broadcasts `trackRemoved`, stops current if it was playing;
    `GET .../tracks/<hash>/audio` → R2 range streaming (206,
    `Content-Range`, `Accept-Ranges`); `GET .../lyrics` → stored text;
    `GET .../cover` → stored image or 404.
  - WebSocket messages client→server: `join {name}`,
    `ping {t0}`, `select {hash}`, `play {}`, `pause {}`,
    `seek {pos}`, `ended {epoch}`, `buffering {flag}`,
    `stateRequest {}`.
    Server validates epoch on `ended`: only a matching epoch in
    `playing` status transitions to `stopped` (anchorPos=0) and
    broadcasts `state`. `select` bumps `epoch`, sets status
    `playing`, anchorPos=0, anchorTs=now, broadcasts `state`.
    `play` from `stopped` restarts same track at 0 (epoch unchanged).
    `ping` replies `{type:'pong', t0, serverTs}`.
  - Server→client: `welcome {code, tracks, current, members}`,
    `pong`, `presence {members}`, `state {current}` (+computed
    `serverPos` at send time), `trackAdded`, `trackRemoved`,
    `peerBuffering {clientId, flag}`.
- `public/app.js` (no build, no CDN; pure core exported for Node tests):
  - Parsers: TTML (namespace-tolerant local-name walk; `m:ss.mmm` /
    `h:mm:ss.mmm`; word spans; syllable-split adjacent spans with
    `spaceBefore=false`; `ttm:role=x-translation` → translation;
    `x-bg` → background vocals; `<p>` without timed spans → line
    mode) → `{mode:'word'|'line', lines:[{start,end,
    words:[{text,start,end,spaceBefore}]|null,
    translation?, bg?}]}`; enhanced LRC (`<mm:ss.xx>` word tags) →
    same model; plain LRC → line mode.
  - ID3v2 reader (TIT2/TPE1/TLEN/APIC) from the file's first bytes,
    used for title/artist/cover extraction before upload.
  - Sync math (pure): `targetPosition(current, serverNowMs)`,
    `driftAction(driftSec)` → `{kind:'seek'|'rate'|'none', rate}`,
    clock-offset estimate from pong samples (min-RTT wins).
  - UI engine: screens (entry/player), lyrics render + rAF word fill
    (CSS gradient `--p` per word, only active line updated per frame),
    follow/manual scroll, waveform peaks via `decodeAudioData`
    (async, cached per hash, decorative fallback), transport,
    drawer, upload pairing by basename + SHA-256 dedupe check,
    settings in localStorage.
- Sync loop (client): every 250ms and on each `state`: compute target
  from server anchor + estimated clock offset; if |drift|>0.7s seek;
  else `playbackRate` nudge clamped [0.94,1.06] when |drift|>0.06;
  on `waiting` send buffering, on `playing` resync-check. Remote
  applies are guarded so they never echo back as user commands.

## Security / limits

Binds are Cloudflare-side only; media keys are per-room; no public
R2 access. Join-check rate limit: max 10/min/IP in DO memory.
Upload caps: audio 60MB, lyrics 2MB, cover 5MB — rejected with a
clear Arabic error. Audio formats: mp3/m4a/ogg/flac (Safari/flac
load errors surface as a visible message, not silent failure).

## Testing and acceptance

- `node --test tests/parsers.test.mjs`: TTML fixture (user's real
  `Never Fade Away` TTML if present, else committed synthetic sample)
  asserting word timings/syllable spacing; translation+bg fixture;
  enhanced-LRC and plain-LRC fixtures; malformed TTML degrades to
  line mode; ID3 synthetic buffer (title/artist/APIC); sync-math
  functions (target position while playing/paused, drift thresholds).
- Local integration (`wrangler dev`): smoke script creates a room,
  uploads tiny fixtures, connects two WebSocket clients, asserts
  select/play/pause/seek broadcast, `ended`→`stopped` only for the
  matching epoch, dedupe `check`, and delete cleanup.
- Browser verification: open local dev URL, upload a real MP3+TTML
  pair from the user's library, screenshot mid-word at a lyric
  timestamp vs the reference layout; two-context sync check
  (second browser context follows select/pause/seek).
- Deploy (user's Cloudflare account): `npx wrangler login` (user
  gesture in browser), `r2 bucket create sonora-media`,
  `wrangler deploy`; verify `https://sonora.<account>.workers.dev`
  serves the app and room creation works.

## Risks

- Free-tier limit changes: verify at deploy; Workers Paid ($5/mo)
  removes them. WebSocket Hibernation keeps duration costs near zero.
- Sync precision is ±0.1–0.2s in practice (HTMLAudioElement clock) —
  excellent for lyrics, not sample-perfect.
- Other-generator TTML dialects may degrade to line mode (never crash).
- `decodeAudioData` on large files is slow — async with fallback bars.
- `workers.dev` reachability varies by ISP; custom domain optional later.
