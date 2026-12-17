// Worker entry: room creation + /api/rooms/<CODE>/* → Room DO; else static assets.
import { Room } from './room.js';

export { Room };

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 31 chars, no ambiguous 0/O/1/I/L

function makeCode() {
  const arr = new Uint32Array(8);
  crypto.getRandomValues(arr);
  let code = '';
  for (const x of arr) code += CODE_ALPHABET[x % CODE_ALPHABET.length];
  return code;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/api/rooms' && request.method === 'POST') {
      for (let attempt = 0; attempt < 10; attempt++) {
        const code = makeCode();
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const probeUrl = new URL(`/api/rooms/${code}/__init__`, url.origin);
        const probe = await stub.fetch(new Request(probeUrl, { method: 'POST' }));
        const data = await probe.json().catch(() => ({ exists: true }));
        if (!data.exists) return Response.json({ code });
      }
      return Response.json({ error: 'تعذر إنشاء غرفة، جرّب تاني' }, { status: 500 });
    }

    const roomMatch = path.match(/^\/api\/rooms\/([A-Z0-9]{8})(\/.*)?$/);
    if (roomMatch) {
      const [, code] = roomMatch;
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      return stub.fetch(request);
    }

    if (path.startsWith('/api/')) {
      return Response.json({ error: 'مش لاقيه' }, { status: 404 });
    }

    return env.ASSETS.fetch(request);
  },
};
