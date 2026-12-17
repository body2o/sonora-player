// Sonora Sync — portable Node server (Render & any Node host).
// Same HTTP/WS protocol as the Cloudflare Worker version (src/room.js):
// rooms in memory + persisted registry (data/rooms.json), media on disk (uploads/).
// The Cloudflare Worker build (src/index.js + src/room.js) still works too.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.SONORA_DATA_DIR || path.join(ROOT, 'data');
const UPLOADS_DIR = process.env.SONORA_UPLOADS_DIR || path.join(ROOT, 'uploads');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
const STREAM_RESOLVER = path.join(ROOT, 'tools', 'stream_resolve.py');
const PORT = process.env.PORT || 8787;
const HOST = '0.0.0.0';

const HASH_RE = /^[a-f0-9]{64}$/;
const MAX_AUDIO = 60 * 1024 * 1024;
const MAX_LYRICS = 2 * 1024 * 1024;
const MAX_COVER = 5 * 1024 * 1024;
const COVER_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'gif'];
const COVER_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const defaultCurrent = () => ({ hash: null, epoch: 0, status: 'idle', anchorPos: 0, anchorTs: 0 });
const rooms = new Map(); // code -> {code, createdAt, tracks:{}, current, clients:Set<WebSocket>}
const rateHits = new Map(); // ip -> [ts]
const streamCache = new Map(); // videoId -> { url, headers, mime, size, expiresAt }
const streamInflight = new Map(); // videoId -> Promise

function runStreamResolver(args, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const pyExe = process.env.PYTHON_EXE || 'python';
    execFile(pyExe, [STREAM_RESOLVER, ...args], { cwd: ROOT, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      let data = null;
      try { data = JSON.parse(String(stdout || '').trim()); } catch {}
      if (data && data.ok) return resolve(data);
      const msg = (data && data.error) || (stderr && stderr.trim().split(/\r?\n/).pop()) || (err && err.message) || 'تعذر جلب البث الصوتي';
      reject(httpError(400, msg));
    });
  });
}

function cacheResolvedStream(item) {
  if (!item || !item.videoId || !item.streamUrl) return;
  let expiresAt = Date.now() + 2 * 3600 * 1000;
  try {
    const u = new URL(item.streamUrl);
    const exp = Number(u.searchParams.get('expire'));
    if (Number.isFinite(exp) && exp > 0) expiresAt = Math.min(expiresAt, exp * 1000 - 60000);
  } catch {}
  streamCache.set(item.videoId, {
    url: item.streamUrl,
    headers: item.headers || {},
    mime: item.mime || 'audio/mp4',
    size: Number(item.size) || 0,
    expiresAt,
  });
}

async function getLiveStreamInfo(videoId, forceRefresh = false) {
  if (!forceRefresh) {
    const cached = streamCache.get(videoId);
    if (cached && cached.expiresAt > Date.now()) return cached;
  }
  if (streamInflight.has(videoId)) return await streamInflight.get(videoId);
  const p = (async () => {
    const res = await runStreamResolver(['stream-url', '--video-id', videoId], 30000);
    cacheResolvedStream(res.item);
    return streamCache.get(videoId);
  })().finally(() => streamInflight.delete(videoId));
  streamInflight.set(videoId, p);
  return await p;
}

async function saveRemoteCover(roomCode, hash, coverUrl) {
  if (!coverUrl) return null;
  try {
    const cr = await fetch(coverUrl, { signal: AbortSignal.timeout(10000) });
    if (!cr.ok) return null;
    const ct = (cr.headers.get('content-type') || '').toLowerCase();
    const coverExt = ct.includes('png') ? 'png' : (ct.includes('webp') ? 'webp' : 'jpg');
    const cbuf = Buffer.from(await cr.arrayBuffer());
    if (cbuf.length > 0 && cbuf.length <= MAX_COVER) {
      await fsp.writeFile(mediaPath(roomCode, hash, `cover.${coverExt}`), cbuf);
      return coverExt;
    }
  } catch {}
  return null;
}

// ---------------- Direct Spotify metadata + online lyrics (no audio download) ----------------
const SP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const LRC_UA = 'SonoraSync/1.0 (local synced player)';

function parseSpotifyKindId(rawUrl) {
  const u = String(rawUrl || '').trim();
  const m = u.match(/(track|playlist|album)[:/]([A-Za-z0-9]{22})/i);
  if (m) return { kind: m[1].toLowerCase(), id: m[2] };
  return null;
}

async function resolveSpotifyLink(rawUrl) {
  let u = String(rawUrl || '').trim();
  if (/spotify\.link\/|spoti\.fi\/|spotify\.app\.link\//i.test(u)) {
    try {
      const r = await fetch(u, { redirect: 'follow', headers: { 'user-agent': SP_UA }, signal: AbortSignal.timeout(12000) });
      if (r.url) u = r.url;
    } catch {}
  }
  return u;
}

