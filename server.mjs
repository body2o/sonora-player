// Sonora Sync — portable Node server (Render & any Node host).
// Same HTTP/WS protocol as the Cloudflare Worker version (src/room.js):
// rooms in memory + persisted registry (data/rooms.json), media on disk (uploads/).
// The Cloudflare Worker build (src/index.js + src/room.js) still works too.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const UPLOADS_DIR = path.join(ROOT, 'uploads');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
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

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 250);
}
async function saveNow() {
  try {
    await fsp.mkdir(DATA_DIR, { recursive: true });
    const data = {};
    for (const [code, r] of rooms) {
      data[code] = { code: r.code, createdAt: r.createdAt, tracks: r.tracks, current: r.current };
    }
    await fsp.writeFile(ROOMS_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('save rooms failed:', e.message);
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
function checkRate(ip) {
  const now = Date.now();
  const hits = (rateHits.get(ip) || []).filter((t) => now - t < 60000);
  if (hits.length >= 10) { rateHits.set(ip, hits); return false; }
  hits.push(now);
  rateHits.set(ip, hits);
  return true;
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
function broadcastState(room) {
  broadcast(room, { type: 'state', current: { ...room.current }, serverPos: serverPosNow(room) });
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
      broadcastState(room);
      break;
    }
    case 'play': {
      if (!c.hash) break;
      if (c.status === 'paused') { c.status = 'playing'; c.anchorTs = now; }
      else if (c.status === 'stopped') { c.status = 'playing'; c.anchorPos = 0; c.anchorTs = now; }
      else break;
      scheduleSave();
      broadcastState(room);
      break;
    }
    case 'pause': {
      if (!c.hash || c.status !== 'playing') break;
      c.anchorPos = serverPosNow(room, now);
      c.anchorTs = now;
      c.status = 'paused';
      scheduleSave();
      broadcastState(room);
      break;
    }
    case 'seek': {
      if (!c.hash || (c.status !== 'playing' && c.status !== 'paused')) break;
      const pos = Number(msg.pos);
      if (!Number.isFinite(pos) || pos < 0) break;
      c.anchorPos = pos;
      c.anchorTs = now;
      scheduleSave();
      broadcastState(room);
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
      broadcast(room, { type: 'peerBuffering', clientId: ws.clientId || '', flag: !!msg.flag }, ws);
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
    const ip = req.socket.remoteAddress || 'local';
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
    let stat;
    try { stat = await fsp.stat(mediaPath(code, hash, 'audio')); }
    catch { return sendJson(res, { error: 'ملف الصوت مش موجود' }, 400); }
    const prev = room.tracks[hash];
    const track = {
      hash,
      title: String(body.title || 'بدون عنوان').slice(0, 200),
      artist: String(body.artist || '').slice(0, 200),
      durationSec: Number.isFinite(body.durationSec) ? body.durationSec : null,
      lyricsType: body.lyricsType === 'ttml' || body.lyricsType === 'lrc' ? body.lyricsType : null,
      coverExt: body.coverExt || null,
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
      await fsp.writeFile(mediaPath(code, hash, 'audio'), buf);
      return sendJson(res, { ok: true });
    }

    if (kind === 'audio' && (method === 'GET' || method === 'HEAD')) {
      const file = mediaPath(code, hash, 'audio');
      let stat;
      try { stat = await fsp.stat(file); }
      catch { return sendJson(res, { error: 'مش موجود' }, 404); }
      const total = stat.size;
      const m = (req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/);
      if (!req.headers.range) {
        res.writeHead(200, {
          'content-type': 'audio/mpeg', 'content-length': total,
          'accept-ranges': 'bytes', 'access-control-allow-origin': '*',
        });
        if (method === 'HEAD') return res.end();
        return fs.createReadStream(file).pipe(res);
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
        'content-type': 'audio/mpeg',
        'content-range': `bytes ${start}-${end}/${total}`,
        'content-length': end - start + 1,
        'accept-ranges': 'bytes', 'access-control-allow-origin': '*',
      });
      if (method === 'HEAD') return res.end();
      return fs.createReadStream(file, { start, end }).pipe(res);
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
  let filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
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
      if (url.pathname === '/api/rooms' && req.method === 'POST') return await handleApi(req, res, url);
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
    room.clients.add(ws);
    ws.on('message', (data) => handleWsMessage(room, ws, data));
    ws.on('close', () => {
      room.clients.delete(ws);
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
