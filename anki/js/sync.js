// Opt-in cloud sync through /api/anki-sync (a Cloudflare Pages Function + KV).
//
// - Off by default. Turning it on makes a random sync code; enter the same code on
//   another device to share progress.
// - End-to-end encrypted: the code is split (HKDF) into a storage id and an
//   AES-GCM key. The server only ever sees the id and ciphertext.
// - Syncs decks, note types, notes, cards, review history and deletions — not
//   media files (images/audio stay on the device that imported them).
// - Merge is per record: the newer `mod` wins; review history is a union.

import * as db from './db.js';

const API = '/api/anki-sync';
const SYNCED = ['decks', 'notetypes', 'notes', 'cards', 'revlog', 'graves'];
const B32 = 'abcdefghjkmnpqrstuvwxyz23456789'; // no i/l/o/0/1

export function newCode() {
  const b = crypto.getRandomValues(new Uint8Array(20));
  const s = Array.from(b, (x) => B32[x % B32.length]).join('');
  return s.match(/.{5}/g).join('-');
}
export const normalizeCode = (c) => c.toLowerCase().replace(/[^a-z0-9]/g, '');

async function keys(code) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(normalizeCode(code)), 'HKDF', false, ['deriveBits', 'deriveKey']);
  const salt = new TextEncoder().encode('wisefowl-anki-sync-v1');
  const idBits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode('id') }, base, 256);
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode('enc') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { id: Array.from(new Uint8Array(idBits), (b) => b.toString(16).padStart(2, '0')).join(''), key };
}

const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function seal(obj, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const gz = await pipe(new TextEncoder().encode(JSON.stringify(obj)), new CompressionStream('gzip'));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, gz));
  return `v1.${b64(iv)}.${b64(ct)}`;
}
async function open(str, key) {
  const [v, iv, ct] = str.split('.');
  if (v !== 'v1') throw new Error('Unknown sync format');
  let gz;
  try { gz = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, key, unb64(ct)); }
  catch { throw new Error('Could not decrypt cloud data — wrong sync code?'); }
  return JSON.parse(new TextDecoder().decode(await pipe(new Uint8Array(gz), new DecompressionStream('gzip'))));
}

async function snapshot() {
  const out = {};
  for (const s of SYNCED) out[s] = await db.all(s);
  return out;
}

// Merge `remote` into the local database. Returns the merged snapshot.
export async function mergeInto(local, remote) {
  const graves = new Map();
  for (const g of [...(local.graves || []), ...(remote.graves || [])]) {
    const cur = graves.get(g.id);
    if (!cur || g.mod > cur.mod) graves.set(g.id, g);
  }
  const merged = { graves: [...graves.values()] };
  const writes = {}, deletes = {};
  for (const s of SYNCED) {
    if (s === 'graves') continue;
    const map = new Map((local[s] || []).map((r) => [r.id, r]));
    const w = [];
    for (const r of remote[s] || []) {
      const cur = map.get(r.id);
      if (!cur || (s !== 'revlog' && (r.mod || 0) > (cur.mod || 0))) { map.set(r.id, r); w.push(r); }
    }
    const d = [];
    for (const [id, r] of map) {
      const g = graves.get(`${s}:${id}`);
      if (g && g.mod >= (r.mod || 0)) { map.delete(id); d.push(id); }
    }
    merged[s] = [...map.values()];
    writes[s] = w.filter((r) => map.has(r.id));
    deletes[s] = d;
  }
  await db.tx(SYNCED, 'readwrite', (st) => {
    for (const s of SYNCED) {
      if (s === 'graves') { for (const g of merged.graves) st.graves.put(g); continue; }
      for (const r of writes[s]) st[s].put(r);
      for (const id of deletes[s]) st[s].delete(id);
    }
  });
  return merged;
}

export async function getState() {
  return db.getMeta('sync', { enabled: false });
}

export async function enable(code) {
  const state = { enabled: true, code: code || newCode(), version: 0, last: 0 };
  await db.setMeta('sync', state);
  return state;
}
export async function disable() {
  await db.setMeta('sync', { enabled: false });
}

let running = null;
export function syncNow() {
  return (running ||= doSync().finally(() => { running = null; }));
}

async function doSync() {
  const state = await getState();
  if (!state.enabled) return { skipped: true };
  const { id, key } = await keys(state.code);
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(API, { headers: { 'x-sync-id': id } });
    if (res.status === 503 || res.status === 404 && !(res.headers.get('content-type') || '').includes('json')) {
      throw new Error('Cloud sync is not available on this server.');
    }
    let remoteVersion = 0, remote = null;
    if (res.ok) {
      const body = await res.json();
      remoteVersion = body.version;
      remote = await open(body.data, key);
    } else if (res.status !== 404) throw new Error(`Sync failed: HTTP ${res.status}`);
    const local = await snapshot();
    const merged = remote ? await mergeInto(local, remote) : local;
    const put = await fetch(API, {
      method: 'PUT',
      headers: { 'x-sync-id': id, 'content-type': 'application/json' },
      body: JSON.stringify({ version: remoteVersion, data: await seal(merged, key) }),
    });
    if (put.status === 409) continue; // someone else synced in between: merge again
    if (!put.ok) throw new Error(`Sync upload failed: HTTP ${put.status} ${await put.text()}`);
    const { version } = await put.json();
    const next = { ...state, version, last: Date.now() };
    await db.setMeta('sync', next);
    return { pulled: !!remote, version, records: SYNCED.reduce((n, s) => n + merged[s].length, 0) };
  }
  throw new Error('Sync kept conflicting with another device; try again.');
}

// Debounced background sync after study activity (KV's free tier allows
// 1,000 writes a day, so this stays well under it).
let timer;
export function scheduleSync(onDone, delay = 60_000) {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    const s = await getState();
    if (!s.enabled) return;
    try { onDone?.(null, await syncNow()); } catch (e) { onDone?.(e); }
  }, delay);
}

export async function wipe() {
  const state = await getState();
  if (!state.enabled) return;
  const { id } = await keys(state.code);
  const res = await fetch(API, { method: 'DELETE', headers: { 'x-sync-id': id } });
  if (!res.ok) throw new Error(`Delete failed: HTTP ${res.status}`);
}
