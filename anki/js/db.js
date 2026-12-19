// IndexedDB storage. Everything lives in the browser; nothing leaves the device
// unless the user turns on cloud sync (see sync.js).
//
// Stores (all keyed by `id`):
//   decks      {id, name, desc, conf:{newPerDay, revPerDay, learnSteps, relearnSteps}, mod}
//   notetypes  {id, name, kind:'normal'|'cloze', fields:[name], templates:[{name,qfmt,afmt}], css, mod}
//   notes      {id, guid, ntId, deckId, fields:[html], tags:[str], mod}
//   cards      {id, noteId, deckId, ord, type, due, ivl, ease, reps, lapses, step, mod}
//   revlog     {id, cardId, deckId, ease, ivl, lastIvl, factor, time, type}
//   media      {id: `${deckId}/${name}`, deckId, name, blob}
//   meta       {id, value}   — settings, sync state
//   graves     {id: `${store}:${id}`, store, oid, mod}  — deletions, for sync

const DB_NAME = 'wisefowl-anki';
const DB_VERSION = 1;
export const STORES = ['decks', 'notetypes', 'notes', 'cards', 'revlog', 'media', 'meta', 'graves'];

let dbp;
export function openDb() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of STORES) {
        if (db.objectStoreNames.contains(s)) continue;
        const os = db.createObjectStore(s, { keyPath: 'id' });
        if (s === 'notes' || s === 'cards' || s === 'revlog' || s === 'media') os.createIndex('deckId', 'deckId');
        if (s === 'cards') os.createIndex('noteId', 'noteId');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

export async function tx(stores, mode, fn) {
  const db = await openDb();
  const t = db.transaction(stores, mode);
  const done = new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
  const out = await fn(Object.fromEntries([].concat(stores).map((s) => [s, t.objectStore(s)])));
  await done;
  return out;
}

export const get = (store, id) => tx(store, 'readonly', (s) => wrap(s[store].get(id)));
export const all = (store) => tx(store, 'readonly', (s) => wrap(s[store].getAll()));
export const byIndex = (store, index, key) => tx(store, 'readonly', (s) => wrap(s[store].index(index).getAll(key)));
export const put = (store, obj) => tx(store, 'readwrite', (s) => wrap(s[store].put(obj)));
export const putMany = (store, objs) => tx(store, 'readwrite', (s) => { for (const o of objs) s[store].put(o); });

// Delete records and leave a grave so cloud sync propagates the deletion.
export async function del(store, ids) {
  ids = [].concat(ids);
  const now = Date.now();
  await tx([store, 'graves'], 'readwrite', (s) => {
    for (const id of ids) {
      s[store].delete(id);
      if (store !== 'media' && store !== 'meta') s.graves.put({ id: `${store}:${id}`, store, oid: id, mod: now });
    }
  });
}

export async function getMeta(key, dflt) {
  const r = await get('meta', key);
  return r ? r.value : dflt;
}
export const setMeta = (key, value) => put('meta', { id: key, value });

// Unique-ish numeric ids in the same style as Anki (ms timestamps).
let lastId = 0;
export function newId() {
  let id = Date.now();
  if (id <= lastId) id = lastId + 1;
  lastId = id;
  return id;
}

// Anki-style guid: random base91-ish string.
export function newGuid() {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&()*+,-./:;<=>?@[]^_`{|}~';
  const b = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(b, (x) => chars[x % chars.length]).join('');
}

export async function deleteDeck(deckId) {
  const [notes, cards, revs, media] = await Promise.all([
    byIndex('notes', 'deckId', deckId), byIndex('cards', 'deckId', deckId),
    byIndex('revlog', 'deckId', deckId), byIndex('media', 'deckId', deckId),
  ]);
  await del('cards', cards.map((c) => c.id));
  await del('notes', notes.map((n) => n.id));
  await del('revlog', revs.map((r) => r.id));
  await del('media', media.map((m) => m.id));
  await del('decks', deckId);
}

// Deterministic id (< 2^45) from a string, so the same deck imported on two
// devices gets the same ids and cloud sync merges instead of duplicating.
export function stableId(str) {
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return (h1 % 8192) * 2 ** 32 + h2 + 1;
}