async function fetchSpotifyEmbedEntity(kind, id) {
  const r = await fetch(`https://open.spotify.com/embed/${kind}/${id}`, {
    headers: { 'user-agent': SP_UA },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw httpError(502, 'تعذر فتح رابط سبوتيفاي');
  const html = await r.text();
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw httpError(400, 'رابط سبوتيفاي غير متاح أو مش Public');
  const data = JSON.parse(m[1]);
  const ent = data?.props?.pageProps?.state?.data?.entity;
  if (!ent) throw httpError(400, 'الرابط ده مش متاح أو خاص (Private)');
  return ent;
}

function cleanSpace(s) {
  return String(s || '').replace(/\u00a0/g, ' ').trim();
}
function normMatch(s) {
  return String(s || '').normalize('NFKC').toLowerCase()
    .replace(/[’‘`]/g, "'").replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}
function coreTitle(t) {
  return cleanSpace(t).replace(/\(feat\..*?\)|\[.*?\]/gi, '').replace(/^[\s-]+|[\s-]+$/g, '');
}
function firstArtist(a) {
  return cleanSpace(a).split(/,|&|feat\.|ft\./i)[0].trim();
}

async function fetchJsonSafe(url, headers = {}, timeoutMs = 10000) {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}
async function fetchTextSafe(url, headers = {}, timeoutMs = 10000) {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    return await r.text();
  } catch { return null; }
}

function isWordTTML(text) {
  if (!text) return false;
  const m = text.match(/(?:lrc|itunes):timing="(\w+)"/i);
  const timing = (m && m[1] || '').toLowerCase();
  const spans = (text.match(/<span[^>]+begin=/gi) || []).length;
  return timing.startsWith('word') || timing.startsWith('syllable') || spans > 20;
}

async function fetchOnlineLyrics(artist, title, durationSec) {
  const core = coreTitle(title);
  const first = firstArtist(artist);
  const coreNorm = normMatch(core);
  const firstNorm = normMatch(first);
  const coreTokens = new Set(coreNorm.split(' ').filter((w) => w && !['feat', 'featuring', 'with'].includes(w)));
  const verRe = /\b(remix|mixed|extended|sped up|slowed|rework)\b/i;

  // 1) Try lrc.red word-timed TTML
  const queries = [...new Set([`${first} ${core}`, `${artist} ${title}`])];
  for (const q of queries) {
    const res = await fetchJsonSafe(`https://lrc.red/search.json?q=${encodeURIComponent(q)}`, { 'user-agent': LRC_UA }, 8000);
    const hits = (res && res.hits) || [];
    const scored = [];
    for (const h of hits) {
      const ht = normMatch(h.title);
      const ha = normMatch(h.artist);
      const hTokens = new Set(ht.split(' ').filter((w) => w && !['feat', 'featuring', 'with'].includes(w)));
      let inter = 0;
      for (const t of coreTokens) if (hTokens.has(t)) inter++;
      const overlap = coreTokens.size && hTokens.size ? inter / Math.max(1, Math.min(coreTokens.size, hTokens.size)) : 0;
      if (overlap < 0.6) continue;
      if (!firstNorm || (!ha.includes(firstNorm) && !firstNorm.includes(ha))) {
        const fTok = new Set(firstNorm.split(' ').filter(Boolean));
        const aTok = new Set(ha.split(' ').filter(Boolean));
        let aHit = false;
        for (const t of fTok) if (aTok.has(t)) { aHit = true; break; }
        if (!aHit) continue;
      }
      if (verRe.test(ht) && !verRe.test(coreNorm)) continue;
      const dur = h.duration || 0;
      const diff = (durationSec && dur) ? Math.abs(dur - durationSec) : 999;
      if (durationSec && dur && diff > 25) continue;
      scored.push({ score: (overlap >= 0.8 ? 0 : 1000) + diff, isrc: h.isrc });
    }
    scored.sort((a, b) => a.score - b.score);
    for (const c of scored.slice(0, 4)) {
      if (!c.isrc) continue;
      const ttml = await fetchTextSafe(`https://lrc.red/s/${encodeURIComponent(c.isrc)}.ttml`, { 'user-agent': LRC_UA }, 8000);
      if (isWordTTML(ttml)) return { ext: 'ttml', text: ttml };
    }
  }

  // 2) Try Better Lyrics TTML cache
  const blQs = new URLSearchParams({ song: core, artist: first, duration: String(durationSec ? Math.round(durationSec) : 0) });
  const bl = await fetchJsonSafe(`https://api.betterlyrics.org/ttml/getLyrics?${blQs}`, { 'user-agent': LRC_UA }, 8000);
  const blText = bl && (bl.lyrics || bl.ttml);
  if (isWordTTML(blText)) return { ext: 'ttml', text: blText };

  // 3) Fallback to LRCLIB synced LRC
  const qs = new URLSearchParams({ artist_name: first, track_name: core });
  if (durationSec) qs.set('duration', String(Math.round(durationSec)));
  const exact = await fetchJsonSafe(`https://lrclib.net/api/get?${qs}`, { 'user-agent': LRC_UA }, 8000);
  if (exact && !exact.instrumental && exact.syncedLyrics && exact.syncedLyrics.trim()) {
    return { ext: 'lrc', text: exact.syncedLyrics.trim() };
  }
  const sQs = new URLSearchParams({ artist_name: first, track_name: core });
  const cands = await fetchJsonSafe(`https://lrclib.net/api/search?${sQs}`, { 'user-agent': LRC_UA }, 8000);
  if (Array.isArray(cands)) {
    const valid = cands.filter((c) => !c.instrumental && c.syncedLyrics && c.syncedLyrics.trim());
    valid.sort((a, b) => {
      const da = (durationSec && a.duration) ? Math.abs(a.duration - durationSec) : 999;
      const db = (durationSec && b.duration) ? Math.abs(b.duration - durationSec) : 999;
      return da - db;
    });
    const best = valid[0];
    if (best && (!durationSec || !best.duration || Math.abs(best.duration - durationSec) <= 15)) {
      return { ext: 'lrc', text: best.syncedLyrics.trim() };
    }
  }
  return null;
}

async function addSpotifyUrlToRoom(room, rawUrl, { addedBy = 'Spotify', autoPlay = true, limit = 15 } = {}) {
  const resolved = await resolveSpotifyLink(rawUrl);
  const parsed = parseSpotifyKindId(resolved);
  if (!parsed) throw httpError(400, 'الرابط مش لينك سبوتيفاي صالح (track أو playlist أو album)');

  const ent = await fetchSpotifyEmbedEntity(parsed.kind, parsed.id);
  const items = [];
  if (parsed.kind === 'track') {
    const imgs = (ent.visualIdentity && ent.visualIdentity.image) || [];
    imgs.sort((a, b) => (a.maxWidth || 0) - (b.maxWidth || 0));
    const coverUrl = imgs.length ? imgs[imgs.length - 1].url : null;
    const artist = (ent.artists || []).map((a) => cleanSpace(a.name)).filter(Boolean).join(', ') || cleanSpace(ent.subtitle);
    items.push({
      id: ent.id || parsed.id,
      title: cleanSpace(ent.title || ent.name || 'بدون عنوان'),
      artist,
      durationSec: ent.duration ? ent.duration / 1000 : null,
      coverUrl,
    });
  } else {
    const sources = (ent.coverArt && ent.coverArt.sources) || [];
    sources.sort((a, b) => (a.width || 0) - (b.width || 0));
    const fallbackCover = sources.length ? sources[sources.length - 1].url : null;
    const list = (ent.trackList || []).filter((t) => t && t.title && t.uri);
    for (const t of list.slice(0, limit)) {
      const tid = String(t.uri).split(':').pop();
      if (!tid || !/^[A-Za-z0-9]{22}$/.test(tid)) continue;
      items.push({
        id: tid,
        title: cleanSpace(t.title),
        artist: cleanSpace(t.subtitle || ''),
        durationSec: t.duration ? t.duration / 1000 : null,
        coverUrl: fallbackCover,
        needTrackCover: true,
      });
    }
  }
  if (!items.length) throw httpError(400, 'مفيش أغاني متاحة في رابط سبوتيفاي ده');

  const added = [];
  for (let i = 0; i < items.length; i += 3) {
    const batch = items.slice(i, i + 3);
    const resList = await Promise.all(batch.map(async (item) => {
      const hash = crypto.createHash('sha256').update(`stream:sp:${item.id}`).digest('hex');
      if (room.tracks[hash]) return room.tracks[hash];

      const args = ['resolve', '--query', `${item.artist} - ${item.title}`.trim()];
      if (Number.isFinite(item.durationSec) && item.durationSec > 0) {
        args.push('--duration', String(Math.round(item.durationSec)));
      }
      const resolvedStream = await runStreamResolver(args).catch(() => null);
      const ytItem = resolvedStream && resolvedStream.items && resolvedStream.items[0];
      if (!ytItem || !ytItem.videoId) return null;
      cacheResolvedStream(ytItem);

      const dir = trackDir(room.code, hash);
      await fsp.mkdir(dir, { recursive: true });

      let coverUrl = item.coverUrl;
      if (item.needTrackCover) {
        try {
          const te = await fetchSpotifyEmbedEntity('track', item.id);
          const imgs = (te.visualIdentity && te.visualIdentity.image) || [];
          imgs.sort((a, b) => (a.maxWidth || 0) - (b.maxWidth || 0));
          if (imgs.length) coverUrl = imgs[imgs.length - 1].url;
        } catch {}
      }
      const coverExt = await saveRemoteCover(room.code, hash, coverUrl || ytItem.thumbnail);

      let lyricsType = null;
      try {
        const lyr = await fetchOnlineLyrics(item.artist, item.title, item.durationSec || ytItem.durationSec);
        if (lyr && lyr.text) {
          lyricsType = lyr.ext;
          await fsp.writeFile(mediaPath(room.code, hash, `lyrics.${lyr.ext}`), lyr.text, 'utf8');
        }
      } catch {}

      const track = {
        hash,
        source: 'stream',
        origin: 'spotify',
        videoId: ytItem.videoId,
        title: String(item.title || ytItem.title || 'بدون عنوان').slice(0, 200),
        artist: String(item.artist || ytItem.artist || '').slice(0, 200),
        durationSec: Number.isFinite(item.durationSec) ? item.durationSec : (ytItem.durationSec || null),
        lyricsType,
        coverExt,
        audioMime: ytItem.mime || 'audio/mp4',
        peaks: null,
        size: 0,
        addedBy: String(addedBy || 'Spotify').slice(0, 60),
        addedAt: Date.now(),
      };
      room.tracks[hash] = track;
      broadcast(room, { type: 'trackAdded', track });
      return track;
    }));
    added.push(...resList.filter(Boolean));
  }
  if (!added.length) throw httpError(400, 'ملقتش مصدر صوت مطابق لأغاني الرابط ده');

  scheduleSave();
  if (autoPlay && items.length === 1 && added[0] && !room.current.hash) {
    const now = Date.now();
    room.current.hash = added[0].hash;
    room.current.epoch = (room.current.epoch || 0) + 1;
    room.current.status = 'playing';
    room.current.anchorPos = 0;
    room.current.anchorTs = now;
    scheduleSave();
    broadcastState(room);
  }
  return added;
}

async function addStreamQueryToRoom(room, query, { addedBy = 'Stream', autoPlay = true, limit = 15 } = {}) {
  const q = String(query || '').trim();
  if (!q) throw httpError(400, 'اكتب اسم أغنية أو رابط يوتيوب / سبوتيفاي');
  if (/(spotify\.com|spotify\.link|spoti\.fi|spotify:)/i.test(q)) {
    return await addSpotifyUrlToRoom(room, q, { addedBy, autoPlay, limit });
  }
  if (!fs.existsSync(STREAM_RESOLVER)) {
    throw httpError(501, 'أداة البث المباشر مش متاحة على السيرفر ده');
  }
  const resolved = await runStreamResolver(['resolve', '--query', q, '--limit', String(limit)], 60000);
  const ytItems = (resolved && resolved.items) || [];
  if (!ytItems.length) throw httpError(400, 'ملقتش نتائج للأغنية دي');

  const added = [];
  for (let i = 0; i < ytItems.length; i += 3) {
    const batch = ytItems.slice(i, i + 3);
    const resList = await Promise.all(batch.map(async (ytItem) => {
      if (!ytItem || !ytItem.videoId) return null;
      cacheResolvedStream(ytItem);
      const hash = crypto.createHash('sha256').update(`stream:yt:${ytItem.videoId}`).digest('hex');
      if (room.tracks[hash]) return room.tracks[hash];

      const dir = trackDir(room.code, hash);
      await fsp.mkdir(dir, { recursive: true });
      const coverExt = await saveRemoteCover(room.code, hash, ytItem.thumbnail);

      let lyricsType = null;
      try {
        const lyr = await fetchOnlineLyrics(ytItem.artist || '', ytItem.title || '', ytItem.durationSec);
        if (lyr && lyr.text) {
          lyricsType = lyr.ext;
          await fsp.writeFile(mediaPath(room.code, hash, `lyrics.${lyr.ext}`), lyr.text, 'utf8');
        }
      } catch {}

      const track = {
        hash,
        source: 'stream',
        origin: 'youtube',
        videoId: ytItem.videoId,
        title: String(ytItem.title || 'بدون عنوان').slice(0, 200),
        artist: String(ytItem.artist || '').slice(0, 200),
        durationSec: Number.isFinite(ytItem.durationSec) ? ytItem.durationSec : null,
        lyricsType,
        coverExt,
        audioMime: ytItem.mime || 'audio/mp4',
        peaks: null,
        size: 0,
        addedBy: String(addedBy || 'Stream').slice(0, 60),
        addedAt: Date.now(),
      };
      room.tracks[hash] = track;
      broadcast(room, { type: 'trackAdded', track });
      return track;
    }));
    added.push(...resList.filter(Boolean));
  }

  scheduleSave();
  if (autoPlay && ytItems.length === 1 && added[0] && !room.current.hash) {
    const now = Date.now();
    room.current.hash = added[0].hash;
    room.current.epoch = (room.current.epoch || 0) + 1;
    room.current.status = 'playing';
    room.current.anchorPos = 0;
    room.current.anchorTs = now;
    scheduleSave();
    broadcastState(room);
  }
  return added;
}

let saveTimer = null;
let saveRunning = false;
let saveAgain = false;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 250);
}
async function saveNow() {
  if (saveRunning) { saveAgain = true; return; }
  saveRunning = true;
  try {
    do {
      saveAgain = false;
      await fsp.mkdir(DATA_DIR, { recursive: true });
      const data = {};
      for (const [code, r] of rooms) {
        data[code] = { code: r.code, createdAt: r.createdAt, tracks: r.tracks, current: r.current };
      }
      const tmp = ROOMS_FILE + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify(data, null, 2));
      await fsp.rename(tmp, ROOMS_FILE);
    } while (saveAgain);
  } catch (e) {
    console.error('save rooms failed:', e.message);
  } finally {
    saveRunning = false;
  }
}
async function loadRooms() {
  try {
    const raw = await fsp.readFile(ROOMS_FILE, 'utf8');
    const data = JSON.parse(raw);
    const now = Date.now();
    for (const code of Object.keys(data)) {
      const r = data[code];
      const current = r.current || defaultCurrent();
      if (current.status === 'playing') {
        // Restarted while playing: freeze at the computed position (clamped to duration if known).
        const track = (r.tracks || {})[current.hash];
        let pos = current.anchorPos + (now - current.anchorTs) / 1000;
        if (track && track.durationSec) pos = Math.min(pos, track.durationSec);
        current.anchorPos = Math.max(0, pos);
        current.anchorTs = now;
        current.status = 'paused';
      }
      rooms.set(code, {
        code: r.code, createdAt: r.createdAt || now,
        tracks: r.tracks || {}, current, clients: new Set(),
      });
    }
  } catch (e) { /* first boot: no file yet */ }
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  try {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  } catch { /* client already gone (e.g. aborted upload) — never crash */ }
}
async function readBody(req, maxBytes, label) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw httpError(413, `حجم ${label} أكبر من ${Math.round(maxBytes / 1048576)}MB`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function readJson(req) {
  const buf = await readBody(req, 128 * 1024, 'البيانات');
  try { return JSON.parse(buf.toString('utf8') || '{}'); } catch { return {}; }
}
function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return String(cf).trim();
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket.remoteAddress || 'local';
}
function checkRate(ip) {
  const now = Date.now();
  if (rateHits.size > 200) {
    for (const [k, ts] of rateHits) {
      const fresh = ts.filter((t) => now - t < 60000);
      if (fresh.length) rateHits.set(k, fresh);
      else rateHits.delete(k);
    }
  }
  const hits = (rateHits.get(ip) || []).filter((t) => now - t < 60000);
  if (hits.length >= 10) { rateHits.set(ip, hits); return false; }
  hits.push(now);
  rateHits.set(ip, hits);
  return true;
}
function normalizeAudioMime(raw) {
  if (typeof raw !== 'string') return '';
  const m = raw.split(';')[0].trim().toLowerCase();
  if (!m.startsWith('audio/')) return '';
  const aliases = {
    'audio/mp3': 'audio/mpeg',
    'audio/x-mpeg': 'audio/mpeg',
    'audio/x-flac': 'audio/flac',
    'audio/x-wav': 'audio/wav',
    'audio/wave': 'audio/wav',
    'audio/x-m4a': 'audio/mp4',
    'audio/m4a': 'audio/mp4',
  };
  const clean = aliases[m] || m;
  return /^audio\/[a-z0-9.+-]+$/i.test(clean) ? clean : '';
}
function sniffAudioMime(buf) {
  if (!buf || buf.length < 4) return 'audio/mpeg';
  if (buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) return 'audio/flac'; // fLaC
  if (buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) return 'audio/ogg';  // OggS
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x41 && buf[10] === 0x56 && buf[11] === 0x45) return 'audio/wav'; // RIFF..WAVE
  if (buf.length >= 8 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) return 'audio/mp4'; // ftyp
  return 'audio/mpeg';
}
async function detectAudioMimeFromFile(filePath, headerMime) {
  const norm = normalizeAudioMime(headerMime);
  if (norm) return norm;
  try {
    const fh = await fsp.open(filePath, 'r');
    try {
      const b = Buffer.alloc(16);
      const { bytesRead } = await fh.read(b, 0, 16, 0);
      return sniffAudioMime(b.subarray(0, bytesRead));
    } finally {
      await fh.close();
    }
  } catch {
    return 'audio/mpeg';
  }
}
function sanitizePeaks(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 256) return null;
  const out = [];
  for (const v of raw) {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    out.push(Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000);
  }
  return out;
}
function makeCode() {
  let code = '';
  for (let i = 0; i < 8; i++) code += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
  return code;
}
function serverPosNow(room, now = Date.now()) {
  const c = room.current;
  if (c.status === 'playing') return Math.max(0, c.anchorPos + (now - c.anchorTs) / 1000);
  return c.anchorPos;
}
function members(room) {
  return [...room.clients].map((ws) => ({ clientId: ws.clientId, name: ws.name || '' }));
}
function broadcast(room, obj, except) {
  const msg = JSON.stringify(obj);
  for (const ws of room.clients) {
    if (except && ws === except) continue;
    if (ws.readyState === 1) { try { ws.send(msg); } catch {} }
  }
}
function sendTo(ws, obj) {
  if (ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch {} }
}
function broadcastState(room, ack) {
  const payload = { type: 'state', current: { ...room.current }, serverPos: serverPosNow(room) };
  if (ack) {
    payload.ackClientId = ack.clientId;
    payload.ackSeq = ack.seq;
  }
  broadcast(room, payload);
}
function broadcastPresence(room, except) {
  broadcast(room, { type: 'presence', members: members(room) }, except);
}
const trackDir = (code, hash) => path.join(UPLOADS_DIR, code, hash);
const mediaPath = (code, hash, name) => path.join(trackDir(code, hash), name);

