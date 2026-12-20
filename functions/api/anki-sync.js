// Cloudflare Pages Function: opt-in cloud storage for the Anki deck tool.
//
// The browser encrypts everything before upload (see anki/js/sync.js); this
// function only stores an opaque blob per sync id, with optimistic versioning
// so two devices can't silently overwrite each other.
//
//   GET  /api/anki-sync   (x-sync-id: <64 hex>)  -> {version, data} | 404
//   PUT  /api/anki-sync   {version, data}         -> {version} | 409 {version}
//
// Binding: ANKI_SYNC (Workers KV). Without it the endpoint answers 503.

const MAX_BYTES = 20 * 1024 * 1024; // KV values max out at 25 MiB
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});

export async function onRequest({ request, env }) {
  const kv = env.ANKI_SYNC;
  if (!kv) return json({ error: 'cloud sync is not configured' }, 503);
  const id = request.headers.get('x-sync-id') || '';
  if (!/^[0-9a-f]{64}$/.test(id)) return json({ error: 'bad sync id' }, 400);
  const key = `anki:${id}`;

  if (request.method === 'GET') {
    const { value, metadata } = await kv.getWithMetadata(key);
    if (value == null) return json({ error: 'not found' }, 404);
    return json({ version: metadata?.version || 0, data: value });
  }

  if (request.method === 'PUT') {
    const len = +(request.headers.get('content-length') || 0);
    if (len > MAX_BYTES) return json({ error: 'too large' }, 413);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
    if (typeof body.data !== 'string' || !body.data.startsWith('v1.') || body.data.length > MAX_BYTES) return json({ error: 'bad data' }, 400);
    const cur = await kv.getWithMetadata(key);
    const curVersion = cur.metadata?.version || 0;
    if ((body.version || 0) !== curVersion) return json({ error: 'conflict', version: curVersion }, 409);
    const version = curVersion + 1;
    await kv.put(key, body.data, { metadata: { version, updated: Date.now() } });
    return json({ version });
  }

  if (request.method === 'DELETE') {
    await kv.delete(key);
    return json({ deleted: true });
  }

  return json({ error: 'method not allowed' }, 405);
}
