import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const core = require('../public/app.js');
const { parseTimecode, parseTTML, parseLRC, parseID3, targetPosition, driftAction, estimateOffset, pairDroppedFiles, extractPeaksFromSamples } = core;

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

test('parseTimecode handles m:ss.mmm', () => {
  assert.equal(parseTimecode('0:03.737'), 3.737);
  assert.equal(parseTimecode('1:02.5'), 62.5);
  assert.equal(parseTimecode('12:34'), 754);
});

test('parseTimecode handles h:mm:ss.mmm and plain seconds', () => {
  assert.equal(parseTimecode('1:00:00.000'), 3600);
  assert.equal(parseTimecode('45.5'), 45.5);
});

test('parseTimecode returns null on garbage', () => {
  assert.equal(parseTimecode('abc'), null);
  assert.equal(parseTimecode(''), null);
  assert.equal(parseTimecode(null), null);
});

test('TTML word mode: timings, syllable spacing', () => {
  const r = parseTTML(fixture('sample.ttml'));
  assert.equal(r.mode, 'word');
  assert.equal(r.lines.length, 4);
  const l1 = r.lines[0];
  assert.equal(l1.start, 3.737);
  assert.deepEqual(l1.words.map((w) => w.text), ["'Cause", 'we', 'ev', 'ery', 'thing']);
  assert.equal(l1.words[0].start, 3.737);
  assert.equal(l1.words[0].end, 4.053);
  assert.equal(l1.words[0].spaceBefore, false);
  assert.equal(l1.words[2].spaceBefore, true); // 'ev' preceded by a space
  assert.equal(l1.words[3].spaceBefore, false); // 'ery' glued to 'ev'
  assert.equal(l1.words[4].spaceBefore, false);
});

test('TTML translation and background-vocal roles are extracted, not words', () => {
  const r = parseTTML(fixture('sample.ttml'));
  const l2 = r.lines[1];
  assert.equal(l2.translation, 'مرحبا بالعالم');
  assert.deepEqual(l2.words.map((w) => w.text), ['Hello', 'world']);
  const l3 = r.lines[2];
  assert.equal(l3.bg, '(oh oh)');
  assert.deepEqual(l3.words.map((w) => w.text), ['Sing it']);
});

test('TTML plain <p> becomes a line-mode line with text', () => {
  const r = parseTTML(fixture('sample.ttml'));
  const l4 = r.lines[3];
  assert.equal(l4.words, null);
  assert.match(l4.text, /plain line/);
  assert.equal(l4.start, 13);
});

test('TTML parser never throws on malformed input', () => {
  assert.doesNotThrow(() => parseTTML('<tt><body><p>hi'));
  const r = parseTTML('<tt><body><p>hi');
  assert.equal(r.mode, 'line');
});

test('enhanced LRC yields word timings', () => {
  const r = parseLRC(fixture('sample-enhanced.lrc'));
  assert.equal(r.mode, 'word');
  assert.equal(r.lines.length, 2);
  const ws = r.lines[0].words;
  assert.deepEqual(ws.map((w) => w.text), ["'Cause", 'we', 'lost', 'everything']);
  assert.equal(ws[1].start, 4.05);
  assert.equal(ws[0].spaceBefore, false);
  assert.equal(ws[1].spaceBefore, true);
});

test('plain LRC yields sorted line mode', () => {
  const r = parseLRC(fixture('sample-plain.lrc'));
  assert.equal(r.mode, 'line');
  assert.equal(r.lines.length, 2);
  assert.equal(r.lines[0].start, 3.74);
  assert.equal(r.lines[0].words, null);
  assert.match(r.lines[0].text, /Cause we lost/);
});