// ---------------- WebSocket messages (same protocol as src/room.js) ----------------
function handleWsMessage(room, ws, data) {
  let msg;
  try { msg = JSON.parse(data.toString()); } catch { return; }
  const c = room.current;
  const now = Date.now();
  switch (msg.type) {
    case 'join': {
      ws.name = String(msg.name || 'ضيف').slice(0, 40) || 'ضيف';
      sendTo(ws, {
        type: 'welcome',
        clientId: ws.clientId,
        code: room.code,
        tracks: Object.values(room.tracks),
        current: { ...c },
        serverPos: serverPosNow(room, now),
        members: members(room),
      });
      broadcastPresence(room, ws);
      break;
    }
    case 'ping':
      sendTo(ws, { type: 'pong', t0: msg.t0, serverTs: now });
      break;
    case 'select': {
      if (!room.tracks[msg.hash]) break;
      c.hash = msg.hash;
      c.epoch = (c.epoch || 0) + 1;
      c.status = 'playing';
      c.anchorPos = 0;
      c.anchorTs = now;
      scheduleSave();
      broadcastState(room, msg.seq ? { clientId: ws.clientId, seq: msg.seq } : null);
      break;
    }
    case 'play': {
      if (!c.hash) break;
      if (c.status === 'paused') { c.status = 'playing'; c.anchorTs = now; }
      else if (c.status === 'stopped') { c.status = 'playing'; c.anchorPos = 0; c.anchorTs = now; }
      else break;
      scheduleSave();
      broadcastState(room, msg.seq ? { clientId: ws.clientId, seq: msg.seq } : null);
      break;
    }
    case 'pause': {
      if (!c.hash || c.status !== 'playing') break;
      c.anchorPos = serverPosNow(room, now);
      c.anchorTs = now;
      c.status = 'paused';
      scheduleSave();
      broadcastState(room, msg.seq ? { clientId: ws.clientId, seq: msg.seq } : null);
      break;
    }
    case 'seek': {
      if (!c.hash || (c.status !== 'playing' && c.status !== 'paused')) break;
      const pos = Number(msg.pos);
      if (!Number.isFinite(pos) || pos < 0) break;
      c.anchorPos = pos;
      c.anchorTs = now;
      scheduleSave();
      broadcastState(room, msg.seq ? { clientId: ws.clientId, seq: msg.seq } : null);
      break;
    }
    case 'ended': {
      if (msg.epoch !== c.epoch || c.status !== 'playing' || !c.hash) break;
      c.status = 'stopped';
      c.anchorPos = 0;
      c.anchorTs = now;
      scheduleSave();
      broadcastState(room);
      break;
    }
    case 'buffering':
      ws.buffering = !!msg.flag;
      broadcast(room, { type: 'peerBuffering', clientId: ws.clientId || '', flag: ws.buffering }, ws);
      break;
    case 'stateRequest':
      sendTo(ws, { type: 'state', current: { ...c }, serverPos: serverPosNow(room, now) });
      break;
    default:
      break;
  }
}

