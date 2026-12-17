// Room Durable Object: owns one room's state, track registry, and
// WebSocket fan-out (hibernation). Media bytes live in R2 under
// rooms/<CODE>/<hash>/audio|lyrics.<ext>|cover.<ext>.

const HASH_RE = /^[a-f0-9]{64}$/;
const MAX_AUDIO = 60 * 1024 * 1024;
const MAX_LYRICS = 2 * 1024 * 1024;
const MAX_COVER = 5 * 1024 * 1024;
const COVER_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'gif'];
const COVER_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
};

const json = (obj, status = 200) => Response.json(obj, { status });

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.state = null;
    this.rateHits = new Map(); // ip -> [ts]
  }

  async ensureState() {
    if (!this.state) {
      this.state = await this.ctx.storage.get('state');
      if (!this.state) {
        this.state = {
          code: this.ctx.id.name,
          createdAt: Date.now(),
          tracks: {},
          current: { hash: null, epoch: 0, status: 'idle', anchorPos: 0, anchorTs: 0 },
        };
        await this.persist();
      }
    }
    return this.state;
  }

  async persist() {
    await this.ctx.storage.put('state', this.state);
  }

  serverPosNow(now = Date.now()) {
    const c = this.state.current;
    if (c.status === 'playing') return Math.max(0, c.anchorPos + (now - c.anchorTs) / 1000);
    return c.anchorPos;
  }

  members() {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const a = ws.deserializeAttachment();
        if (a) out.push({ clientId: a.clientId, name: a.name || '' });
      } catch {}
    }
    return out;
  }

  broadcast(obj, except) {
    const msg = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) {
      if (except && ws === except) continue;
      try { ws.send(msg); } catch {}
    }
  }

  sendTo(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }

  broadcastState(ack) {
    const payload = { type: 'state', current: { ...this.state.current }, serverPos: this.serverPosNow() };
    if (ack) {
      payload.ackClientId = ack.clientId;
      payload.ackSeq = ack.seq;
    }
    this.broadcast(payload);
  }

  broadcastPresence(except) {
    this.broadcast({ type: 'presence', members: this.members() }, except);
  }

  checkRate(ip) {
    const now = Date.now();
    if (this.rateHits.size > 200) {
      for (const [k, ts] of this.rateHits) {
        const fresh = ts.filter((t) => now - t < 60000);
        if (fresh.length) this.rateHits.set(k, fresh);
        else this.rateHits.delete(k);
      }
    }
    const hits = (this.rateHits.get(ip) || []).filter((t) => now - t < 60000);
    if (hits.length >= 10) { this.rateHits.set(ip, hits); return false; }
    hits.push(now);
    this.rateHits.set(ip, hits);
    return true;
  }

  mediaKey(hash, name) {
    return `rooms/${this.state.code}/${hash}/${name}`;
  }

  // Media adapter: R2 (env.MEDIA) when the bucket binding exists, else
  // Workers KV (env.MEDIA_KV). KV path caps audio at 24MB (KV value limit).
  maxAudioBytes() {
    return this.env.MEDIA ? MAX_AUDIO : 24 * 1024 * 1024;
  }

  async mediaPut(key, data, contentType) {
    if (this.env.MEDIA) {
      await this.env.MEDIA.put(key, data, { httpMetadata: { contentType } });
    } else if (this.env.MEDIA_KV) {
      const bytes = data instanceof ArrayBuffer ? data : await new Response(data).arrayBuffer();
      await this.env.MEDIA_KV.put(key, bytes, { metadata: { ct: contentType, size: bytes.byteLength } });
    }
  }

  async mediaGet(key) {
    if (this.env.MEDIA) {
      const o = await this.env.MEDIA.get(key);
      if (!o) return null;
      return {
        bytes: await o.arrayBuffer(),
        size: o.size,
        contentType: (o.httpMetadata && o.httpMetadata.contentType) || 'application/octet-stream',
      };
    }
    if (this.env.MEDIA_KV) {
      const r = await this.env.MEDIA_KV.getWithMetadata(key, { type: 'arrayBuffer' });
      if (r.value === null || r.value === undefined) return null;
      return {
        bytes: r.value,
        size: r.value.byteLength,
        contentType: (r.metadata && r.metadata.ct) || 'application/octet-stream',
      };
    }
    return null;
  }

  async mediaHead(key) {
    if (this.env.MEDIA) {
      const h = await this.env.MEDIA.head(key);
      return h ? { size: h.size, contentType: (h.httpMetadata && h.httpMetadata.contentType) || 'application/octet-stream' } : null;
    }
    if (this.env.MEDIA_KV) {
      const listed = await this.env.MEDIA_KV.list({ prefix: key, limit: 1 });
      const k = listed.keys && listed.keys[0];
      if (!k || k.name !== key) return null;
      return { size: k.metadata && k.metadata.size !== undefined ? k.metadata.size : null, contentType: (k.metadata && k.metadata.ct) || 'application/octet-stream' };
    }
    return null;
  }

  async mediaDelete(keys) {
    try {
      if (this.env.MEDIA) await this.env.MEDIA.delete(keys);
      else if (this.env.MEDIA_KV) { for (const k of keys) await this.env.MEDIA_KV.delete(k); }
    } catch {}
  }

  async fetch(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean); // ['api','rooms',CODE,...]
    const rest = parts.slice(3).join('/');

    // Room creation probe from the Worker entry (before lazy state load).
    if (rest === '__init__' && request.method === 'POST') {
      const existing = await this.ctx.storage.get('state');
      if (existing) { this.state = existing; return json({ exists: true }); }
      await this.ensureState();
      return json({ exists: false });
    }

    // Exists-check must not create a room for a random code.
    if (rest === '' && request.method === 'GET') {
      const ip = request.headers.get('cf-connecting-ip') || 'local';
      if (!this.checkRate(ip)) return json({ error: 'تجاوزت حد المحاولات، جرّب بعد دقيقة' }, 429);
      const existing = await this.ctx.storage.get('state');
      if (!existing) return json({ exists: false, trackCount: 0 });
      this.state = existing;
      return json({ exists: true, trackCount: Object.keys(existing.tracks || {}).length });
    }

    await this.ensureState();

    if (rest === 'ws' && (request.headers.get('Upgrade') || '').toLowerCase() === 'websocket') {
      const pair = new WebSocketPair();
      const server = pair[1];
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ clientId: crypto.randomUUID(), name: '' });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (rest === 'tracks' && request.method === 'GET') {
      return json({ tracks: Object.values(this.state.tracks) });
    }

    if (rest === 'tracks/check' && request.method === 'POST') {
      const { hash } = await request.json().catch(() => ({}));
      if (!HASH_RE.test(hash || '')) return json({ error: 'hash غير صالح' }, 400);
      const track = this.state.tracks[hash];
      return json(track ? { exists: true, track } : { exists: false });
    }

    if (rest === 'tracks/complete' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const { hash } = body;
      if (!HASH_RE.test(hash || '')) return json({ error: 'hash غير صالح' }, 400);
      const head = await this.mediaHead(this.mediaKey(hash, 'audio'));
      if (!head) return json({ error: 'ملف الصوت مش موجود' }, 400);
      const prev = this.state.tracks[hash];
      const peaks = Array.isArray(body.peaks) && body.peaks.length > 0 && body.peaks.length <= 256 &&
        body.peaks.every((v) => Number.isFinite(Number(v)))
        ? body.peaks.map((v) => Math.round(Math.min(1, Math.max(0, Number(v))) * 1000) / 1000)
        : ((prev && prev.peaks) || null);
      const track = {
        hash,
        title: String(body.title || 'بدون عنوان').slice(0, 200),
        artist: String(body.artist || '').slice(0, 200),
        durationSec: Number.isFinite(body.durationSec) ? body.durationSec : null,
        lyricsType: body.lyricsType === 'ttml' || body.lyricsType === 'lrc' ? body.lyricsType : null,
        coverExt: body.coverExt || null,
        peaks,
        size: head.size,
        addedBy: String(body.addedBy || '').slice(0, 60),
        addedAt: prev ? prev.addedAt : Date.now(),
      };
      this.state.tracks[hash] = track;
      await this.persist();
      this.broadcast({ type: 'trackAdded', track });
      return json({ ok: true, track });
    }

    const mediaMatch = rest.match(new RegExp(`^tracks/([a-f0-9]{64})/(audio|lyrics|cover)$`));
    if (mediaMatch) {
      const [, hash, kind] = mediaMatch;
      if (kind === 'audio' && request.method === 'PUT') return this.putAudio(request, hash);
      if (kind === 'audio' && (request.method === 'GET' || request.method === 'HEAD')) return this.getAudio(request, hash);
      if (kind === 'lyrics' && request.method === 'PUT') return this.putLyrics(request, hash);
      if (kind === 'lyrics' && request.method === 'GET') return this.getLyrics(hash);
      if (kind === 'cover' && request.method === 'PUT') return this.putCover(request, hash);
      if (kind === 'cover' && request.method === 'GET') return this.getCover(hash);
      return json({ error: 'method غير مدعوم' }, 405);
    }

    const deleteMatch = rest.match(/^tracks\/([a-f0-9]{64})$/);
    if (deleteMatch && request.method === 'DELETE') {
      const hash = deleteMatch[1];
      const track = this.state.tracks[hash];
      if (!track) return json({ error: 'مش موجودة' }, 404);
      delete this.state.tracks[hash];
      const keys = [
        this.mediaKey(hash, 'audio'),
        this.mediaKey(hash, 'lyrics.ttml'),
        this.mediaKey(hash, 'lyrics.lrc'),
        ...COVER_EXTS.map((e) => this.mediaKey(hash, `cover.${e}`)),
      ];
      await this.mediaDelete(keys);
      if (this.state.current.hash === hash) {
        const c = this.state.current;
        this.state.current = { hash: null, epoch: (c.epoch || 0) + 1, status: 'idle', anchorPos: 0, anchorTs: Date.now() };
        await this.persist();
        this.broadcast({ type: 'trackRemoved', hash });
        this.broadcastState();
      } else {
        await this.persist();
        this.broadcast({ type: 'trackRemoved', hash });
      }
      return json({ ok: true });
    }

    return json({ error: 'مش لاقيه' }, 404);
  }

  async putAudio(request, hash) {
    const max = this.maxAudioBytes();
    const len = Number(request.headers.get('content-length') || 0);
    if (len > max) return json({ error: `حجم الأغنية أكبر من ${Math.round(max / 1048576)}MB` }, 413);
    const buf = await request.arrayBuffer();
    if (buf.byteLength > max) return json({ error: `حجم الأغنية أكبر من ${Math.round(max / 1048576)}MB` }, 413);
    const key = this.mediaKey(hash, 'audio');
    await this.mediaPut(key, buf, request.headers.get('content-type') || 'audio/mpeg');
    return json({ ok: true });
  }

  async getAudio(request, hash) {
    const key = this.mediaKey(hash, 'audio');
    const head = await this.mediaHead(key);
    if (!head) return json({ error: 'مش موجود' }, 404);
    let total = head.size;
    const contentType = head.contentType || 'audio/mpeg';
    if (total === null || total === undefined) {
      const full = await this.mediaGet(key);
      if (!full) return json({ error: 'مش موجود' }, 404);
      total = full.size;
    }
    const range = request.headers.get('range');
    if (!range) {
      const obj = await this.mediaGet(key);
      if (!obj) return json({ error: 'مش موجود' }, 404);
      return new Response(request.method === 'HEAD' ? null : obj.bytes, {
        headers: {
          'content-type': contentType,
          'content-length': String(total),
          'accept-ranges': 'bytes',
          'access-control-allow-origin': '*',
          'cache-control': 'public, max-age=31536000, immutable',
        },
      });
    }
    const m = range.match(/^bytes=(\d*)-(\d*)$/);
    if (!m || (m[1] === '' && m[2] === '')) {
      return new Response(null, { status: 416, headers: { 'content-range': `bytes */${total}` } });
    }
    let start, end;
    if (m[1] === '') {
      const suffix = parseInt(m[2], 10);
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] === '' ? total - 1 : parseInt(m[2], 10);
    }
    if (start > end || start >= total) {
      return new Response(null, { status: 416, headers: { 'content-range': `bytes */${total}` } });
    }
    end = Math.min(end, total - 1);
    const length = end - start + 1;
    const obj = await this.mediaGet(key);
    if (!obj) return json({ error: 'مش موجود' }, 404);
    const slice = obj.bytes.slice(start, end + 1);
      return new Response(request.method === 'HEAD' ? null : slice, {
        status: 206,
        headers: {
          'content-type': contentType,
          'content-range': `bytes ${start}-${end}/${total}`,
          'content-length': String(length),
          'accept-ranges': 'bytes',
          'access-control-allow-origin': '*',
          'cache-control': 'public, max-age=31536000, immutable',
        },
      });
  }

  async putLyrics(request, hash) {
    const ext = new URL(request.url).searchParams.get('ext');
    if (ext !== 'ttml' && ext !== 'lrc') return json({ error: 'امتداد الليكس لازم ttml أو lrc' }, 400);
    const buf = await request.arrayBuffer();
    if (buf.byteLength > MAX_LYRICS) return json({ error: 'ملف الليكس أكبر من 2MB' }, 413);
    const other = ext === 'ttml' ? 'lrc' : 'ttml';
    await this.mediaDelete([this.mediaKey(hash, `lyrics.${other}`)]);
    await this.mediaPut(this.mediaKey(hash, `lyrics.${ext}`), buf, 'text/plain; charset=utf-8');
    return json({ ok: true });
  }

  async getLyrics(hash) {
    for (const ext of ['ttml', 'lrc']) {
      const obj = await this.mediaGet(this.mediaKey(hash, `lyrics.${ext}`));
      if (obj) {
        return new Response(obj.bytes, {
          headers: { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' },
        });
      }
    }
    return json({ error: 'مفيش ليكس' }, 404);
  }

  async putCover(request, hash) {
    let ext = (new URL(request.url).searchParams.get('ext') || 'jpg').toLowerCase();
    if (!COVER_EXTS.includes(ext)) ext = 'jpg';
    const buf = await request.arrayBuffer();
    if (buf.byteLength > MAX_COVER) return json({ error: 'الصورة أكبر من 5MB' }, 413);
    for (const e of COVER_EXTS) {
      if (e !== ext) await this.mediaDelete([this.mediaKey(hash, `cover.${e}`)]);
    }
    await this.mediaPut(this.mediaKey(hash, `cover.${ext}`), buf, COVER_TYPES[ext]);
    return json({ ok: true });
  }

  async getCover(hash) {
    const track = this.state.tracks[hash];
    const candidates = [...new Set([track && track.coverExt, ...COVER_EXTS].filter(Boolean))];
    for (const ext of candidates) {
      const obj = await this.mediaGet(this.mediaKey(hash, `cover.${ext}`));
      if (obj) {
        return new Response(obj.bytes, {
          headers: {
            'content-type': obj.contentType || COVER_TYPES[ext] || 'image/jpeg',
            'access-control-allow-origin': '*',
          },
        });
      }
    }
    return json({ error: 'مفيش كفر' }, 404);
  }

  async webSocketMessage(ws, message) {
    await this.ensureState();
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    let att = {};
    try { att = ws.deserializeAttachment() || {}; } catch {}
    const c = this.state.current;
    const now = Date.now();

    switch (msg.type) {
      case 'join': {
        att.name = String(msg.name || 'ضيف').slice(0, 40) || 'ضيف';
        att.clientId = att.clientId || crypto.randomUUID();
        try { ws.serializeAttachment(att); } catch {}
        this.sendTo(ws, {
          type: 'welcome',
          clientId: att.clientId,
          code: this.state.code,
          tracks: Object.values(this.state.tracks),
          current: { ...c },
          serverPos: this.serverPosNow(now),
          members: this.members(),
        });
        this.broadcastPresence(ws);
        break;
      }
      case 'ping':
        this.sendTo(ws, { type: 'pong', t0: msg.t0, serverTs: now });
        break;
      case 'select': {
        if (!this.state.tracks[msg.hash]) break;
        c.hash = msg.hash;
        c.epoch = (c.epoch || 0) + 1;
        c.status = 'playing';
        c.anchorPos = 0;
        c.anchorTs = now;
        await this.persist();
        this.broadcastState(msg.seq ? { clientId: att.clientId, seq: msg.seq } : null);
        break;
      }
      case 'play': {
        if (!c.hash) break;
        if (c.status === 'paused') {
          c.status = 'playing'; c.anchorTs = now;
        } else if (c.status === 'stopped') {
          c.status = 'playing'; c.anchorPos = 0; c.anchorTs = now;
        } else break;
        await this.persist();
        this.broadcastState(msg.seq ? { clientId: att.clientId, seq: msg.seq } : null);
        break;
      }
      case 'pause': {
        if (!c.hash || c.status !== 'playing') break;
        c.anchorPos = this.serverPosNow(now);
        c.anchorTs = now;
        c.status = 'paused';
        await this.persist();
        this.broadcastState(msg.seq ? { clientId: att.clientId, seq: msg.seq } : null);
        break;
      }
      case 'seek': {
        if (!c.hash || (c.status !== 'playing' && c.status !== 'paused')) break;
        const pos = Number(msg.pos);
        if (!Number.isFinite(pos) || pos < 0) break;
        c.anchorPos = pos;
        c.anchorTs = now;
        await this.persist();
        this.broadcastState(msg.seq ? { clientId: att.clientId, seq: msg.seq } : null);
        break;
      }
      case 'ended': {
        if (msg.epoch !== c.epoch || c.status !== 'playing' || !c.hash) break;
        c.status = 'stopped';
        c.anchorPos = 0;
        c.anchorTs = now;
        await this.persist();
        this.broadcastState();
        break;
      }
      case 'buffering':
        att.buffering = !!msg.flag;
        try { ws.serializeAttachment(att); } catch {}
        this.broadcast({ type: 'peerBuffering', clientId: att.clientId || '', flag: att.buffering }, ws);
        break;
      case 'stateRequest':
        this.sendTo(ws, { type: 'state', current: { ...c }, serverPos: this.serverPosNow(now) });
        break;
      default:
        break;
    }
  }

  async webSocketClose(ws) {
    let att = {};
    try { att = ws.deserializeAttachment() || {}; } catch {}
    try { ws.close(); } catch {}
    await this.ensureState();
    if (att.buffering && att.clientId) {
      this.broadcast({ type: 'peerBuffering', clientId: att.clientId, flag: false });
    }
    this.broadcastPresence();
  }

  async webSocketError(ws) {
    try { ws.close(); } catch {}
  }
}
