/* SonoraCore — pure parsers + sync math.
   Loaded in the browser as /app.js; required by Node tests (tests/parsers.test.mjs).
   No DOM access in this section. Browser UI init lives below the core export,
   guarded by `typeof document !== 'undefined'`. */
(function (global) {
  'use strict';

  function parseTimecode(str) {
    if (typeof str !== 'string') return null;
    let s = str.trim();
    if (!s) return null;
    if (/^\d+(?:\.\d+)?ms$/i.test(s)) {
      const ms = parseFloat(s.slice(0, -2));
      return Number.isFinite(ms) ? ms / 1000 : null;
    }
    if (/^\d+(?:\.\d+)?s$/i.test(s)) {
      const sec = parseFloat(s.slice(0, -1));
      return Number.isFinite(sec) ? sec : null;
    }
    const parts = s.split(':');
    if (parts.length > 3) return null;
    // Last part may carry a fraction after '.' or ','.
    const last = parts[parts.length - 1];
    const fracMatch = last.match(/^(\d+)(?:[.,](\d+))?$/);
    if (!fracMatch) return null;
    const secs = parseInt(fracMatch[1], 10);
    const frac = fracMatch[2] ? parseInt(fracMatch[2], 10) / Math.pow(10, fracMatch[2].length) : 0;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!/^\d+$/.test(parts[i])) return null;
    }
    const nums = parts.slice(0, -1).map((p) => parseInt(p, 10));
    if (nums.length === 0) return secs + frac;
    if (nums.length === 1) return nums[0] * 60 + secs + frac;
    return nums[0] * 3600 + nums[1] * 60 + secs + frac;
  }

  function decodeEntities(text) {
    return String(text)
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
      .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)))
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }

  function stripTags(html) {
    return decodeEntities(String(html).replace(/<[^>]*>/g, ''));
  }

  function parseAttrs(tagInner) {
    const attrs = {};
    const re = /([\w:.-]+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/g;
    let m;
    while ((m = re.exec(tagInner)) !== null) {
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      attrs[m[1].toLowerCase()] = v;
    }
    return attrs;
  }

  function roleOf(attrs) {
    return attrs['ttm:role'] || attrs['role'] || '';
  }

  // Find the matching </span> for a span whose content starts at `from`.
  // Handles nested spans by depth counting. Returns {innerEnd, after} or null.
  function findSpanEnd(html, from) {
    const re = /<\/?span\b[^>]*>/gi;
    re.lastIndex = from;
    let depth = 1;
    let m;
    while ((m = re.exec(html)) !== null) {
      const tag = m[0];
      if (tag.startsWith('</')) {
        depth -= 1;
        if (depth === 0) return { innerEnd: m.index, after: m.index + tag.length };
      } else if (!tag.endsWith('/>')) {
        depth += 1;
      }
    }
    return null;
  }

  function parseTTML(xml) {
    const empty = { mode: 'line', lines: [] };
    if (typeof xml !== 'string' || !xml) return empty;
    const cleanXml = xml.replace(/<!--[\s\S]*?-->/g, '');
    const lines = [];
    let anyWords = false;
    try {
      const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p\s*>/gi;
      let pm;
      while ((pm = pRe.exec(cleanXml)) !== null) {
        const pAttrs = parseAttrs(pm[1]);
        const start = parseTimecode(pAttrs['begin']);
        if (start === null) continue;
        const pDur = parseTimecode(pAttrs['dur']);
        const end = parseTimecode(pAttrs['end']) ?? (pDur !== null ? start + pDur : start);
        const inner = pm[2];

        const words = [];
        const translationParts = [];
        const bgParts = [];
        let hasUntimedText = false;
        let lastIndex = 0;
        const spanOpenRe = /<span\b[^>]*>/i;
        for (;;) {
          const rest = inner.slice(lastIndex);
          const sm = spanOpenRe.exec(rest);
          const textBefore = sm ? rest.slice(0, sm.index) : rest;
          if (stripTags(textBefore).trim()) hasUntimedText = true;
          if (!sm) break;

          const openTag = sm[0];
          const openStart = lastIndex + sm.index;
          const openEnd = openStart + openTag.length;
          if (openTag.endsWith('/>')) { lastIndex = openEnd; continue; }
          const spanAttrs = parseAttrs(openTag.slice('<span'.length, -1));
          const spanEnd = findSpanEnd(inner, openEnd);
          const innerEnd = spanEnd ? spanEnd.innerEnd : inner.length;
          const after = spanEnd ? spanEnd.after : inner.length;
          const textContent = stripTags(inner.slice(openEnd, innerEnd)).trim();
          const role = roleOf(spanAttrs);
          if (role === 'x-translation') {
            if (textContent) translationParts.push(textContent);
          } else if (role === 'x-bg') {
            if (textContent) bgParts.push(textContent);
          } else if (textContent) {
            const wStart = parseTimecode(spanAttrs['begin']) ?? start;
            const wDur = parseTimecode(spanAttrs['dur']);
            const wEnd = parseTimecode(spanAttrs['end']) ?? (wDur !== null ? wStart + wDur : wStart);
            words.push({
              text: textContent,
              start: wStart,
              end: wEnd,
              spaceBefore: words.length > 0 ? /\s/.test(stripTags(textBefore)) : false,
            });
          }
          lastIndex = after;
          if (!spanEnd) break;
        }

        const line = { start, end, words: null };
        if (!hasUntimedText && words.length > 0) {
          line.words = words;
          anyWords = true;
        } else {
          const plain = stripTags(inner).replace(/\s+/g, ' ').trim();
          if (!plain && !translationParts.length && !bgParts.length) continue;
          line.text = plain;
        }
        if (translationParts.length) line.translation = translationParts.join(' ');
        if (bgParts.length) line.bg = bgParts.join(' ');
        lines.push(line);
      }
    } catch (e) {
      return { mode: 'line', lines: lines.filter((l) => l.words || l.text) };
    }
    lines.sort((a, b) => a.start - b.start);
    return { mode: anyWords ? 'word' : 'line', lines };
  }

  function lrcStampToSec(mm, ss, frac) {
    let t = parseInt(mm, 10) * 60 + parseInt(ss, 10);
    if (frac) t += parseInt(frac, 10) / Math.pow(10, frac.length);
    return t;
  }

  function parseLRC(text) {
    const rawLines = [];
    if (typeof text !== 'string' || !text) return { mode: 'line', lines: [] };
    const lineRe = /^\[(\d{1,3}):(\d{2})(?:[.:](\d+))?\]\s?(.*)$/;
    const tagRe = /<(\d{1,3}):(\d{2})(?:[.:](\d+))?>/g;
    for (const raw of text.split(/\r?\n/)) {
      const lm = lineRe.exec(raw.trim());
      if (!lm) continue;
      const start = lrcStampToSec(lm[1], lm[2], lm[3]);
      const rest = lm[4];
      const tags = [...rest.matchAll(tagRe)];
      if (tags.length === 0) {
        const t = rest.trim();
        if (t) rawLines.push({ start, words: null, text: t });
        continue;
      }
      const words = [];
      let prevEndedWithSpace = false;
      // Untimed preamble before the first word tag (rare).
      const preamble = rest.slice(0, tags[0].index);
      if (preamble.trim()) {
        for (const tok of preamble.trim().split(/\s+/)) {
          words.push({ text: tok, start, end: start, spaceBefore: words.length > 0 });
        }
        prevEndedWithSpace = /\s$/.test(preamble);
      }
      tags.forEach((tag, i) => {
        const t0 = lrcStampToSec(tag[1], tag[2], tag[3]);
        const segStart = tag.index + tag[0].length;
        const segEnd = i + 1 < tags.length ? tags[i + 1].index : rest.length;
        const seg = rest.slice(segStart, segEnd);
        const tokens = seg.trim() ? seg.trim().split(/\s+/) : [];
        tokens.forEach((tok, j) => {
          words.push({
            text: tok,
            start: t0,
            end: t0,
            spaceBefore: j > 0 ? true : (words.length > 0 ? (prevEndedWithSpace || /^\s/.test(seg)) : false),
          });
        });
        prevEndedWithSpace = /\s$/.test(seg);
      });
      if (words.length) rawLines.push({ start, words, text: undefined });
    }
    rawLines.sort((a, b) => a.start - b.start);
    // Assign word ends: next word start, else next line start, else start+2.
    rawLines.forEach((line, li) => {
      if (!line.words) return;
      const fallbackEnd = li + 1 < rawLines.length ? rawLines[li + 1].start : null;
      line.words.forEach((w, wi) => {
        if (wi + 1 < line.words.length) w.end = line.words[wi + 1].start;
        else if (fallbackEnd !== null) w.end = fallbackEnd;
        else w.end = w.start + 2;
      });
    });
    const lines = rawLines.map((l) => {
      const out = { start: l.start, end: l.end ?? l.start, words: l.words };
      if (l.text !== undefined) out.text = l.text;
      // Line end = next line start for plain lines is filled by renderer timing;
      // keep end = start here and let renderer advance by next line start.
      return out;
    });
    return { mode: lines.some((l) => l.words) ? 'word' : 'line', lines };
  }

  function decodeTextFrame(bytes) {
    if (!bytes || bytes.length === 0) return '';
    const enc = bytes[0];
    const payload = bytes.subarray(1);
    const label = enc === 0 ? 'windows-1252' : enc === 1 ? 'utf-16' : enc === 2 ? 'utf-16be' : 'utf-8';
    try {
      return new TextDecoder(label).decode(payload).replace(/\0.*$/s, '').trim();
    } catch (e) {
      try { return new TextDecoder('utf-8').decode(payload).replace(/\0.*$/s, '').trim(); }
      catch (e2) { return ''; }
    }
  }

  function parseID3(arrayBuffer) {
    const out = {};
    try {
      if (!arrayBuffer || arrayBuffer.byteLength < 10) return out;
      const b = new Uint8Array(arrayBuffer);
      if (!(b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33)) return out; // 'ID3'
      const major = b[3];
      const flags = b[5];
      const size = (b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9];
      let offset = 10;
      if (flags & 0x40) { // extended header
        if (major === 3) {
          const ext = (b[offset] << 24) | (b[offset + 1] << 16) | (b[offset + 2] << 8) | b[offset + 3];
          offset += 4 + ext;
        } else {
          const ext = (b[offset] << 21) | (b[offset + 1] << 14) | (b[offset + 2] << 7) | b[offset + 3];
          offset += ext;
        }
      }
      const end = Math.min(10 + size, b.length);
      while (offset + 10 <= end) {
        const id = String.fromCharCode(b[offset], b[offset + 1], b[offset + 2], b[offset + 3]);
        if (!/^[A-Z0-9]{4}$/.test(id)) break;
        const frameSize = major === 4
          ? (((b[offset + 4] & 0x7f) << 21) | ((b[offset + 5] & 0x7f) << 14) | ((b[offset + 6] & 0x7f) << 7) | (b[offset + 7] & 0x7f))
          : (((b[offset + 4] << 24) | (b[offset + 5] << 16) | (b[offset + 6] << 8) | b[offset + 7]) >>> 0);
        if (frameSize <= 0) break;
        const dataStart = offset + 10;
        const dataEnd = Math.min(dataStart + frameSize, b.length);
        if (dataStart > b.length) break;
        const data = b.subarray(dataStart, dataEnd);
        if (id === 'TIT2') out.title = decodeTextFrame(data);
        else if (id === 'TPE1') out.artist = decodeTextFrame(data);
        else if (id === 'TLEN') {
          const ms = parseInt(decodeTextFrame(data), 10);
          if (Number.isFinite(ms)) out.durationSec = ms / 1000;
        } else if (id === 'APIC' && data.length > 4) {
          const enc = data[0];
          let mimeEnd = -1;
          for (let i = 1; i < data.length; i++) { if (data[i] === 0) { mimeEnd = i; break; } }
          if (mimeEnd > 1) {
            const mime = new TextDecoder('ascii').decode(data.subarray(1, mimeEnd));
            let pos = mimeEnd + 2; // skip terminator + picture-type byte
            // Skip description to its terminator.
            if (enc === 1 || enc === 2) {
              let found = -1;
              for (let i = pos; i + 1 < data.length; i += 2) { if (data[i] === 0 && data[i + 1] === 0) { found = i; break; } }
              pos = found >= 0 ? found + 2 : data.length;
            } else {
              let found = -1;
              for (let i = pos; i < data.length; i++) { if (data[i] === 0) { found = i; break; } }
              pos = found >= 0 ? found + 1 : data.length;
            }
            if (pos < data.length) {
              out.cover = { mime, data: data.slice(pos).buffer };
            }
          }
        }
        offset = dataStart + frameSize;
      }
    } catch (e) {
      return out;
    }
    return out;
  }

  function targetPosition(current, serverNowMs) {
    if (!current) return 0;
    const anchorPos = Number(current.anchorPos) || 0;
    if (current.status === 'playing') {
      const anchorTs = Number(current.anchorTs) || 0;
      return Math.max(0, anchorPos + (serverNowMs - anchorTs) / 1000);
    }
    return anchorPos;
  }

  function driftAction(driftSec) {
    if (!Number.isFinite(driftSec)) return { action: 'none' };
    const d = driftSec;
    if (Math.abs(d) > 0.7) return { action: 'seek' };
    if (Math.abs(d) > 0.06) {
      const rate = Math.min(1.06, Math.max(0.94, 1 + d * 0.5));
      return { action: 'rate', rate };
    }
    return { action: 'none' };
  }

  function estimateOffset(samples) {
    if (!samples || samples.length === 0) return 0;
    let best = null;
    for (const s of samples) {
      const rtt = s.t1 - s.t0;
      if (best === null || rtt < best.rtt) best = { rtt, offset: s.serverTs - (s.t0 + s.t1) / 2 };
    }
    return best ? best.offset : 0;
  }

  async function sha256Hex(arrayBuffer) {
    const digest = await crypto.subtle.digest('SHA-256', arrayBuffer);
    return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
  }

  // Group dropped/picked files into {audio, lyrics?, cover?} bundles by
  // lowercased basename-without-extension. Lyrics-only bundles are dropped.
  // A generic cover.jpg/folder.* image becomes the fallback cover for
  // bundles without a same-basename sidecar.
  function pairDroppedFiles(files) {
    const AUDIO_EXTS = ['mp3', 'flac', 'm4a', 'ogg', 'wav', 'opus'];
    const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'gif'];
    const extOf = (name) => {
      const i = String(name).lastIndexOf('.');
      return i > 0 ? String(name).slice(i + 1).toLowerCase() : '';
    };
    const baseOf = (name) => {
      const s = String(name);
      const i = s.lastIndexOf('.');
      return (i > 0 ? s.slice(0, i) : s).toLowerCase();
    };
    const byBase = new Map();
    const order = [];
    const entryFor = (base) => {
      if (!byBase.has(base)) {
        byBase.set(base, { audio: null, lyrics: null, cover: null, base });
        order.push(base);
      }
      return byBase.get(base);
    };
    for (const f of files || []) {
      const name = (f && f.name) || '';
      if (!name) continue;
      const ext = extOf(name);
      const base = baseOf(name);
      if (AUDIO_EXTS.includes(ext)) {
        const e = entryFor(base);
        if (!e.audio) e.audio = f;
      } else if (ext === 'ttml' || ext === 'lrc') {
        const e = entryFor(base);
        if (!e.lyrics || (ext === 'ttml' && e.lyrics.ext === 'lrc')) e.lyrics = { file: f, ext };
      } else if (IMAGE_EXTS.includes(ext)) {
        const e = entryFor(base);
        if (!e.cover) e.cover = f;
      }
    }
    const genericCoverEntry = byBase.get('cover') || byBase.get('folder');
    const genericCover = genericCoverEntry && genericCoverEntry.cover && !genericCoverEntry.audio
      ? genericCoverEntry.cover : null;
    const out = [];
    for (const base of order) {
      const e = byBase.get(base);
      if (!e.audio) continue;
      if (!e.cover && genericCover && genericCoverEntry.base !== base) e.cover = genericCover;
      const bundle = { audio: e.audio };
      if (e.lyrics) bundle.lyrics = e.lyrics;
      if (e.cover) bundle.cover = e.cover;
      out.push(bundle);
    }
    return out;
  }

  function extractPeaksFromSamples(ch, count = 140) {
    if (!ch || !ch.length || count <= 0) return [];
    const block = Math.max(1, Math.floor(ch.length / count));
    const stride = Math.max(1, Math.floor(block / 200));
    const arr = [];
    for (let i = 0; i < count; i++) {
      let max = 0;
      const off = i * block;
      const limit = Math.min(block, ch.length - off);
      for (let j = 0; j < limit; j += stride) {
        const v = Math.abs(ch[off + j] || 0);
        if (v > max) max = v;
      }
      arr.push(Math.round(Math.min(1, max) * 1000) / 1000);
    }
    return arr;
  }

  const SonoraCore = {
    parseTimecode,
    parseTTML,
    parseLRC,
    parseID3,
    targetPosition,
    driftAction,
    estimateOffset,
    sha256Hex,
    pairDroppedFiles,
    extractPeaksFromSamples,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = SonoraCore;
  global.SonoraCore = SonoraCore;
})(typeof window !== 'undefined' ? window : globalThis);

