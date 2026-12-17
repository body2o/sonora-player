// Integration smoke test against `wrangler dev --local` at 127.0.0.1:8787.
// Run: npm run dev (background), then: npm run smoke
const PORT = process.env.PORT || '8787';
const BASE = `http://127.0.0.1:${PORT}`;
const WS_BASE = `ws://127.0.0.1:${PORT}`;

function assert(cond, label) {
  if (!cond) throw new Error(`ASSERT FAIL: ${label}`);
  console.log(`ok - ${label}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connectWs(code, name) {
  const ws = new WebSocket(`${WS_BASE}/api/rooms/${code}/ws`);
  const messages = [];
  const waiters = [];
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(msg)) { waiters[i].resolve(msg); waiters.splice(i, 1); }
    }
  });
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const client = {
    ws, messages,
    send(obj) { ws.send(JSON.stringify(obj)); },
    waitFor(pred, label, timeoutMs = 5000) {
      const found = messages.find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), timeoutMs);
        waiters.push({ pred, resolve: (m) => { clearTimeout(timer); resolve(m); } });
      });
    },
  };
  client.send({ type: 'join', name });
  return client;
}

async function main() {
  const watchdog = setTimeout(() => { console.error('SMOKE TIMEOUT'); process.exit(1); }, 25000);

  // 1. Create room
  const createRes = await fetch(`${BASE}/api/rooms`, { method: 'POST' });
  assert(createRes.status === 200, `create room status 200 (got ${createRes.status})`);
  const { code } = await createRes.json();
  assert(/^[A-Z2-9]{8}$/.test(code), `room code format (${code})`);

  // 2. Room exists check
  const existsRes = await fetch(`${BASE}/api/rooms/${code}`);
  const existsJson = await existsRes.json();
  assert(existsJson.exists === true, 'room exists check');

  // 3. Upload tiny audio + lyrics, complete (twice -> idempotent)
  const hash = 'a'.repeat(64);
  const audioBytes = Buffer.from('fake-audio-bytes-0123456789');
  let r = await fetch(`${BASE}/api/rooms/${code}/tracks/${hash}/audio`, { method: 'PUT', body: audioBytes, headers: { 'content-type': 'audio/mpeg' } });
  assert(r.ok, 'audio PUT ok');
  r = await fetch(`${BASE}/api/rooms/${code}/tracks/${hash}/lyrics?ext=ttml`, { method: 'PUT', body: '<tt><body/></tt>', headers: { 'content-type': 'text/plain' } });
  assert(r.ok, 'lyrics PUT ok');
  const meta = { hash, title: 'Smoke Song', artist: 'Tester', durationSec: 180, lyricsType: 'ttml', coverExt: null };
  r = await fetch(`${BASE}/api/rooms/${code}/tracks/complete`, { method: 'POST', body: JSON.stringify(meta), headers: { 'content-type': 'application/json' } });
  assert(r.ok, 'complete ok');
  r = await fetch(`${BASE}/api/rooms/${code}/tracks/complete`, { method: 'POST', body: JSON.stringify(meta), headers: { 'content-type': 'application/json' } });
  assert(r.ok, 'complete again ok (idempotent)');
  r = await fetch(`${BASE}/api/rooms/${code}/tracks/check`, { method: 'POST', body: JSON.stringify({ hash }), headers: { 'content-type': 'application/json' } });
  assert((await r.json()).exists === true, 'check exists after complete');
  r = await fetch(`${BASE}/api/rooms/${code}/tracks`);
  const list = (await r.json()).tracks;
  assert(list.length === 1, `exactly one track after double complete (got ${list.length})`);

  // 4. Range streaming
  r = await fetch(`${BASE}/api/rooms/${code}/tracks/${hash}/audio`, { headers: { range: 'bytes=2-5' } });
  assert(r.status === 206, `range status 206 (got ${r.status})`);
  const rangeBody = Buffer.from(await r.arrayBuffer()).toString();
  assert(rangeBody === 'ke-a', `range body ke-a (got ${rangeBody})`);

  // 5. Two WS clients join
  const A = await connectWs(code, 'A');
  const welcomeA = await A.waitFor((m) => m.type === 'welcome', 'welcome A');
  assert(welcomeA.tracks.length === 1, 'welcome carries tracks');
  const B = await connectWs(code, 'B');
  await B.waitFor((m) => m.type === 'welcome', 'welcome B');
  const presence = await A.waitFor((m) => m.type === 'presence' && m.members.length >= 2, 'presence with 2 members');
  assert(presence.members.map((x) => x.name).sort().join(',') === 'A,B', 'presence names A,B');

  // 6. Ping/pong
  const t0 = Date.now();
  A.send({ type: 'ping', t0 });
  const pong = await A.waitFor((m) => m.type === 'pong', 'pong');
  assert(pong.t0 === t0 && typeof pong.serverTs === 'number', 'pong echoes t0 with serverTs');

  // 7. Select -> both playing epoch 1
  A.send({ type: 'select', hash });
  const selB = await B.waitFor((m) => m.type === 'state' && m.current.status === 'playing' && m.current.epoch === 1, 'B sees playing epoch1');
  assert(selB.current.hash === hash, 'select broadcast hash');

  // 8. Pause from A -> B paused
  A.send({ type: 'pause' });
  await B.waitFor((m) => m.type === 'state' && m.current.status === 'paused', 'B sees paused');

  // 9. Seek from B -> A anchorPos 5
  B.send({ type: 'seek', pos: 5 });
  const seekA = await A.waitFor((m) => m.type === 'state' && m.current.anchorPos === 5, 'A sees seek anchor 5');
  assert(seekA.current.status === 'paused', 'seek keeps paused status');

  // 10. Ended while paused must be ignored (no stopped within 500ms)
  B.send({ type: 'ended', epoch: 1 });
  await sleep(500);
  assert(!B.messages.some((m) => m.type === 'state' && m.current.status === 'stopped'), 'ended ignored while paused');

  // 11. Play then ended (matching epoch, playing) -> stopped for both
  A.send({ type: 'play' });
  await B.waitFor((m) => m.type === 'state' && m.current.status === 'playing', 'B sees playing again');
  B.send({ type: 'ended', epoch: 1 });
  await A.waitFor((m) => m.type === 'state' && m.current.status === 'stopped', 'A sees stopped');
  await B.waitFor((m) => m.type === 'state' && m.current.status === 'stopped', 'B sees stopped');
  assert(true, 'ended while playing stops everyone');

  // 12. Second track: select then DELETE while playing -> idle
  const hash2 = 'b'.repeat(64);
  r = await fetch(`${BASE}/api/rooms/${code}/tracks/${hash2}/audio`, { method: 'PUT', body: audioBytes, headers: { 'content-type': 'audio/mpeg' } });
  assert(r.ok, 'second audio PUT ok');
  r = await fetch(`${BASE}/api/rooms/${code}/tracks/complete`, { method: 'POST', body: JSON.stringify({ ...meta, hash: hash2, title: 'Second' }), headers: { 'content-type': 'application/json' } });
  assert(r.ok, 'second complete ok');
  await A.waitFor((m) => m.type === 'trackAdded' && m.track.hash === hash2, 'A sees trackAdded');
  A.send({ type: 'select', hash: hash2 });
  await B.waitFor((m) => m.type === 'state' && m.current.hash === hash2 && m.current.epoch === 2, 'B sees epoch2');
  r = await fetch(`${BASE}/api/rooms/${code}/tracks/${hash2}`, { method: 'DELETE' });
  assert(r.ok, 'delete ok');
  await B.waitFor((m) => m.type === 'trackRemoved' && m.hash === hash2, 'B sees trackRemoved');
  const idle = await B.waitFor((m) => m.type === 'state' && m.current.hash === null && m.current.status === 'idle', 'B sees idle after delete of playing track');
  assert(idle.current.hash === null, 'current cleared after delete');

  A.ws.close(); B.ws.close();
  clearTimeout(watchdog);
  console.log('SMOKE PASS');
  process.exit(0);
}

main().catch((e) => { console.error('SMOKE FAIL:', e.message); process.exit(1); });