function syncsafe(n) {
  return [(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f];
}
function frame(id, payload, v4 = false) {
  const head = [...Buffer.from(id, 'ascii')];
  head.push(...(v4 ? syncsafe(payload.length) : [(payload.length >>> 24) & 255, (payload.length >>> 16) & 255, (payload.length >>> 8) & 255, payload.length & 255]));
  head.push(0, 0);
  return Buffer.concat([Buffer.from(head), payload]);
}
function textFrame(id, str) {
  return frame(id, Buffer.concat([Buffer.from([3]), Buffer.from(str, 'utf8')]));
}

test('parseID3 reads TIT2/TPE1/TLEN/APIC (v2.3)', () => {
  const apicPayload = Buffer.concat([
    Buffer.from([0]), // encoding latin1
    Buffer.from('image/jpeg', 'ascii'), Buffer.from([0]),
    Buffer.from([3]), // cover front
    Buffer.from([0]), // empty description terminator
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  ]);
  const body = Buffer.concat([
    textFrame('TIT2', 'My Song'),
    textFrame('TPE1', 'The Artist'),
    textFrame('TLEN', '123000'),
    frame('APIC', apicPayload),
  ]);
  const header = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([3, 0, 0]), Buffer.from(syncsafe(body.length))]);
  const buf = Buffer.concat([header, body]);
  const meta = parseID3(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  assert.equal(meta.title, 'My Song');
  assert.equal(meta.artist, 'The Artist');
  assert.equal(meta.durationSec, 123);
  assert.equal(meta.cover.mime, 'image/jpeg');
  assert.deepEqual([...new Uint8Array(meta.cover.data)], [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
});

test('parseID3 tolerates non-ID3 input', () => {
  assert.deepEqual(parseID3(new ArrayBuffer(16)), {});
});

test('targetPosition: playing advances with server clock, paused/stopped hold anchor', () => {
  assert.equal(targetPosition({ status: 'playing', anchorPos: 10, anchorTs: 1000 }, 4000), 13);
  assert.equal(targetPosition({ status: 'paused', anchorPos: 10, anchorTs: 1000 }, 4000), 10);
  assert.equal(targetPosition({ status: 'stopped', anchorPos: 0, anchorTs: 1000 }, 4000), 0);
});

test('driftAction thresholds', () => {
  assert.deepEqual(driftAction(0.05), { action: 'none' });
  assert.deepEqual(driftAction(0.3), { action: 'rate', rate: 1.06 });
  assert.deepEqual(driftAction(-0.3), { action: 'rate', rate: 0.94 });
  assert.equal(driftAction(0.8).action, 'seek');
  assert.equal(driftAction(-0.8).action, 'seek');
});

test('estimateOffset picks the min-RTT pong sample', () => {
  const off = estimateOffset([
    { t0: 0, serverTs: 1000, t1: 100 },
    { t0: 0, serverTs: 1005, t1: 20 },
  ]);
  assert.equal(off, 995);
});

const realTTML = 'C:\\Users\\bodyd\\Desktop\\اغاني\\18 - P.T. Adamczyk - Never Fade Away (SAMURAI Cover) - feat. Olga Jankowska.ttml';
test('user real TTML parses: many word lines, sane timings', { skip: !existsSync(realTTML) }, () => {
  const r = parseTTML(readFileSync(realTTML, 'utf8'));
  assert.equal(r.mode, 'word');
  assert.ok(r.lines.length > 30, `lines=${r.lines.length}`);
  assert.ok(r.lines[0].start < 10);
  for (const line of r.lines) {
    if (!line.words) continue;
    for (const w of line.words) assert.ok(w.end >= w.start, `word ${w.text}`);
  }
});

test('pairDroppedFiles pairs audio+lyrics by basename, drops orphans, assigns generic cover', () => {
  const F = (name) => ({ name });
  const pairs = pairDroppedFiles([
    F('My Song.MP3'), F('my song.ttml'),
    F('Other.mp3'), F('other.lrc'),
    F('orphan.ttml'),
    F('cover.jpg'),
  ]);
  assert.equal(pairs.length, 2);
  assert.equal(pairs[0].audio.name, 'My Song.MP3');
  assert.equal(pairs[0].lyrics.ext, 'ttml');
  assert.equal(pairs[0].lyrics.file.name, 'my song.ttml');
  assert.equal(pairs[1].lyrics.ext, 'lrc');
  assert.equal(pairs[0].cover.name, 'cover.jpg');
  assert.equal(pairs[1].cover.name, 'cover.jpg');
});

test('pairDroppedFiles prefers ttml over lrc when both are dropped', () => {
  const F = (name) => ({ name });
  const pairs = pairDroppedFiles([F('a.lrc'), F('a.mp3'), F('a.ttml')]);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].lyrics.ext, 'ttml');
});

test('pairDroppedFiles: same-basename sidecar image beats generic cover', () => {
  const F = (name) => ({ name });
  const pairs = pairDroppedFiles([F('song.mp3'), F('song.png'), F('cover.jpg')]);
  assert.equal(pairs[0].cover.name, 'song.png');
});

test('pairDroppedFiles: lyrics-only drop yields nothing', () => {
  const F = (name) => ({ name });
  assert.deepEqual(pairDroppedFiles([F('x.ttml'), F('y.lrc')]), []);
});

test('parseTimecode handles s and ms suffixes', () => {
  assert.equal(parseTimecode('12.5s'), 12.5);
  assert.equal(parseTimecode('1500ms'), 1.5);
});

test('parseTTML handles comments and dur attribute without throwing', () => {
  const xml = '<tt><body><!-- <p begin="0:01">ignored</p> --><p begin="10s" dur="2.5s">hello</p><p begin="20s"></p></body></tt>';
  const r = parseTTML(xml);
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0].start, 10);
  assert.equal(r.lines[0].end, 12.5);
  assert.equal(r.lines[0].text, 'hello');
});

test('parseID3 does not infinite-loop on huge/unsigned v2.3 frame size', () => {
  const badFrame = Buffer.concat([
    Buffer.from('TXXX', 'ascii'),
    Buffer.from([0x80, 0x00, 0x00, 0x10]), // high bit set -> negative if signed!
    Buffer.from([0, 0]),
    Buffer.from('payload'),
  ]);
  const header = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([3, 0, 0]), Buffer.from(syncsafe(badFrame.length))]);
  const buf = Buffer.concat([header, badFrame]);
  assert.deepEqual(parseID3(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)), {});
});

test('extractPeaksFromSamples returns bounded [0,1] peaks', () => {
  const samples = new Float32Array([0, 0.5, -0.8, 1.4, -0.2, 0.1]);
  const peaks = extractPeaksFromSamples(samples, 3);
  assert.deepEqual(peaks, [0.5, 1, 0.2]);
});