// ---------------- HTTP API ----------------
async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;

  if (pathname === '/api/rooms' && method === 'POST') {
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = makeCode();
      if (!rooms.has(code)) {
        rooms.set(code, { code, createdAt: Date.now(), tracks: {}, current: defaultCurrent(), clients: new Set() });
        scheduleSave();
        return sendJson(res, { code });
      }
    }
    return sendJson(res, { error: 'تعذر إنشاء غرفة، جرّب تاني' }, 500);
  }

  const roomMatch = pathname.match(/^\/api\/rooms\/([A-Z0-9]{8})(\/.*)?$/);
  if (!roomMatch) return sendJson(res, { error: 'مش لاقيه' }, 404);
  const [, code] = roomMatch;
  const rest = (roomMatch[2] || '').replace(/^\//, '');

  if (rest === '' && method === 'GET') {
    const ip = clientIp(req);
    if (!checkRate(ip)) return sendJson(res, { error: 'تجاوزت حد المحاولات، جرّب بعد دقيقة' }, 429);
    const room = rooms.get(code);
    return sendJson(res, room
      ? { exists: true, trackCount: Object.keys(room.tracks).length }
      : { exists: false, trackCount: 0 });
  }

  const room = rooms.get(code);
  if (!room) return sendJson(res, { error: 'الغرفة مش موجودة' }, 404);

  if (rest === 'tracks' && method === 'GET') {
    return sendJson(res, { tracks: Object.values(room.tracks) });
  }

  if (rest === 'stream' && method === 'POST') {
    const body = await readJson(req);
    const query = String(body.query || body.url || '').trim();
    const added = await addStreamQueryToRoom(room, query, {
      addedBy: body.addedBy || 'Stream',
      autoPlay: body.autoPlay !== false,
      limit: Math.min(20, Math.max(1, Number(body.limit) || 15)),
    });
    return sendJson(res, { ok: true, count: added.length, tracks: added });
  }

  if (rest === 'spotify' && method === 'POST') {
    const body = await readJson(req);
    const spUrl = String(body.url || '').trim();
    if (!spUrl || !/(spotify\.com|spotify\.link|spoti\.fi|spotify:)/i.test(spUrl)) {
      return sendJson(res, { error: 'اكتب رابط سبوتيفاي صحيح (أغنية أو بلايليست أو ألبوم)' }, 400);
    }
    const added = await addSpotifyUrlToRoom(room, spUrl, {
      addedBy: body.addedBy || 'Spotify',
      autoPlay: body.autoPlay !== false,
      limit: Math.min(20, Math.max(1, Number(body.limit) || 15)),
    });
    return sendJson(res, { ok: true, count: added.length, tracks: added });
  }

  if (rest === 'tracks/check' && method === 'POST') {
    const { hash } = await readJson(req);
    if (!HASH_RE.test(hash || '')) return sendJson(res, { error: 'hash غير صالح' }, 400);
    const track = room.tracks[hash];
    return sendJson(res, track ? { exists: true, track } : { exists: false });
  }

  if (rest === 'tracks/complete' && method === 'POST') {
    const body = await readJson(req);
    const { hash } = body;
    if (!HASH_RE.test(hash || '')) return sendJson(res, { error: 'hash غير صالح' }, 400);
    const audioFile = mediaPath(code, hash, 'audio');
    let stat;
    try { stat = await fsp.stat(audioFile); }
    catch { return sendJson(res, { error: 'ملف الصوت مش موجود' }, 400); }
    const prev = room.tracks[hash];
    let audioMime = normalizeAudioMime(body.audioMime) || (prev && prev.audioMime) || '';
    if (!audioMime) audioMime = await detectAudioMimeFromFile(audioFile, '');
    const peaks = sanitizePeaks(body.peaks) || (prev && prev.peaks) || null;
    const track = {
      hash,
      title: String(body.title || 'بدون عنوان').slice(0, 200),
      artist: String(body.artist || '').slice(0, 200),
      durationSec: Number.isFinite(body.durationSec) ? body.durationSec : null,
      lyricsType: body.lyricsType === 'ttml' || body.lyricsType === 'lrc' ? body.lyricsType : null,
      coverExt: body.coverExt || null,
      audioMime,
      peaks,
      size: stat.size,
      addedBy: String(body.addedBy || '').slice(0, 60),
      addedAt: prev ? prev.addedAt : Date.now(),
    };
    room.tracks[hash] = track;
    scheduleSave();
    broadcast(room, { type: 'trackAdded', track });
    return sendJson(res, { ok: true, track });
  }

  // Chunked audio upload (large files): parts then assemble. Each part is a
  // short request so long transfers survive tunnel hiccups; a failed part
  // can be retried by the client without restarting the whole upload.
  const partMatch = rest.match(/^tracks\/([a-f0-9]{64})\/audio\/part\/(\d{1,5})$/);
  if (partMatch && method === 'PUT') {
    const [, hash, idxStr] = partMatch;
    const idx = Number(idxStr);
    if (!Number.isInteger(idx) || idx < 0 || idx > 10000) return sendJson(res, { error: 'رقم جزء غير صالح' }, 400);
    const buf = await readBody(req, 8 * 1024 * 1024, 'الجزء');
    const partsDir = path.join(trackDir(code, hash), 'parts');
    await fsp.mkdir(partsDir, { recursive: true });
    await fsp.writeFile(path.join(partsDir, `part-${String(idx).padStart(5, '0')}`), buf);
    return sendJson(res, { ok: true, index: idx, size: buf.byteLength });
  }

  const assembleMatch = rest.match(/^tracks\/([a-f0-9]{64})\/audio\/assemble$/);
  if (assembleMatch && method === 'POST') {
    const hash = assembleMatch[1];
    const { parts } = await readJson(req);
    const n = Number(parts);
    if (!Number.isInteger(n) || n < 1 || n > 10000) return sendJson(res, { error: 'عدد أجزاء غير صالح' }, 400);
    const partsDir = path.join(trackDir(code, hash), 'parts');
    for (let i = 0; i < n; i++) {
      try { await fsp.stat(path.join(partsDir, `part-${String(i).padStart(5, '0')}`)); }
      catch { return sendJson(res, { error: 'في أجزاء ناقصة' }, 400); }
    }
    const outPath = mediaPath(code, hash, 'audio');
    await fsp.mkdir(trackDir(code, hash), { recursive: true });
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(outPath);
      out.on('error', reject);
      out.on('finish', resolve);
      (async () => {
        try {
          for (let i = 0; i < n; i++) {
            const pf = path.join(partsDir, `part-${String(i).padStart(5, '0')}`);
            await new Promise((res2, rej2) => {
              const rs = fs.createReadStream(pf);
              rs.on('error', rej2);
              rs.on('end', res2);
              rs.pipe(out, { end: false });
            });
          }
          out.end();
        } catch (e) { out.destroy(); reject(e); }
      })();
    });
    await fsp.rm(partsDir, { recursive: true, force: true });
    const stat = await fsp.stat(outPath);
    return sendJson(res, { ok: true, size: stat.size });
  }

  const mediaMatch = rest.match(/^tracks\/([a-f0-9]{64})\/(audio|lyrics|cover)$/);
  if (mediaMatch) {
    const [, hash, kind] = mediaMatch;
    const dir = trackDir(code, hash);

    if (kind === 'audio' && method === 'PUT') {
      const len = Number(req.headers['content-length'] || 0);
      if (len > MAX_AUDIO) return sendJson(res, { error: `حجم الأغنية أكبر من ${Math.round(MAX_AUDIO / 1048576)}MB` }, 413);
      const buf = await readBody(req, MAX_AUDIO, 'الأغنية');
      await fsp.mkdir(dir, { recursive: true });
      await fsp.rm(path.join(dir, 'parts'), { recursive: true, force: true });
      await fsp.writeFile(mediaPath(code, hash, 'audio'), buf);
      return sendJson(res, { ok: true });
    }

    if (kind === 'audio' && (method === 'GET' || method === 'HEAD')) {
      const track = room.tracks[hash];
      if (track && track.source === 'stream' && track.videoId) {
        const ac = new AbortController();
        res.on('close', () => ac.abort());
        try {
          let info = await getLiveStreamInfo(track.videoId, false);
          const makeHdrs = (inf) => {
            const h = { ...(inf.headers || {}) };
            if (req.headers.range) h.Range = req.headers.range;
            return h;
          };
          let up = await fetch(info.url, { method, headers: makeHdrs(info), signal: ac.signal });
          if (up.status === 403 || up.status === 410) {
            info = await getLiveStreamInfo(track.videoId, true);
            up = await fetch(info.url, { method, headers: makeHdrs(info), signal: ac.signal });
          }
          const outHdrs = {
            'content-type': up.headers.get('content-type') || info.mime || track.audioMime || 'audio/mp4',
            'accept-ranges': 'bytes',
            'access-control-allow-origin': '*',
            'cache-control': 'no-store',
          };
          for (const k of ['content-length', 'content-range']) {
            const v = up.headers.get(k);
            if (v) outHdrs[k] = v;
          }
          res.writeHead(up.status, outHdrs);
          if (method === 'HEAD' || !up.body) return res.end();
          const stream = Readable.fromWeb(up.body);
          stream.on('error', () => { if (!res.destroyed) res.destroy(); });
          res.on('close', () => stream.destroy());
          return stream.pipe(res);
        } catch (e) {
          if (ac.signal.aborted || res.destroyed) return;
          throw e;
        }
      }
      const file = mediaPath(code, hash, 'audio');
      let stat;
      try { stat = await fsp.stat(file); }
      catch { return sendJson(res, { error: 'مش موجود' }, 404); }
      const total = stat.size;
      const contentType = (track && track.audioMime) || await detectAudioMimeFromFile(file, '');
      const cacheHeaders = { 'cache-control': 'public, max-age=31536000, immutable' };
      const m = (req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/);
      if (!req.headers.range) {
        res.writeHead(200, {
          'content-type': contentType, 'content-length': total,
          'accept-ranges': 'bytes', 'access-control-allow-origin': '*',
          ...cacheHeaders,
        });
        if (method === 'HEAD') return res.end();
        const stream = fs.createReadStream(file);
        res.on('close', () => stream.destroy());
        stream.on('error', () => { if (!res.destroyed) res.destroy(); });
        return stream.pipe(res);
      }
      if (!m || (m[1] === '' && m[2] === '')) {
        res.writeHead(416, { 'content-range': `bytes */${total}` });
        return res.end();
      }
      let start, end;
      if (m[1] === '') { start = Math.max(0, total - parseInt(m[2], 10)); end = total - 1; }
      else { start = parseInt(m[1], 10); end = m[2] === '' ? total - 1 : parseInt(m[2], 10); }
      if (start > end || start >= total) {
        res.writeHead(416, { 'content-range': `bytes */${total}` });
        return res.end();
      }
      end = Math.min(end, total - 1);
      res.writeHead(206, {
        'content-type': contentType,
        'content-range': `bytes ${start}-${end}/${total}`,
        'content-length': end - start + 1,
        'accept-ranges': 'bytes', 'access-control-allow-origin': '*',
        ...cacheHeaders,
      });
      if (method === 'HEAD') return res.end();
      const stream = fs.createReadStream(file, { start, end });
      res.on('close', () => stream.destroy());
      stream.on('error', () => { if (!res.destroyed) res.destroy(); });
      return stream.pipe(res);
    }

    if (kind === 'lyrics' && method === 'PUT') {
      const ext = url.searchParams.get('ext');
      if (ext !== 'ttml' && ext !== 'lrc') return sendJson(res, { error: 'امتداد الليكس لازم ttml أو lrc' }, 400);
      const buf = await readBody(req, MAX_LYRICS, 'الليكس');
      await fsp.mkdir(dir, { recursive: true });
      await fsp.rm(mediaPath(code, hash, `lyrics.${ext === 'ttml' ? 'lrc' : 'ttml'}`), { force: true });
      await fsp.writeFile(mediaPath(code, hash, `lyrics.${ext}`), buf);
      return sendJson(res, { ok: true });
    }

    if (kind === 'lyrics' && method === 'GET') {
      for (const ext of ['ttml', 'lrc']) {
        try {
          const data = await fsp.readFile(mediaPath(code, hash, `lyrics.${ext}`));
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' });
          return res.end(data);
        } catch {}
      }
      return sendJson(res, { error: 'مفيش ليكس' }, 404);
    }

    if (kind === 'cover' && method === 'PUT') {
      let ext = (url.searchParams.get('ext') || 'jpg').toLowerCase();
      if (!COVER_EXTS.includes(ext)) ext = 'jpg';
      const buf = await readBody(req, MAX_COVER, 'الصورة');
      await fsp.mkdir(dir, { recursive: true });
      for (const e of COVER_EXTS) {
        if (e !== ext) await fsp.rm(mediaPath(code, hash, `cover.${e}`), { force: true });
      }
      await fsp.writeFile(mediaPath(code, hash, `cover.${ext}`), buf);
      return sendJson(res, { ok: true });
    }

    if (kind === 'cover' && method === 'GET') {
      const track = room.tracks[hash];
      const candidates = [...new Set([track && track.coverExt, ...COVER_EXTS].filter(Boolean))];
      for (const ext of candidates) {
        try {
          const data = await fsp.readFile(mediaPath(code, hash, `cover.${ext}`));
          res.writeHead(200, { 'content-type': COVER_TYPES[ext] || 'image/jpeg', 'access-control-allow-origin': '*' });
          return res.end(data);
        } catch {}
      }
      return sendJson(res, { error: 'مفيش كفر' }, 404);
    }

    return sendJson(res, { error: 'method غير مدعوم' }, 405);
  }

  const deleteMatch = rest.match(/^tracks\/([a-f0-9]{64})$/);
  if (deleteMatch && method === 'DELETE') {
    const hash = deleteMatch[1];
    if (!room.tracks[hash]) return sendJson(res, { error: 'مش موجودة' }, 404);
    delete room.tracks[hash];
    await fsp.rm(trackDir(code, hash), { recursive: true, force: true });
    let wasCurrent = false;
    if (room.current.hash === hash) {
      wasCurrent = true;
      room.current = { hash: null, epoch: (room.current.epoch || 0) + 1, status: 'idle', anchorPos: 0, anchorTs: Date.now() };
    }
    scheduleSave();
    broadcast(room, { type: 'trackRemoved', hash });
    if (wasCurrent) broadcastState(room);
    return sendJson(res, { ok: true });
  }

  return sendJson(res, { error: 'مش لاقيه' }, 404);
}