/* ------------------------------------------------------------------ */
/* Browser UI. Tasks 4 (entry/layout/prefs) now; playback engine and   */
/* upload/library wiring are inserted at the TASKS-5-6-HOOKS marker.  */
/* ------------------------------------------------------------------ */
if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', initSonoraApp);
}

function initSonoraApp() {
  const $ = (id) => document.getElementById(id);
  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); }
      catch (e) { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
    },
  };

  /* ---- preferences (font scale / translation / blur / fx / volume) ---- */
  const prefs = Object.assign(
    { fontScale: 1, showTranslation: true, blurNeighbors: true, wavyBg: true, wordFx: true, beatBars: true, volume: 0.9 },
    store.get('sonora:prefs', {})
  );
  function applyPrefs() {
    document.documentElement.style.setProperty('--lyr-scale', String(prefs.fontScale));
    document.body.classList.toggle('hide-tr', !prefs.showTranslation);
    document.body.classList.toggle('no-blur', !prefs.blurNeighbors);
    document.body.classList.toggle('no-wave-bg', !prefs.wavyBg);
    document.body.classList.toggle('no-word-fx', !prefs.wordFx);
    $('fontRange').value = String(prefs.fontScale);
    $('toggleTranslation').checked = !!prefs.showTranslation;
    $('toggleBlur').checked = !!prefs.blurNeighbors;
    $('toggleWavyBg').checked = !!prefs.wavyBg;
    $('toggleWordFx').checked = !!prefs.wordFx;
    $('toggleBeatBars').checked = !!prefs.beatBars;
  }
  function savePrefs() { store.set('sonora:prefs', prefs); }
  $('fontRange').addEventListener('input', (e) => { prefs.fontScale = parseFloat(e.target.value); applyPrefs(); savePrefs(); });
  $('toggleTranslation').addEventListener('change', (e) => { prefs.showTranslation = e.target.checked; applyPrefs(); savePrefs(); });
  $('toggleBlur').addEventListener('change', (e) => { prefs.blurNeighbors = e.target.checked; applyPrefs(); savePrefs(); });
  $('toggleWavyBg').addEventListener('change', (e) => { prefs.wavyBg = e.target.checked; applyPrefs(); savePrefs(); });
  $('toggleWordFx').addEventListener('change', (e) => { prefs.wordFx = e.target.checked; applyPrefs(); savePrefs(); });
  $('toggleBeatBars').addEventListener('change', (e) => {
    prefs.beatBars = e.target.checked;
    applyPrefs();
    savePrefs();
    if (typeof drawWave === 'function') drawWave();
  });
  applyPrefs();

  /* ---- room entry / routing ---- */
  let room = null; // {code, name} after entering
  const roomCodeFromUrl = () => {
    const m = location.pathname.match(/^\/r\/([A-Za-z0-9]{8})/);
    if (m) return m[1].toUpperCase();
    const q = new URLSearchParams(location.search).get('room');
    return q ? q.toUpperCase() : null;
  };
  const entryError = (text) => { $('entryError').textContent = text || ''; };

  function enterRoom(code, name) {
    store.set('sonora:name:' + code, name);
    room = { code, name };
    $('entryScreen').hidden = true;
    $('playerScreen').hidden = false;
    if (location.pathname !== '/r/' + code) history.replaceState(null, '', '/r/' + code);
    document.dispatchEvent(new CustomEvent('sonora:enter-room', { detail: { code, name } }));
  }

  async function roomExists(code) {
    const r = await fetch('/api/rooms/' + encodeURIComponent(code));
    if (r.status === 429) throw new Error('محاولات كتير، استنى دقيقة وجرّب تاني');
    const data = await r.json().catch(() => ({}));
    return !!data.exists;
  }

  $('btnCreateRoom').addEventListener('click', async () => {
    entryError('');
    const name = $('createName').value.trim() || 'ضيف';
    const btn = $('btnCreateRoom');
    btn.disabled = true;
    try {
      const r = await fetch('/api/rooms', { method: 'POST' });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.code) throw new Error('تعذر إنشاء الغرفة، جرّب تاني');
      enterRoom(data.code, name);
    } catch (e) {
      entryError(e.message || 'حصلت مشكلة، جرّب تاني');
      btn.disabled = false;
    }
  });

  $('btnJoinRoom').addEventListener('click', async () => {
    entryError('');
    const code = ($('joinCode').value.trim() || roomCodeFromUrl() || '').toUpperCase();
    const name = $('joinName').value.trim() || 'ضيف';
    if (!/^[A-Z0-9]{8}$/.test(code)) { entryError('الكود لازم يكون 8 حروف أو أرقام'); return; }
    const btn = $('btnJoinRoom');
    btn.disabled = true;
    try {
      if (!(await roomExists(code))) { entryError('الغرفة دي مش موجودة — اتأكد من الكود'); return; }
      enterRoom(code, name);
    } catch (e) {
      entryError(e.message || 'حصلت مشكلة في الاتصال، جرّب تاني');
    } finally {
      btn.disabled = false;
    }
  });

  $('createName').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnCreateRoom').click(); });
  $('joinCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnJoinRoom').click(); });
  $('joinName').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnJoinRoom').click(); });

  const urlCode = roomCodeFromUrl();
  if (urlCode) {
    const storedName = store.get('sonora:name:' + urlCode, null);
    if (storedName) {
      enterRoom(urlCode, storedName);
    } else {
      // Name prompt mode: hide create panel, prefill + lock the code.
      $('createPanel').hidden = true;
      $('joinCode').value = urlCode;
      $('joinCode').disabled = true;
      setTimeout(() => $('joinName').focus(), 50);
    }
  }

  /* ---- top bar: copy link / fullscreen / settings popover ---- */
  $('btnCopyLink').addEventListener('click', async () => {
    if (!room) return;
    const link = location.origin + '/r/' + room.code;
    const btn = $('btnCopyLink');
    try { await navigator.clipboard.writeText(link); }
    catch (e) { window.prompt('انسخ اللينك:', link); return; }
    const old = btn.innerHTML;
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5 9.5 18 20 6.5"/></svg>';
    btn.title = 'اتنسخ';
    setTimeout(() => { btn.innerHTML = old; btn.title = 'نسخ لينك الغرفة'; }, 1500);
  });

  $('btnFullscreen').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen().catch(() => {});
  });

  const settingsPop = $('settingsPop');
  $('btnSettings').addEventListener('click', (e) => {
    e.stopPropagation();
    settingsPop.hidden = !settingsPop.hidden;
  });
  settingsPop.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => { settingsPop.hidden = true; });

  /* ---- drawer open/close ---- */
  const drawer = $('drawer');
  const openDrawer = () => drawer.classList.add('open');
  const closeDrawer = () => drawer.classList.remove('open');
  $('btnLibrary').addEventListener('click', openDrawer);
  $('drawerClose').addEventListener('click', closeDrawer);
  $('btnEmptyUpload').addEventListener('click', openDrawer);
  $('btnStoppedLibrary').addEventListener('click', openDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeDrawer(); settingsPop.hidden = true; }
  });

  /* ================= Task 5: playback engine + sync + lyrics ================= */
  const C = window.SonoraCore;
  const PLAY_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>';
  const PAUSE_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>';
  const audio = $('audioEl');
  const initialVol = Number.isFinite(prefs.volume) ? Math.min(1, Math.max(0, prefs.volume)) : 0.9;
  $('volumeRange').value = String(initialVol);
  audio.volume = initialVol;

  const tracksByHash = new Map();
  let current = { hash: null, epoch: 0, status: 'idle', anchorPos: 0, anchorTs: 0 };
  let ws = null;
  let wsReady = false;
  let myClientId = null;
  let pingSamples = [];
  let offsetMs = 0;
  let reconnectTimer = null;
  let loadedHash = null;
  let lyricsData = null;
  let lineEls = [];
  let lineWordSpans = [];
  let activeIdx = -1;
  let follow = true;
  let lyricOffsetSec = 0;
  let peaksCache = new Map();
  let peaks = null;
  let endedSent = false;
  let latestServerPos = 0;
  let lastRafTime = NaN;
  let autoplayBlocked = false;
  let waveDragging = false;
  let cmdSeq = 0;
  let pendingAckSeq = 0;
  let pendingAckTimer = null;
  let activeBlobUrl = null;
  const memAudioCache = new Map();
  const bufferingClients = new Set();

  function revokeActiveBlob() {
    if (activeBlobUrl) {
      URL.revokeObjectURL(activeBlobUrl);
      activeBlobUrl = null;
    }
  }
  async function getCachedAudioBlob(hash) {
    if (memAudioCache.has(hash)) return memAudioCache.get(hash);
    if (typeof caches === 'undefined') return null;
    try {
      const cache = await caches.open('sonora-audio-v1');
      const res = await cache.match('/__sonora_audio/' + hash);
      if (res) return await res.blob();
    } catch (e) {}
    return null;
  }
  async function putCachedAudio(hash, blob) {
    if (!blob) return;
    if (memAudioCache.size >= 4) {
      const firstKey = memAudioCache.keys().next().value;
      if (firstKey && firstKey !== hash) memAudioCache.delete(firstKey);
    }
    memAudioCache.set(hash, blob);
    if (typeof caches === 'undefined') return;
    try {
      const cache = await caches.open('sonora-audio-v1');
      await cache.put('/__sonora_audio/' + hash, new Response(blob, { headers: { 'content-type': blob.type || 'audio/mpeg' } }));
    } catch (e) {}
  }
  const bgCaching = new Set();
  async function warmAudioCache(hash) {
    if (!hash || bgCaching.has(hash) || memAudioCache.has(hash)) return;
    bgCaching.add(hash);
    try {
      if (await getCachedAudioBlob(hash)) return;
      const r = await fetch(trackUrl(hash, 'audio'));
      if (!r.ok) return;
      const blob = await r.blob();
      await putCachedAudio(hash, blob);
    } catch (e) {
    } finally {
      bgCaching.delete(hash);
    }
  }

  const serverNow = () => Date.now() + offsetMs;
  const trackUrl = (hash, kind) => `/api/rooms/${room.code}/tracks/${hash}/${kind}`;
  const fmtTime = (s) => {
    if (!Number.isFinite(s) || s < 0) s = 0;
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${String(sec).padStart(2, '0')}`;
  };
  const isRTLText = (t) => /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(t || '');

  function colorFor(seed) {
    let h = 0;
    const s = String(seed || 'x');
    for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const hues = [38, 18, 150, 200, 265, 330];
    return `hsl(${hues[h % hues.length]} 65% 68%)`;
  }

  function renderPresence(members) {
    const bar = $('presenceBar');
    bar.innerHTML = '';
    (members || []).forEach((m) => {
      const chip = document.createElement('span');
      chip.className = 'chip';
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = colorFor(m.clientId || m.name);
      chip.appendChild(dot);
      chip.appendChild(document.createTextNode(m.name || 'ضيف'));
      bar.appendChild(chip);
    });
  }

  function updatePlayingStyles() {
    document.querySelectorAll('.track-item').forEach((el) => {
      el.classList.toggle('playing', el.dataset.hash === current.hash);
    });
  }

  function updatePlayIcon() {
    const showPause = current.status === 'playing' && !audio.paused;
    $('btnPlay').innerHTML = showPause ? PAUSE_SVG : PLAY_SVG;
  }

  function updateTimeLabel(force) {
    const dur = audio.duration || (tracksByHash.get(loadedHash) || {}).durationSec || 0;
    const txt = `${fmtTime(audio.currentTime || 0)} / ${fmtTime(dur)}`;
    if (force || $('timeLabel').textContent !== txt) $('timeLabel').textContent = txt;
  }

  function setBackdropFromImage(imgEl) {
    try {
      const c = document.createElement('canvas');
      const S = 24;
      c.width = S; c.height = S;
      const g = c.getContext('2d');
      g.drawImage(imgEl, 0, 0, S, S);
      const data = g.getImageData(0, 0, S, S).data;
      const buckets = new Map();
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], gg = data[i + 1], b = data[i + 2];
        if (data[i + 3] < 40) continue;
        const key = `${r >> 4},${gg >> 4},${b >> 4}`;
        const cur = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
        cur.n++; cur.r += r; cur.g += gg; cur.b += b;
        buckets.set(key, cur);
      }
      const sorted = [...buckets.values()].sort((a, b) => b.n - a.n);
      const best = sorted[0];
      if (best) {
        const r1 = Math.round(best.r / best.n), g1 = Math.round(best.g / best.n), b1 = Math.round(best.b / best.n);
        document.documentElement.style.setProperty('--tint', `rgb(${r1},${g1},${b1})`);
        const second = sorted.find((v) => {
          const dr = Math.round(v.r / v.n) - r1;
          const dg = Math.round(v.g / v.n) - g1;
          const db = Math.round(v.b / v.n) - b1;
          return (dr * dr + dg * dg + db * db) > 1800;
        });
        if (second) {
          const r2 = Math.round(second.r / second.n), g2 = Math.round(second.g / second.n), b2 = Math.round(second.b / second.n);
          document.documentElement.style.setProperty('--tint2', `rgb(${r2},${g2},${b2})`);
        } else {
          const r2 = Math.min(255, Math.round(r1 * 1.25 + 24));
          const g2 = Math.min(255, Math.round(g1 * 1.25 + 20));
          const b2 = Math.min(255, Math.round(b1 * 1.25 + 16));
          document.documentElement.style.setProperty('--tint2', `rgb(${r2},${g2},${b2})`);
        }
      }
    } catch (e) {}
  }

  function setCover(hash, track) {
    const img = $('coverImg');
    const ph = $('coverPlaceholder');
    $('bgLayer').style.backgroundImage = 'none';
    if (track && track.coverExt) {
      img.src = trackUrl(hash, 'cover');
      img.hidden = false;
      ph.hidden = true;
      img.onload = () => {
        $('bgLayer').style.backgroundImage = `url("${img.src}")`;
        setBackdropFromImage(img);
      };
      img.onerror = () => {
        img.hidden = true; ph.hidden = false;
        $('coverInitial').textContent = (track.title || '♪').trim().charAt(0) || '♪';
      };
    } else {
      img.hidden = true;
      ph.hidden = false;
      $('coverInitial').textContent = track ? ((track.title || '♪').trim().charAt(0) || '♪') : '♪';
      document.documentElement.style.setProperty('--tint', '#6b5636');
      document.documentElement.style.setProperty('--tint2', '#8c6d42');
    }
  }

  function showNoLyrics() {
    lyricsData = null;
    lineEls = [];
    lineWordSpans = [];
    activeIdx = -1;
    lastRafTime = NaN;
    $('lyricsInner').innerHTML = '<p class="no-lyrics-note">مفيش ليركس للأغنية دي</p>';
  }

  function renderLyrics() {
    const inner = $('lyricsInner');
    inner.innerHTML = '';
    lineEls = [];
    lineWordSpans = [];
    activeIdx = -1;
    lastRafTime = NaN;
    if (!lyricsData || !lyricsData.lines.length) { showNoLyrics(); return; }
    lyricsData.lines.forEach((line, idx) => {
      const el = document.createElement('div');
      el.className = 'lyr-line';
      el.dataset.idx = String(idx);
      const textForDir = line.words ? line.words.map((w) => w.text).join(' ') : (line.text || '');
      const rtl = isRTLText(textForDir);
      if (rtl) el.classList.add('rtl');
      const spans = [];
      if (line.words) {
        const canPop = !rtl || line.words.every((w, wi) => wi === 0 || w.spaceBefore);
        if (canPop) el.classList.add('can-pop');
        line.words.forEach((w) => {
          if (w.spaceBefore) el.appendChild(document.createTextNode(' '));
          const s = document.createElement('span');
          s.className = 'w';
          s.textContent = w.text;
          el.appendChild(s);
          spans.push(s);
        });
      } else {
        const s = document.createElement('span');
        s.className = 'lyr-text';
        s.textContent = line.text || '';
        el.appendChild(s);
      }
      if (line.bg) {
        const b = document.createElement('span');
        b.className = 'bgv';
        b.textContent = line.bg;
        el.appendChild(b);
      }
      if (line.translation) {
        const tr = document.createElement('div');
        tr.className = 'tr';
        tr.textContent = line.translation;
        el.appendChild(tr);
      }
      el.addEventListener('click', () => {
        if (!follow) setFollow(true);
        seekTo(line.start);
      });
      inner.appendChild(el);
      lineEls.push(el);
      lineWordSpans.push(spans);
    });
    updateLineClasses((audio.currentTime || 0) + lyricOffsetSec);
  }

  function activeIndexAt(t) {
    if (!lyricsData || !lyricsData.lines.length) return -1;
    let idx = -1;
    const lines = lyricsData.lines;
    const tEps = t + 0.02;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].start <= tEps) idx = i; else break;
    }
    return idx;
  }

  function updateLineWordFill(idx, t) {
    if (idx < 0 || !lyricsData) return;
    const line = lyricsData.lines[idx];
    const spans = lineWordSpans[idx];
    if (!line || !line.words || !spans || !spans.length) return;
    const doFx = !!prefs.wordFx;
    for (let i = 0; i < line.words.length; i++) {
      const span = spans[i];
      if (!span) continue;
      const w = line.words[i];
      const dur = Math.max(0.001, (w.end - w.start) || 0.001);
      const p = Math.min(1, Math.max(0, (t - w.start) / dur));
      span.style.setProperty('--p', p.toFixed(3));
      const pop = (doFx && p > 0 && p < 1) ? Math.min(1, p * 5, (1 - p) * 5) : 0;
      span.style.setProperty('--pop', pop.toFixed(3));
    }
  }

  function updateLineClasses(t, forceInstant) {
    if (!lineEls.length) return;
    const idx = activeIndexAt(t);
    if (idx === activeIdx) return;
    const prevIdx = activeIdx;
    activeIdx = idx;
    if (prevIdx >= 0 && lineWordSpans[prevIdx]) {
      for (const s of lineWordSpans[prevIdx]) s.style.setProperty('--pop', '0');
    }
    lineEls.forEach((el, i) => {
      el.classList.toggle('active', i === idx);
      el.classList.toggle('past', idx >= 0 && i < idx);
      el.classList.toggle('next', idx < 0 ? true : i > idx);
    });
    if (idx >= 0 && follow) {
      const el = lineEls[idx];
      const jump = forceInstant || prevIdx < 0 || Math.abs(idx - prevIdx) > 3;
      if (el) el.scrollIntoView({ behavior: jump ? 'auto' : 'smooth', block: 'center' });
    }
  }

  function setFollow(v) {
    follow = v;
    $('resumeFollow').hidden = v;
    if (v) { activeIdx = -999; updateLineClasses((audio.currentTime || 0) + lyricOffsetSec); }
  }
  $('lyricsScroll').addEventListener('wheel', () => { if (follow) setFollow(false); }, { passive: true });
  $('lyricsScroll').addEventListener('touchstart', () => { if (follow) setFollow(false); }, { passive: true });
  $('resumeFollow').addEventListener('click', () => setFollow(true));

  async function loadTrack(hash) {
    loadedHash = hash;
    lyricsData = null;
    lineEls = [];
    lineWordSpans = [];
    activeIdx = -1;
    lastRafTime = NaN;
    const track = tracksByHash.get(hash);
    if (track && Array.isArray(track.peaks) && track.peaks.length) {
      peaksCache.set(hash, track.peaks);
      peaks = track.peaks;
    } else {
      peaks = peaksCache.get(hash) || null;
    }
    $('lyricsInner').innerHTML = '';
    if (!track) return;
    $('trackTitle').textContent = track.title || 'بدون عنوان';
    $('trackArtist').textContent = track.artist || '';
    setCover(hash, track);
    revokeActiveBlob();
    const cachedBlob = await getCachedAudioBlob(hash);
    if (loadedHash !== hash) return;
    if (cachedBlob) {
      activeBlobUrl = URL.createObjectURL(cachedBlob);
      audio.src = activeBlobUrl;
    } else {
      audio.src = trackUrl(hash, 'audio');
    }
    audio.load();
    lyricOffsetSec = parseFloat(store.get('sonora:offset:' + hash, 0)) || 0;
    updateOffsetLabel();
    if (track.lyricsType) {
      try {
        const r = await fetch(trackUrl(hash, 'lyrics'));
        if (loadedHash !== hash) return;
        if (!r.ok) { showNoLyrics(); }
        else {
          const text = await r.text();
          if (loadedHash !== hash) return;
          lyricsData = track.lyricsType === 'ttml' ? C.parseTTML(text) : C.parseLRC(text);
          renderLyrics();
        }
      } catch (e) {
        if (loadedHash === hash) showNoLyrics();
      }
    } else {
      showNoLyrics();
    }
    if (!peaks && track.source !== 'stream') computePeaks(hash);
    drawWave();
  }

  function clearLoadedTrack() {
    loadedHash = null;
    lyricsData = null;
    lineEls = [];
    lineWordSpans = [];
    activeIdx = -1;
    lastRafTime = NaN;
    peaks = null;
    audio.pause();
    audio.removeAttribute('src');
    revokeActiveBlob();
    try { audio.load(); } catch (e) {}
    $('lyricsInner').innerHTML = '';
    $('trackTitle').textContent = 'لسه مفيش أغنية';
    $('trackArtist').textContent = 'ارفعوا أغنية من المكتبة ودوّسوا عليها';
    $('coverImg').hidden = true;
    $('coverPlaceholder').hidden = false;
    $('coverInitial').textContent = '♪';
    $('bgLayer').style.backgroundImage = 'none';
    document.documentElement.style.setProperty('--tint', '#6b5636');
    document.documentElement.style.setProperty('--tint2', '#8c6d42');
    updateTimeLabel(true);
    drawWave();
  }

  function tryLocalPlay() {
    if (audio.paused && audio.src) {
      const p = audio.play();
      if (p && p.catch) p.catch(() => {
        if (audio.readyState >= 2 && current.status === 'playing') {
          autoplayBlocked = true;
          $('autoplayOverlay').hidden = false;
          updatePlayIcon();
        }
      });
    }
  }

  function applyRemotePlayback(serverPos) {
    if (current.status === 'playing') {
      tryLocalPlay();
      if (!autoplayBlocked) $('autoplayOverlay').hidden = true;
      correctionTick();
    } else {
      autoplayBlocked = false;
      $('autoplayOverlay').hidden = true;
      audio.pause();
      audio.playbackRate = 1;
      if (audio.readyState > 0 && Number.isFinite(serverPos)) {
        const target = current.status === 'stopped' ? 0 : serverPos;
        if (Math.abs((audio.currentTime || 0) - target) > 0.4) {
          try { audio.currentTime = target; } catch (e) {}
        }
      }
    }
    updatePlayIcon();
  }

  async function applyCurrent(cur, serverPos) {
    const prevStatus = current.status;
    const prevEpoch = current.epoch;
    current = {
      hash: cur.hash || null,
      epoch: cur.epoch || 0,
      status: cur.status || 'idle',
      anchorPos: cur.anchorPos || 0,
      anchorTs: cur.anchorTs || 0,
    };
    latestServerPos = Number.isFinite(serverPos) ? serverPos : 0;
    if (current.status === 'playing' && (prevStatus !== 'playing' || prevEpoch !== current.epoch)) {
      endedSent = false;
    }
    $('emptyState').hidden = !!current.hash;
    $('stoppedOverlay').hidden = current.status !== 'stopped';
    const targetHash = current.hash;
    if (targetHash && targetHash !== loadedHash) {
      await loadTrack(targetHash);
      if (current.hash !== targetHash || loadedHash !== targetHash) return;
    } else if (!targetHash && loadedHash) {
      clearLoadedTrack();
    }
    updatePlayingStyles();
    applyRemotePlayback(latestServerPos);
  }

  function correctionTick() {
    if (!current.hash || current.status !== 'playing' || waveDragging) return;
    if (audio.readyState < 3) return; // still buffering; resync on 'playing'
    const target = C.targetPosition(current, serverNow());
    const drift = target - (audio.currentTime || 0);
    const act = C.driftAction(drift);
    if (act.action === 'seek') {
      try { audio.currentTime = target; } catch (e) {}
      audio.playbackRate = 1;
    } else if (act.action === 'rate') {
      audio.playbackRate = act.rate;
    } else {
      audio.playbackRate = 1;
    }
  }
  setInterval(correctionTick, 250);

  function sendCmd(obj) {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify(obj)); } catch (e) {}
    }
  }

  function sendControlCmd(obj) {
    cmdSeq += 1;
    pendingAckSeq = cmdSeq;
    clearTimeout(pendingAckTimer);
    pendingAckTimer = setTimeout(() => { pendingAckSeq = 0; }, 1500);
    sendCmd({ ...obj, seq: cmdSeq });
  }

  function handleServerMessage(m) {
    switch (m.type) {
      case 'welcome': {
        myClientId = m.clientId || null;
        tracksByHash.clear();
        bufferingClients.clear();
        $('bufferBadge').hidden = true;
        (m.tracks || []).forEach((t) => tracksByHash.set(t.hash, t));
        if (typeof renderTrackList === 'function') renderTrackList();
        renderPresence(m.members || []);
        applyCurrent(m.current || current, m.serverPos);
        break;
      }
      case 'presence': {
        const list = m.members || [];
        renderPresence(list);
        const activeIds = new Set(list.map((x) => x.clientId).filter(Boolean));
        for (const id of bufferingClients) {
          if (!activeIds.has(id)) bufferingClients.delete(id);
        }
        $('bufferBadge').hidden = bufferingClients.size === 0;
        break;
      }
      case 'pong': {
        pingSamples.push({ t0: m.t0, serverTs: m.serverTs, t1: Date.now() });
        if (pingSamples.length > 20) pingSamples = pingSamples.slice(-20);
        offsetMs = C.estimateOffset(pingSamples);
        break;
      }
      case 'state': {
        const sc = m.current || current;
        if (m.ackClientId && m.ackClientId === myClientId && m.ackSeq) {
          if (m.ackSeq < pendingAckSeq && sc.epoch === current.epoch && sc.hash === current.hash) break;
          if (m.ackSeq >= pendingAckSeq) {
            pendingAckSeq = 0;
            clearTimeout(pendingAckTimer);
          }
        } else if (pendingAckSeq > 0 && sc.epoch === current.epoch && sc.hash === current.hash) {
          break;
        } else {
          pendingAckSeq = 0;
          clearTimeout(pendingAckTimer);
        }
        applyCurrent(sc, m.serverPos);
        break;
      }
      case 'trackAdded':
        if (m.track) tracksByHash.set(m.track.hash, m.track);
        if (typeof renderTrackList === 'function') renderTrackList();
        break;
      case 'trackRemoved':
        tracksByHash.delete(m.hash);
        if (typeof renderTrackList === 'function') renderTrackList();
        break;
      case 'peerBuffering':
        if (m.flag && m.clientId) bufferingClients.add(m.clientId);
        else bufferingClients.delete(m.clientId);
        $('bufferBadge').hidden = bufferingClients.size === 0;
        break;
      default:
        break;
    }
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWs, 2000);
  }

  function connectWs() {
    if (!room) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    try { ws = new WebSocket(`${proto}//${location.host}/api/rooms/${room.code}/ws`); }
    catch (e) { scheduleReconnect(); return; }
    ws.addEventListener('open', () => {
      sendCmd({ type: 'join', name: room.name });
      sendCmd({ type: 'ping', t0: Date.now() });
      setTimeout(() => sendCmd({ type: 'ping', t0: Date.now() }), 300);
      setTimeout(() => sendCmd({ type: 'ping', t0: Date.now() }), 800);
    });
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      handleServerMessage(m);
    });
    ws.addEventListener('close', () => {
      bufferingClients.clear();
      $('bufferBadge').hidden = true;
      scheduleReconnect();
    });
    ws.addEventListener('error', () => { try { ws.close(); } catch (e) {} });
  }

  setInterval(() => { if (ws && ws.readyState === 1) sendCmd({ type: 'ping', t0: Date.now() }); }, 5000);

  document.addEventListener('sonora:enter-room', () => { connectWs(); });

  /* ---- waveform + audio-reactive beat bars ---- */
  let audioCtx = null;
  let audioAnalyser = null;
  let audioSource = null;
  let freqBins = null;
  const barLevels = new Float32Array(512);

  function ensureAudioAnalyser() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!audioCtx) {
        audioCtx = new AC();
        audioAnalyser = audioCtx.createAnalyser();
        audioAnalyser.fftSize = 256;
        audioAnalyser.smoothingTimeConstant = 0.72;
        audioSource = audioCtx.createMediaElementSource(audio);
        audioSource.connect(audioAnalyser);
        audioAnalyser.connect(audioCtx.destination);
        freqBins = new Uint8Array(audioAnalyser.frequencyBinCount);
      }
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      return audioAnalyser;
    } catch (e) {
      return null;
    }
  }
  const unlockAnalyserOnGesture = () => { ensureAudioAnalyser(); };
  document.addEventListener('pointerdown', unlockAnalyserOnGesture, { once: true, passive: true });
  document.addEventListener('keydown', unlockAnalyserOnGesture, { once: true, passive: true });

  async function decodePeaksFromBuffer(arrayBuffer) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    const ctx = new AC();
    try {
      const decoded = await ctx.decodeAudioData(arrayBuffer);
      return C.extractPeaksFromSamples(decoded.getChannelData(0), 140);
    } finally {
      try { await ctx.close(); } catch (e) {}
    }
  }

  async function computePeaks(hash) {
    try {
      if (peaksCache.has(hash)) { peaks = peaksCache.get(hash); drawWave(); return; }
      const r = await fetch(trackUrl(hash, 'audio'));
      if (!r.ok) throw new Error('audio fetch failed');
      const buf = await r.arrayBuffer();
      const arr = await decodePeaksFromBuffer(buf);
      if (!arr || !arr.length) throw new Error('no AudioContext');
      peaksCache.set(hash, arr);
      if (loadedHash === hash) { peaks = arr; drawWave(); }
    } catch (e) {
      if (loadedHash === hash) { peaks = null; drawWave(); }
    }
  }

  function drawWave(progressOverride) {
    const canvas = $('waveCanvas');
    const wrap = $('waveWrap');
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round(w * dpr), H = Math.round(h * dpr);
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    const g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const dur = audio.duration || (tracksByHash.get(loadedHash) || {}).durationSec || 0;
    const pos = progressOverride !== undefined ? progressOverride : (audio.currentTime || 0);
    const frac = dur > 0 ? Math.min(1, Math.max(0, pos / dur)) : 0;
    const data = peaks;
    const gap = 3;
    const count = Math.min(barLevels.length, data ? data.length : Math.max(10, Math.floor(w / 10)));
    const step = w / count;

    let beatActive = false;
    let bassPunch = 0;
    if (prefs.beatBars && !audio.paused && audioAnalyser && freqBins) {
      audioAnalyser.getByteFrequencyData(freqBins);
      for (let b = 0; b < 6; b++) bassPunch += freqBins[b];
      bassPunch = bassPunch / (6 * 255);
      beatActive = true;
    }

    for (let i = 0; i < count; i++) {
      const baseV = data ? data[i] : 0.28 + 0.16 * Math.sin(i * 0.7) * Math.sin(i * 0.13 + 1);
      if (beatActive) {
        const normPos = Math.abs((i / Math.max(1, count - 1)) * 2 - 1);
        const binIdx = Math.min(freqBins.length - 1, Math.floor(Math.pow(normPos, 1.35) * (freqBins.length * 0.65)));
        const spec = freqBins[binIdx] / 255;
        const targetEnergy = Math.min(1, spec * 0.72 + bassPunch * 0.38);
        barLevels[i] = barLevels[i] * 0.56 + targetEnergy * 0.44;
      } else {
        barLevels[i] = barLevels[i] * 0.8;
      }
      const live = barLevels[i];
      const bh = prefs.beatBars
        ? Math.max(5, Math.min(h * 0.94, baseV * (h * 0.52) + live * (h * 0.58)))
        : Math.max(5, baseV * (h * 0.84));
      const bw = Math.max(2, step - gap);
      const x = i * step + (step - bw) / 2;
      const y = (h - bh) / 2;
      const played = (i + 0.5) / count <= frac;
      const boost = prefs.beatBars ? Math.min(0.28, live * 0.28) : 0;
      g.fillStyle = played
        ? `rgba(242,230,204,${Math.min(1, 0.92 + boost).toFixed(2)})`
        : `rgba(200,171,125,${Math.min(0.75, 0.34 + boost).toFixed(2)})`;
      const r = Math.min(3, bw / 2);
      g.beginPath();
      if (g.roundRect) g.roundRect(x, y, bw, bh, r); else g.rect(x, y, bw, bh);
      g.fill();
    }
  }

  function waveTimeAt(clientX) {
    const rect = $('waveCanvas').getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const dur = audio.duration || (tracksByHash.get(loadedHash) || {}).durationSec || 0;
    return ratio * dur;
  }
  const waveCanvas = $('waveCanvas');
  waveCanvas.addEventListener('pointerdown', (e) => {
    if (!current.hash) return;
    waveDragging = true;
    try { waveCanvas.setPointerCapture(e.pointerId); } catch (err) {}
    const t = waveTimeAt(e.clientX);
    try { audio.currentTime = t; } catch (err) {}
    drawWave(t);
  });
  waveCanvas.addEventListener('pointermove', (e) => {
    if (!waveDragging) return;
    const t = waveTimeAt(e.clientX);
    try { audio.currentTime = t; } catch (err) {}
    drawWave(t);
  });
  waveCanvas.addEventListener('pointerup', (e) => {
    if (!waveDragging) return;
    waveDragging = false;
    seekTo(waveTimeAt(e.clientX));
  });
  waveCanvas.addEventListener('pointercancel', () => { waveDragging = false; });
  window.addEventListener('resize', () => drawWave());

  /* ---- transport ---- */
  function seekTo(pos) {
    if (!current.hash || !Number.isFinite(pos)) return;
    const dur = audio.duration || (tracksByHash.get(loadedHash) || {}).durationSec || 0;
    const clamped = Math.max(0, dur > 0 ? Math.min(pos, dur) : pos);
    if (current.status === 'stopped') {
      current.status = 'playing';
      endedSent = false;
      $('stoppedOverlay').hidden = true;
      sendControlCmd({ type: 'play' });
    }
    current.anchorPos = clamped;
    current.anchorTs = serverNow();
    sendControlCmd({ type: 'seek', pos: clamped });
    try { audio.currentTime = clamped; } catch (e) {}
    if (current.status === 'playing' && audio.paused && !autoplayBlocked) tryLocalPlay();
    const lt = clamped + lyricOffsetSec;
    lastRafTime = lt;
    updateLineClasses(lt, true);
    updateLineWordFill(activeIdx, lt);
    updateTimeLabel(true);
    drawWave(clamped);
    updatePlayIcon();
  }

  function localPlayOnly() {
    const p = audio.play();
    if (p && p.then) p.then(() => {
      autoplayBlocked = false;
      $('autoplayOverlay').hidden = true;
      updatePlayIcon();
    }).catch(() => {});
  }

  $('btnPlay').addEventListener('click', () => {
    if (!current.hash) { openDrawer(); return; }
    if (current.status === 'playing' && audio.paused && autoplayBlocked) { localPlayOnly(); return; }
    if (current.status === 'playing' && !audio.paused) {
      current.anchorPos = audio.currentTime || 0;
      current.anchorTs = serverNow();
      current.status = 'paused';
      audio.pause();
      audio.playbackRate = 1;
      updatePlayIcon();
      sendControlCmd({ type: 'pause' });
    } else {
      if (current.status === 'stopped') {
        current.anchorPos = 0;
        try { audio.currentTime = 0; } catch (e) {}
        $('stoppedOverlay').hidden = true;
      }
      current.status = 'playing';
      current.anchorTs = serverNow();
      endedSent = false;
      tryLocalPlay();
      updatePlayIcon();
      sendControlCmd({ type: 'play' });
    }
  });
  $('btnReplay').addEventListener('click', () => {
    if (!current.hash) return;
    current.anchorPos = 0;
    current.anchorTs = serverNow();
    current.status = 'playing';
    endedSent = false;
    try { audio.currentTime = 0; } catch (e) {}
    $('stoppedOverlay').hidden = true;
    tryLocalPlay();
    updatePlayIcon();
    sendControlCmd({ type: 'play' });
  });
  $('btnAutoplayPlay').addEventListener('click', localPlayOnly);
  $('volumeRange').addEventListener('input', (e) => {
    const v = parseFloat(e.target.value);
    audio.volume = v;
    prefs.volume = v;
    savePrefs();
  });

  document.addEventListener('keydown', (e) => {
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    // Focused controls keep their native Space/Enter activation.
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'SELECT') return;
    if (e.code === 'Space') { e.preventDefault(); $('btnPlay').click(); }
    else if (e.code === 'ArrowRight') seekTo((audio.currentTime || 0) + 5);
    else if (e.code === 'ArrowLeft') seekTo((audio.currentTime || 0) - 5);
  });

  /* ---- lyric offset (per track, localStorage) ---- */
  function updateOffsetLabel() {
    $('offsetValue').textContent = `${Math.round(lyricOffsetSec * 1000)}ms`;
  }
  function bumpOffset(delta) {
    lyricOffsetSec = Math.max(-2, Math.min(2, Math.round((lyricOffsetSec + delta) * 10) / 10));
    if (loadedHash) store.set('sonora:offset:' + loadedHash, lyricOffsetSec);
    updateOffsetLabel();
  }
  $('offsetMinus').addEventListener('click', () => bumpOffset(-0.1));
  $('offsetPlus').addEventListener('click', () => bumpOffset(0.1));
  updateOffsetLabel();

  /* ---- audio element events ---- */
  audio.addEventListener('play', () => {
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    autoplayBlocked = false;
    $('autoplayOverlay').hidden = true;
    updatePlayIcon();
  });
  audio.addEventListener('pause', () => { updatePlayIcon(); drawWave(); });
  audio.addEventListener('playing', () => {
    sendCmd({ type: 'buffering', flag: false });
    correctionTick();
    updatePlayIcon();
  });
  audio.addEventListener('waiting', () => {
    if (current.status === 'playing' && audio.src) sendCmd({ type: 'buffering', flag: true });
  });
  audio.addEventListener('canplay', () => {
    if (current.status === 'playing' && audio.paused && !autoplayBlocked) tryLocalPlay();
    drawWave();
  });
  audio.addEventListener('canplaythrough', () => {
    if (loadedHash && !activeBlobUrl) warmAudioCache(loadedHash);
  });
  audio.addEventListener('loadedmetadata', () => {
    if (current.hash && current.status === 'paused' && Math.abs((audio.currentTime || 0) - current.anchorPos) > 0.2) {
      try { audio.currentTime = current.anchorPos; } catch (e) {}
    }
    drawWave();
    updateTimeLabel(true);
  });
  audio.addEventListener('timeupdate', () => { drawWave(); updateTimeLabel(); });
  audio.addEventListener('ended', () => {
    if (!endedSent && current.status === 'playing') {
      endedSent = true;
      sendCmd({ type: 'ended', epoch: current.epoch });
    }
  });
  audio.addEventListener('error', () => {
    if (current.hash && audio.src) {
      $('trackArtist').textContent = 'الصوت مش قادر يشتغل هنا — جرّب صيغة تانية (MP3)';
    }
  });

  /* ---- rAF: word fill + active line + clock ---- */
  function rafLoop() {
    requestAnimationFrame(rafLoop);
    if (!loadedHash) return;
    const t = (audio.currentTime || 0) + lyricOffsetSec;
    if (audio.paused && t === lastRafTime && activeIdx !== -1) return;
    lastRafTime = t;
    const idx = activeIndexAt(t);
    updateLineWordFill(idx, t);
    updateLineClasses(t);
    updateTimeLabel();
    if (prefs.beatBars && !audio.paused) drawWave();
  }
  requestAnimationFrame(rafLoop);

  // If enterRoom() already fired before this listener was attached
  // (stored-name fast path in Task 4), connect now.
  if (room && !ws) connectWs();
  drawWave();

  /* ================= Task 6: library drawer + upload ================= */
  const trackBaseUrl = (hash) => `/api/rooms/${room.code}/tracks/${hash}`;
  let searchQuery = '';

  function fmtBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return '0';
    if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
  }

  function renderTrackList() {
    const list = $('trackList');
    list.innerHTML = '';
    const all = [...tracksByHash.values()].sort((a, b) => (a.title || '').localeCompare(b.title || '', 'ar'));
    const filtered = searchQuery
      ? all.filter((t) => `${t.title || ''} ${t.artist || ''}`.toLowerCase().includes(searchQuery))
      : all;
    if (!filtered.length) {
      const d = document.createElement('div');
      d.className = 'drawer-empty';
      d.textContent = all.length ? 'مفيش نتايج بالاسم ده' : 'لسه مفيش أغاني في الغرفة — ارفعوا أول أغنية فوق';
      list.appendChild(d);
    }
    const trashSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m3 0-1 13a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1L6 7"/></svg>';
    filtered.forEach((t) => {
      const item = document.createElement('div');
      item.className = 'track-item' + (t.hash === current.hash ? ' playing' : '');
      item.dataset.hash = t.hash;
      if (t.coverExt) {
        const img = document.createElement('img');
        img.className = 'thumb';
        img.src = trackUrl(t.hash, 'cover');
        img.alt = '';
        item.appendChild(img);
      } else {
        const ph = document.createElement('div');
        ph.className = 'thumb';
        ph.textContent = '♪';
        item.appendChild(ph);
      }
      const meta = document.createElement('div');
      meta.className = 'meta';
      const tt = document.createElement('div');
      tt.className = 't';
      tt.textContent = t.title || 'بدون عنوان';
      tt.title = t.title || '';
      const ar = document.createElement('div');
      ar.className = 'a';
      ar.textContent = [
        t.artist,
        t.source === 'stream' ? 'بث مباشر' : fmtBytes(t.size),
        t.addedBy ? `أضافها ${t.addedBy}` : '',
      ].filter(Boolean).join(' · ');
      meta.appendChild(tt);
      meta.appendChild(ar);
      item.appendChild(meta);
      if (t.source === 'stream') {
        const spb = document.createElement('span');
        spb.className = 'badge sp';
        spb.textContent = t.origin === 'spotify' ? 'SPOTIFY' : 'STREAM';
        item.appendChild(spb);
      }
      const badge = document.createElement('span');
      badge.className = 'badge ' + (t.lyricsType || 'none');
      badge.textContent = t.lyricsType ? t.lyricsType.toUpperCase() : 'بدون ليركس';
      item.appendChild(badge);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'del';
      del.title = 'حذف';
      del.setAttribute('aria-label', 'حذف');
      del.innerHTML = trashSvg;
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(`تحذف «${t.title || 'الأغنية'}» نهائيًا من الغرفة؟`)) return;
        try {
          const r = await fetch(trackBaseUrl(t.hash), { method: 'DELETE' });
          if (!r.ok) throw new Error('الحذف فشل');
          tracksByHash.delete(t.hash);
          renderTrackList();
        } catch (err) {
          alert(err.message || 'الحذف فشل');
        }
      });
      item.appendChild(del);
      item.addEventListener('click', () => {
        sendControlCmd({ type: 'select', hash: t.hash });
        closeDrawer();
      });
      list.appendChild(item);
    });
    const total = [...tracksByHash.values()].reduce((s, t) => s + (t.size || 0), 0);
    $('storageLabel').textContent = `التخزين: ${fmtBytes(total)} · ${tracksByHash.size} أغنية`;
    updatePlayingStyles();
  }
  $('trackSearch').addEventListener('input', (e) => {
    searchQuery = e.target.value.trim().toLowerCase();
    renderTrackList();
  });

  function addUploadRow(name, withBar) {
    const row = document.createElement('div');
    row.className = 'upload-row';
    const label = document.createElement('div');
    const st = document.createElement('span');
    st.className = 'st';
    st.style.color = 'var(--ink-dim)';
    st.style.fontSize = '12px';
    label.textContent = name;
    label.appendChild(document.createTextNode(' — '));
    label.appendChild(st);
    row.appendChild(label);
    if (withBar) {
      const bar = document.createElement('div');
      bar.className = 'bar';
      bar.appendChild(document.createElement('i'));
      row.appendChild(bar);
    }
    $('uploadList').appendChild(row);
    return { row, st };
  }
  function setRowStatus(handle, text, isError) {
    handle.st.textContent = text;
    if (isError) handle.st.classList.add('err');
    const bar = handle.row.querySelector('.bar');
    if (bar) bar.remove();
    if (!isError) setTimeout(() => handle.row.remove(), 5000);
  }
  function setRowProgress(handle, p) {
    const fill = handle.row.querySelector('.bar i');
    if (fill) fill.style.width = `${Math.round(p * 100)}%`;
    handle.st.textContent = `بيترفع… ${Math.round(p * 100)}%`;
  }
  function xhrUpload(url, file, onProgress, contentType, attempt = 1) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url, true);
      if (contentType) xhr.setRequestHeader('Content-Type', contentType);
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      const retry = (msg) => {
        if (attempt < 3) setTimeout(() => xhrUpload(url, file, onProgress, contentType, attempt + 1).then(resolve, reject), attempt * 1000);
        else reject(new Error(msg));
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else if (xhr.status === 413) reject(new Error('الحجم أكبر من الحد المسموح به حاليًا'));
        else if (xhr.status === 404 || xhr.status === 405) { const e = new Error('الرفع فشل'); e.status = xhr.status; reject(e); }
        else retry('الرفع فشل');
      };
      xhr.onerror = () => retry('مشكلة في الاتصال أثناء الرفع');
      xhr.send(file);
    });
  }
  // Large files go up in 2MB parts (each a short request); a failed part
  // retries on its own. Falls back to a single PUT when the server build
  // has no chunk endpoint (404, e.g. the legacy Cloudflare build).
  async function uploadAudioChunked(hash, file, audioMime, onProgress) {
    const CHUNK = 2 * 1024 * 1024;
    const totalParts = Math.ceil(file.size / CHUNK);
    for (let i = 0; i < totalParts; i++) {
      const slice = file.slice(i * CHUNK, Math.min(file.size, (i + 1) * CHUNK));
      try {
        await xhrUpload(`/api/rooms/${room.code}/tracks/${hash}/audio/part/${i}`, slice, (p) => onProgress((i + p) / totalParts));
      } catch (e) {
        if (e && e.status === 404) {
          await xhrUpload(`/api/rooms/${room.code}/tracks/${hash}/audio`, file, onProgress, audioMime);
          return;
        }
        throw e;
      }
    }
    const r = await fetch(`/api/rooms/${room.code}/tracks/${hash}/audio/assemble`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parts: totalParts }),
    });
    if (!r.ok) throw new Error('تجميع الأغنية فشل');
  }

  const extOfName = (name) => {
    const i = String(name).lastIndexOf('.');
    return i > 0 ? String(name).slice(i + 1).toLowerCase() : '';
  };
  const guessAudioMime = (file) => {
    if (file.type && file.type.startsWith('audio/')) return file.type;
    const ext = extOfName(file.name);
    return { mp3: 'audio/mpeg', flac: 'audio/flac', m4a: 'audio/mp4', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav' }[ext] || 'audio/mpeg';
  };
  const mimeToExt = (mime) => ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[mime] || 'jpg');
  function splitFilename(name) {
    const stem = String(name).replace(/\.[^.]*$/, '');
    const idx = stem.indexOf(' - ');
    if (idx > 0) return { artist: stem.slice(0, idx).trim(), title: stem.slice(idx + 3).trim() };
    return { artist: '', title: stem.trim() };
  }
  function probeDuration(file) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const a = new Audio();
      let done = false;
      const finish = (v) => { if (done) return; done = true; URL.revokeObjectURL(url); resolve(v); };
      a.preload = 'metadata';
      a.src = url;
      a.onloadedmetadata = () => finish(a.duration && Number.isFinite(a.duration) ? a.duration : null);
      a.onerror = () => finish(null);
      setTimeout(() => finish(null), 8000);
    });
  }

  async function uploadPair(pair) {
    const handle = addUploadRow(pair.audio.name, true);
    try {
      if (pair.audio.size > 60 * 1024 * 1024) throw new Error('حجم الأغنية أكبر من 60MB');
      if (pair.lyrics && pair.lyrics.file.size > 2 * 1024 * 1024) throw new Error('ملف الليكس أكبر من 2MB');
      if (pair.cover && pair.cover.size > 5 * 1024 * 1024) throw new Error('الصورة أكبر من 5MB');
      const buf = await pair.audio.arrayBuffer();
      const hash = await C.sha256Hex(buf);
      const chkR = await fetch(`/api/rooms/${room.code}/tracks/check`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hash }),
      });
      const chk = await chkR.json().catch(() => ({}));
      if (chkR.ok && chk.exists) {
        if (chk.track) tracksByHash.set(hash, chk.track);
        renderTrackList();
        setRowStatus(handle, 'موجودة أصلًا في الغرفة');
        return;
      }
      const audioMime = guessAudioMime(pair.audio);
      await putCachedAudio(hash, pair.audio);
      const id3Slice = buf.slice(0, Math.min(buf.byteLength, 4 * 1024 * 1024));
      // Precompute waveform peaks once on the uploader side (zero extra copy after id3Slice).
      const peaksPromise = decodePeaksFromBuffer(buf).catch(() => null);
      if (pair.audio.size > 4 * 1024 * 1024) {
        await uploadAudioChunked(hash, pair.audio, audioMime, (p) => setRowProgress(handle, p));
      } else {
        await xhrUpload(`/api/rooms/${room.code}/tracks/${hash}/audio`, pair.audio, (p) => setRowProgress(handle, p), audioMime);
      }
      let lyricsType = null;
      if (pair.lyrics) {
        const lr = await fetch(`/api/rooms/${room.code}/tracks/${hash}/lyrics?ext=${pair.lyrics.ext}`, {
          method: 'PUT',
          body: pair.lyrics.file,
        });
        if (!lr.ok) throw new Error('رفع الليكس فشل');
        lyricsType = pair.lyrics.ext;
      }
      let meta = {};
      try { meta = C.parseID3(id3Slice); } catch (e) {}
      let coverExt = null;
      if (meta.cover) {
        coverExt = mimeToExt(meta.cover.mime);
        const blob = new Blob([meta.cover.data], { type: meta.cover.mime });
        const cr = await fetch(`/api/rooms/${room.code}/tracks/${hash}/cover?ext=${coverExt}`, { method: 'PUT', body: blob });
        if (!cr.ok) throw new Error('رفع الكفر فشل');
      } else if (pair.cover) {
        coverExt = extOfName(pair.cover.name) || 'jpg';
        if (!['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(coverExt)) coverExt = 'jpg';
        const cr = await fetch(`/api/rooms/${room.code}/tracks/${hash}/cover?ext=${coverExt}`, { method: 'PUT', body: pair.cover });
        if (!cr.ok) throw new Error('رفع الكفر فشل');
      }
      let durationSec = meta.durationSec || null;
      if (!durationSec) durationSec = await probeDuration(pair.audio);
      const peaksData = await peaksPromise;
      if (peaksData && peaksData.length) peaksCache.set(hash, peaksData);
      const fromName = splitFilename(pair.audio.name);
      const r = await fetch(`/api/rooms/${room.code}/tracks/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          hash,
          title: meta.title || fromName.title || 'بدون عنوان',
          artist: meta.artist || fromName.artist || '',
          durationSec,
          lyricsType,
          coverExt,
          audioMime,
          peaks: peaksData,
          addedBy: room.name,
        }),
      });
      if (!r.ok) throw new Error('تسجيل الأغنية فشل');
      setRowStatus(handle, 'اترفعت ✓');
    } catch (e) {
      setRowStatus(handle, e.message || 'الرفع فشل', true);
    }
  }

  async function handleFiles(fileList) {
    if (!room) return;
    const files = [...fileList];
    if (!files.length) return;
    openDrawer();
    const pairs = C.pairDroppedFiles(files);
    if (!pairs.length) {
      const h = addUploadRow('ملفات مش مفهومة', false);
      setRowStatus(h, 'محتاجين ملف صوت (MP3 مثلًا) — الليكس لوحده مش كفاية', true);
      return;
    }
    for (const pair of pairs) await uploadPair(pair);
  }

  const dropZone = $('dropZone');
  const fileInput = $('fileInput');
  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
  });
  fileInput.addEventListener('change', () => { handleFiles(fileInput.files); fileInput.value = ''; });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) {
      e.preventDefault();
      dropZone.classList.add('dragging');
    }
  });
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) dropZone.classList.remove('dragging'); });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragging');
    if (e.dataTransfer) handleFiles(e.dataTransfer.files);
  });

  /* ---- Direct background stream (search / YouTube / Spotify link, zero disk audio) ---- */
  async function addFromStream() {
    if (!room) return;
    const qInput = $('streamQuery');
    const btn = $('btnStreamAdd');
    const query = qInput.value.trim();
    if (!query) { qInput.focus(); return; }
    const handle = addUploadRow(query.length > 36 ? query.slice(0, 36) + '…' : query, true);
    const fill = handle.row.querySelector('.bar i');
    if (fill) fill.style.width = '45%';
    handle.st.textContent = 'جاري جلب البث والليركس…';
    btn.disabled = true;
    try {
      const r = await fetch(`/api/rooms/${room.code}/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, addedBy: room.name, autoPlay: true }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw new Error(data.error || 'تعذر تشغيل الأغنية');
      qInput.value = '';
      if (fill) fill.style.width = '100%';
      setRowStatus(handle, `تمت إضافة ${data.count} أغنية للبث المباشر ✓`, false);
      if (data.count === 1) closeDrawer();
    } catch (e) {
      setRowStatus(handle, e.message || 'فشل جلب البث', true);
    } finally {
      btn.disabled = false;
    }
  }
  $('btnStreamAdd').addEventListener('click', addFromStream);
  $('streamQuery').addEventListener('keydown', (e) => { if (e.key === 'Enter') addFromStream(); });

  renderTrackList();
}