// ---------------- Static (public/) + SPA fallback ----------------
async function serveStatic(req, res, url) {
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { rel = '/'; }
  if (rel === '/') rel = '/index.html';
  let filePath = path.resolve(PUBLIC_DIR, '.' + (rel.startsWith('/') ? rel : '/' + rel));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403); return res.end();
  }
  let stat = null;
  try { stat = await fsp.stat(filePath); } catch {}
  if (!stat || !stat.isFile()) {
    // SPA fallback for extensionless paths (e.g. /r/<CODE>)
    if ((req.method === 'GET' || req.method === 'HEAD') && !path.extname(rel)) {
      filePath = path.join(PUBLIC_DIR, 'index.html');
      stat = await fsp.stat(filePath).catch(() => null);
    }
  }
  if (!stat || !stat.isFile()) { res.writeHead(404); return res.end('not found'); }
  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, { 'content-type': type, 'content-length': stat.size });
  if (req.method === 'HEAD') return res.end();
  return fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  (async () => {
    req.on('error', () => {});
    res.on('error', () => {});
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      return await serveStatic(req, res, url);
    } catch (e) {
      if (e && e.status) return sendJson(res, { error: e.message }, e.status);
      console.error('request failed:', e);
      if (!res.headersSent && !res.destroyed) sendJson(res, { error: 'حصلت مشكلة في السيرفر' }, 500);
      else { try { res.end(); } catch {} }
    }
  })();
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
  const m = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]{8})\/ws$/);
  const room = m && rooms.get(m[1]);
  if (!room) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.clientId = crypto.randomUUID();
    ws.name = '';
    ws.buffering = false;
    room.clients.add(ws);
    ws.on('message', (data) => handleWsMessage(room, ws, data));
    ws.on('close', () => {
      room.clients.delete(ws);
      if (ws.buffering) {
        broadcast(room, { type: 'peerBuffering', clientId: ws.clientId, flag: false });
      }
      broadcastPresence(room);
    });
    ws.on('error', () => {});
  });
});

process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err));
process.on('uncaughtException', (err) => console.error('uncaughtException:', err));

await loadRooms();
// Bind dual-stack (IPv4+IPv6): SSHunnels resolving "localhost" may try ::1 first.
server.listen(PORT, () => {
  console.log(`Sonora Sync server listening on port ${PORT} (${rooms.size} room(s) restored)`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    await saveNow();
    process.exit(0);
  });
}
