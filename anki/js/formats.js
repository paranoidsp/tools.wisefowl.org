// Deck formats: import and export.
//
// Import
//   .apkg / .colpkg  — Anki packages, as downloaded from AnkiWeb shared decks.
//                      Handles the legacy SQLite schema (collection.anki2 / .anki21)
//                      and the current one (collection.anki21b: zstd + protobuf).
//   CrowdAnki        — deck.json (how most decks on GitHub are stored), alone,
//                      zipped with its media/ folder, or straight from a repo URL.
//   CSV / TSV / TXT  — Anki's "Notes in plain text" export, or any 2+ column sheet.
//   URL              — any of the above over HTTPS (GitHub links are rewritten to raw).
// Export
//   .apkg            — legacy schema 11, which every Anki version (desktop,
//                      AnkiDroid, AnkiMobile, AnkiWeb) can import.
//   .txt             — Anki plain-text notes (tab-separated, with headers).

import * as db from './db.js';
import { cardOrds, stripHtml } from './render.js';
import { NEW, LEARN, REVIEW, RELEARN, dayStart } from './sched.js';

const SQLJS = 'https://cdn.jsdelivr.net/npm/sql.js@1.13.0/dist';
const JSZIP = 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js';
const FZSTD = 'https://cdn.jsdelivr.net/npm/fzstd@0.1.1/umd/index.js';
const DAY = 86_400_000;

const loaded = {};
function script(src) {
  return (loaded[src] ||= new Promise((res, rej) => {
    const e = document.createElement('script');
    e.src = src; e.onload = res; e.onerror = () => { delete loaded[src]; rej(new Error(`Could not load ${src}`)); };
    document.head.append(e);
  }));
}
let sqlP;
const sqlJs = () => (sqlP ||= script(`${SQLJS}/sql-wasm.js`).then(() => window.initSqlJs({ locateFile: (f) => `${SQLJS}/${f}` })));
const jszip = () => script(JSZIP).then(() => window.JSZip);
const zstd = (u8) => script(FZSTD).then(() => window.fzstd.decompress(u8));

// ---- Stock note types --------------------------------------------------------
const BASIC_A = '{{FrontSide}}\n\n<hr id=answer>\n\n{{Back}}';
export const STOCK = {
  basic: { id: 1, name: 'Basic', kind: 'normal', fields: ['Front', 'Back'], templates: [{ name: 'Card 1', qfmt: '{{Front}}', afmt: BASIC_A }], css: '' },
  reversed: {
    id: 2, name: 'Basic (and reversed card)', kind: 'normal', fields: ['Front', 'Back'],
    templates: [{ name: 'Card 1', qfmt: '{{Front}}', afmt: BASIC_A }, { name: 'Card 2', qfmt: '{{Back}}', afmt: '{{FrontSide}}\n\n<hr id=answer>\n\n{{Front}}' }], css: '',
  },
  typed: { id: 3, name: 'Basic (type in the answer)', kind: 'normal', fields: ['Front', 'Back'], templates: [{ name: 'Card 1', qfmt: '{{Front}}\n\n{{type:Back}}', afmt: '{{Front}}\n\n<hr id=answer>\n\n{{type:Back}}' }], css: '' },
  cloze: { id: 4, name: 'Cloze', kind: 'cloze', fields: ['Text', 'Back Extra'], templates: [{ name: 'Cloze', qfmt: '{{cloze:Text}}', afmt: '{{cloze:Text}}<br>\n{{Back Extra}}' }], css: '' },
};
export async function ensureStock() {
  const have = new Set((await db.all('notetypes')).map((n) => n.id));
  const missing = Object.values(STOCK).filter((n) => !have.has(n.id)).map((n) => ({ ...n, mod: 0 }));
  if (missing.length) await db.putMany('notetypes', missing);
}

// ---- Shared import plumbing ----------------------------------------------------
// `src` is a normalized collection: {notetypes, decks, notes, cards?, revlog?, media?}
//   notetypes: [{srcId, name, kind, fields, templates, css}]
//   decks:     [{srcId, name}]
//   notes:     [{srcId, guid, ntSrcId, deckSrcId, fields, tags}]
//   cards:     [{srcId, noteSrcId, deckSrcId, ord, type, due, ivl, ease, reps, lapses, suspended}] (optional)
//   media:     Map name -> Blob
export async function ingest(src, { onProgress = () => {}, deckDesc = '', source = '' } = {}) {
  await ensureStock();
  const now = Date.now();
  const localNts = await db.all('notetypes');
  const localNotes = await db.all('notes');
  const localDecks = await db.all('decks');
  const byGuid = new Map(localNotes.map((n) => [n.guid, n]));
  const usedNoteIds = new Set(localNotes.map((n) => n.id));
  const usedCardIds = new Set((await db.all('cards')).map((c) => c.id));

  // Note types: reuse a local one with the same id+shape, else the same name+shape, else create.
  const sameShape = (a, b) => a.kind === b.kind && a.fields.join('\x1f') === b.fields.join('\x1f') && a.templates.length === b.templates.length;
  const ntMap = new Map();
  const newNts = [];
  for (const nt of src.notetypes) {
    let local = localNts.find((l) => l.id === nt.srcId && sameShape(l, nt)) || localNts.find((l) => l.name === nt.name && sameShape(l, nt) && l.templates.every((t, i) => t.qfmt === nt.templates[i].qfmt));
    if (!local) {
      const id = localNts.some((l) => l.id === nt.srcId) || !nt.srcId ? db.newId() : nt.srcId;
      local = { id, name: nt.name, kind: nt.kind, fields: nt.fields, templates: nt.templates, css: nt.css || '', mod: 0 };
      localNts.push(local); newNts.push(local);
    }
    ntMap.set(nt.srcId, local);
  }

  // Decks: match by name, else create. Skip empty parents (e.g. "Default").
  const deckHasNotes = new Set(src.notes.map((n) => n.deckSrcId));
  for (const c of src.cards || []) deckHasNotes.add(c.deckSrcId);
  const deckMap = new Map();
  const newDecks = [];
  const created = [];
  for (const d of src.decks) {
    if (!deckHasNotes.has(d.srcId)) continue;
    let local = localDecks.find((l) => l.name === d.name);
    if (!local) {
      const id = typeof d.srcId === 'number' && d.srcId > 1 && !localDecks.some((l) => l.id === d.srcId) ? d.srcId : db.stableId(`deck:${d.name}`);
      local = { id, name: d.name, desc: d.desc || deckDesc, source, conf: {}, created: now, mod: 0 };
      localDecks.push(local); newDecks.push(local);
    }
    created.push(local);
    deckMap.set(d.srcId, local);
  }
  // Make sure parents of "A::B" decks exist so the hierarchy shows up.
  for (const d of [...created]) {
    const parts = d.name.split('::');
    for (let i = 1; i < parts.length; i++) {
      const name = parts.slice(0, i).join('::');
      if (localDecks.some((l) => l.name === name)) continue;
      const p = { id: db.stableId(`deck:${name}`), name, desc: '', source, conf: {}, created: now, mod: 0 };
      localDecks.push(p); newDecks.push(p);
    }
  }
  const fallbackDeck = () => {
    if (!deckMap.has('__fallback')) {
      const name = src.decks[0]?.name || 'Imported';
      const local = { id: db.stableId(`deck:${name}`), name, desc: deckDesc, source, conf: {}, created: now, mod: 0 };
      newDecks.push(local); created.push(local); deckMap.set('__fallback', local);
    }
    return deckMap.get('__fallback');
  };

  const notesOut = [], cardsOut = [];
  let added = 0, updated = 0;
  const srcCardsByNote = new Map();
  for (const c of src.cards || []) {
    if (!srcCardsByNote.has(c.noteSrcId)) srcCardsByNote.set(c.noteSrcId, []);
    srcCardsByNote.get(c.noteSrcId).push(c);
  }
  const existingCards = new Map();
  for (const c of await db.all('cards')) {
    if (!existingCards.has(c.noteId)) existingCards.set(c.noteId, new Map());
    existingCards.get(c.noteId).set(c.ord, c);
  }
  let pos = 0;
  for (const [i, n] of src.notes.entries()) {
    if (i % 500 === 0) onProgress(`Importing notes… ${i}/${src.notes.length}`);
    const nt = ntMap.get(n.ntSrcId);
    if (!nt) continue;
    const srcCards = srcCardsByNote.get(n.srcId) || [];
    const deck = deckMap.get(srcCards[0]?.deckSrcId ?? n.deckSrcId) || fallbackDeck();
    const fields = nt.fields.map((_, k) => n.fields[k] ?? '');
    let note = byGuid.get(n.guid);
    if (note && note.ntId === nt.id) {
      note = { ...note, fields, tags: n.tags, mod: now };
      updated++;
    } else {
      const guid = n.guid || db.newGuid();
      let id = n.srcId || db.stableId(`note:${guid}`);
      if (usedNoteIds.has(id)) id = db.newId();
      usedNoteIds.add(id);
      // mod 0: a pristine import never wins a sync merge against real edits/progress.
      note = { id, guid, ntId: nt.id, deckId: deck.id, fields, tags: n.tags || [], mod: 0 };
      byGuid.set(note.guid, note);
      added++;
    }
    notesOut.push(note);
    const have = existingCards.get(note.id) || new Map();
    const ords = srcCards.length ? srcCards.map((c) => c.ord) : cardOrds(nt, note);
    for (const ord of ords) {
      if (have.has(ord)) continue;
      const sc = srcCards.find((c) => c.ord === ord);
      const cd = deckMap.get(sc?.deckSrcId) || deck;
      let id = sc?.srcId || note.id * 100 + ord;
      if (usedCardIds.has(id)) id = db.newId();
      usedCardIds.add(id);
      const card = { id, noteId: note.id, deckId: cd.id, ord, type: NEW, due: pos++, ivl: 0, ease: 0, reps: 0, lapses: 0, step: 0, mod: 0 };
      if (sc && sc.type && sc.type !== NEW && sc.due != null) Object.assign(card, { type: sc.type, due: sc.due, ivl: sc.ivl, ease: sc.ease, reps: sc.reps, lapses: sc.lapses, mod: now });
      if (sc?.suspended) card.suspended = true;
      cardsOut.push(card);
    }
  }
  onProgress('Saving…');
  if (newNts.length) await db.putMany('notetypes', newNts);
  if (newDecks.length) await db.putMany('decks', newDecks);
  await db.putMany('notes', notesOut);
  await db.putMany('cards', cardsOut);
  if (src.revlog?.length) {
    const cardIds = new Set(cardsOut.map((c) => c.id));
    const deckOf = new Map(cardsOut.map((c) => [c.id, c.deckId]));
    await db.putMany('revlog', src.revlog.filter((r) => cardIds.has(r.cardId)).map((r) => ({ ...r, deckId: deckOf.get(r.cardId) })));
  }
  let mediaCount = 0;
  if (src.media?.size) {
    const recs = [];
    for (const [name, blob] of src.media) { recs.push({ id: name, name, deckId: created[0]?.id, blob }); mediaCount++; }
    await db.putMany('media', recs);
  }
  return { decks: [...new Map(created.map((d) => [d.id, d])).values()], added, updated, cards: cardsOut.length, media: mediaCount };
}

// ---- .apkg / .colpkg -----------------------------------------------------------
// Minimal protobuf reader: returns {fieldNo: [value…]} with varints as Numbers and
// length-delimited values as Uint8Array.
function pb(buf) {
  const out = {};
  let i = 0;
  const varint = () => { let r = 0, s = 1, b; do { b = buf[i++]; r += (b & 0x7f) * s; s *= 128; } while (b & 0x80); return r; };
  while (i < buf.length) {
    const key = varint(), f = Math.floor(key / 8), t = key & 7;
    let v;
    if (t === 0) v = varint();
    else if (t === 2) { const n = varint(); v = buf.subarray(i, i + n); i += n; }
    else if (t === 1) { v = null; i += 8; }
    else if (t === 5) { v = null; i += 4; }
    else break;
    (out[f] ||= []).push(v);
  }
  return out;
}
const utf8 = (u8) => (u8 ? new TextDecoder().decode(u8) : '');

function rows(sdb, sql) {
  const res = sdb.exec(sql);
  if (!res.length) return [];
  const { columns, values } = res[0];
  return values.map((v) => Object.fromEntries(columns.map((c, i) => [c, v[i]])));
}

export async function readApkg(buf, onProgress = () => {}) {
  const JSZip = await jszip();
  const zip = await JSZip.loadAsync(buf);
  const SQL = await sqlJs();
  onProgress('Reading collection…');
  let bytes;
  const f21b = zip.file('collection.anki21b'), f21 = zip.file('collection.anki21'), f2 = zip.file('collection.anki2');
  if (f21b) bytes = await zstd(await f21b.async('uint8array'));
  else if (f21) bytes = await f21.async('uint8array');
  else if (f2) bytes = await f2.async('uint8array');
  else throw new Error('Not an Anki package: no collection file inside.');
  const sdb = new SQL.Database(bytes);
  try {
    const tables = new Set(rows(sdb, "select name from sqlite_master where type='table'").map((r) => r.name));
    const col = rows(sdb, 'select * from col')[0] || {};
    const crtMs = (col.crt || 0) * 1000;
    let notetypes, decks;
    if (tables.has('notetypes')) {
      // Schema 18: one row per notetype/field/template, configs are protobuf.
      const fields = rows(sdb, 'select ntid, ord, name from fields order by ntid, ord');
      const tmpls = rows(sdb, 'select ntid, ord, name, config from templates order by ntid, ord');
      notetypes = rows(sdb, 'select id, name, config from notetypes').map((r) => {
        const cfg = pb(r.config || new Uint8Array());
        return {
          srcId: r.id, name: r.name, kind: (cfg[1]?.[0] || 0) === 1 ? 'cloze' : 'normal', css: utf8(cfg[3]?.[0]),
          fields: fields.filter((f) => f.ntid === r.id).map((f) => f.name),
          templates: tmpls.filter((t) => t.ntid === r.id).map((t) => { const c = pb(t.config || new Uint8Array()); return { name: t.name, qfmt: utf8(c[1]?.[0]), afmt: utf8(c[2]?.[0]) }; }),
        };
      });
      decks = rows(sdb, 'select id, name from decks').map((d) => ({ srcId: d.id, name: d.name.replace(/\x1f/g, '::') }));
    } else {
      const models = JSON.parse(col.models || '{}');
      notetypes = Object.values(models).map((m) => ({
        srcId: m.id, name: m.name, kind: m.type === 1 ? 'cloze' : 'normal', css: m.css || '',
        fields: m.flds.slice().sort((a, b) => a.ord - b.ord).map((f) => f.name),
        templates: m.tmpls.slice().sort((a, b) => a.ord - b.ord).map((t) => ({ name: t.name, qfmt: t.qfmt, afmt: t.afmt })),
      }));
      decks = Object.values(JSON.parse(col.decks || '{}')).map((d) => ({ srcId: d.id, name: d.name, desc: d.desc }));
    }
    const notes = rows(sdb, 'select id, guid, mid, tags, flds from notes').map((n) => ({
      srcId: n.id, guid: n.guid, ntSrcId: n.mid, fields: String(n.flds).split('\x1f'), tags: String(n.tags).trim().split(/\s+/).filter(Boolean),
    }));
    const cards = rows(sdb, 'select id, nid, did, ord, type, queue, due, ivl, factor, reps, lapses, odid, odue from cards').map((c) => {
      const did = c.odid || c.did, due = c.odid ? c.odue : c.due;
      const card = { srcId: c.id, noteSrcId: c.nid, deckSrcId: did, ord: c.ord, type: NEW, suspended: c.queue === -1 };
      if (c.type === 2 && crtMs) Object.assign(card, { type: REVIEW, due: crtMs + due * DAY, ivl: c.ivl, ease: c.factor || 2500, reps: c.reps, lapses: c.lapses });
      else if ((c.type === 1 || c.type === 3) && due > 1e9) Object.assign(card, { type: c.type === 1 ? LEARN : RELEARN, due: due * 1000, ivl: c.ivl, ease: c.factor || 2500, reps: c.reps, lapses: c.lapses });
      return card;
    });
    const revlog = tables.has('revlog') ? rows(sdb, 'select id, cid, ease, ivl, lastIvl, factor, time, type from revlog').map((r) => ({
      id: r.id, cardId: r.cid, ease: r.ease, ivl: r.ivl, lastIvl: r.lastIvl, factor: r.factor, time: r.time, type: r.type === 0 ? NEW : r.type === 2 ? RELEARN : REVIEW,
    })) : [];
    // Old Anki writes a placeholder card telling you to upgrade when the real data is in anki21b.
    if (!f21b && notes.length === 1 && /please update to the latest anki version/i.test(notes[0].fields.join(' '))) {
      throw new Error('This package needs a newer reader (collection.anki21b missing).');
    }
    // Media.
    onProgress('Reading media…');
    const media = new Map();
    const mf = zip.file('media');
    if (mf) {
      const raw = await mf.async('uint8array');
      let entries = [];
      try { entries = Object.entries(JSON.parse(utf8(raw))).map(([k, name]) => ({ k, name, z: false })); }
      catch {
        const dec = pb(await zstd(raw));
        entries = (dec[1] || []).map((e, idx) => { const m = pb(e); return { k: String(m[255]?.[0] ?? idx), name: utf8(m[1]?.[0]), z: true }; });
      }
      for (const e of entries) {
        const f = zip.file(e.k);
        if (!f || !e.name) continue;
        let data = await f.async('uint8array');
        if (e.z) data = await zstd(data);
        media.set(e.name, new Blob([data], { type: mimeOf(e.name) }));
      }
    }
    return { notetypes, decks, notes, cards, revlog, media };
  } finally {
    sdb.close();
  }
}

function mimeOf(name) {
  const ext = name.split('.').pop().toLowerCase();
  return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', mp4: 'video/mp4', webm: 'video/webm' }[ext] || 'application/octet-stream';
}

// ---- CrowdAnki -----------------------------------------------------------------
export async function readCrowdAnki(json, mediaFetcher) {
  const notetypes = (json.note_models || []).map((m) => ({
    srcId: m.crowdanki_uuid, name: m.name, kind: m.type === 1 ? 'cloze' : 'normal', css: m.css || '',
    fields: (m.flds || []).slice().sort((a, b) => a.ord - b.ord).map((f) => f.name),
    templates: (m.tmpls || []).slice().sort((a, b) => a.ord - b.ord).map((t) => ({ name: t.name, qfmt: t.qfmt, afmt: t.afmt })),
  }));
  const decks = [], notes = [], mediaNames = new Set();
  const walk = (d, prefix) => {
    const name = prefix ? `${prefix}::${d.name}` : d.name;
    const srcId = d.crowdanki_uuid || name;
    decks.push({ srcId, name, desc: d.desc });
    for (const m of d.note_models || []) if (!notetypes.some((n) => n.srcId === m.crowdanki_uuid)) notetypes.push(...readCrowdAnkiModels([m]));
    for (const n of d.notes || []) notes.push({ srcId: 0, guid: n.guid, ntSrcId: n.note_model_uuid, deckSrcId: srcId, fields: n.fields, tags: n.tags || [] });
    for (const f of d.media_files || []) mediaNames.add(f);
    for (const c of d.children || []) walk(c, name);
  };
  walk(json, '');
  const media = new Map();
  if (mediaFetcher) {
    for (const name of mediaNames) {
      const blob = await mediaFetcher(name).catch(() => null);
      if (blob) media.set(name, blob);
    }
  }
  return { notetypes, decks, notes, media };
}
const readCrowdAnkiModels = (ms) => ms.map((m) => ({
  srcId: m.crowdanki_uuid, name: m.name, kind: m.type === 1 ? 'cloze' : 'normal', css: m.css || '',
  fields: m.flds.map((f) => f.name), templates: m.tmpls.map((t) => ({ name: t.name, qfmt: t.qfmt, afmt: t.afmt })),
}));

// ---- Plain text (CSV/TSV) --------------------------------------------------------
function parseDelimited(text, sep) {
  const out = [];
  let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += ch;
    } else if (ch === '"' && f === '') q = true;
    else if (ch === sep) { row.push(f); f = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(f); f = '';
      if (row.some((x) => x !== '')) out.push(row);
      row = [];
    } else f += ch;
  }
  row.push(f);
  if (row.some((x) => x !== '')) out.push(row);
  return out;
}

export function readText(text, deckName) {
  const headers = {};
  const lines = text.replace(/^\ufeff/, '').split(/\r?\n/);
  let start = 0;
  while (start < lines.length && lines[start].startsWith('#')) {
    const m = /^#([^:]+):(.*)$/.exec(lines[start]);
    if (m) headers[m[1].trim().toLowerCase()] = m[2].trim();
    start++;
  }
  const body = lines.slice(start).join('\n');
  const named = { tab: '\t', comma: ',', semicolon: ';', pipe: '|', space: ' ', colon: ':' };
  let sep = named[headers.separator] || headers.separator;
  if (!sep) {
    const first = lines[start] || '';
    sep = first.includes('\t') ? '\t' : first.split(';').length > first.split(',').length ? ';' : ',';
  }
  const rowsIn = parseDelimited(body, sep);
  const html = headers.html !== 'false';
  const tagsCol = headers['tags column'] ? +headers['tags column'] - 1 : -1;
  const deckCol = headers['deck column'] ? +headers['deck column'] - 1 : -1;
  const guidCol = headers['guid column'] ? +headers['guid column'] - 1 : -1;
  const ntCol = headers['notetype column'] ? +headers['notetype column'] - 1 : -1;
  const skip = new Set([tagsCol, deckCol, guidCol, ntCol]);
  const toHtml = (s) => (html ? s : s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])).replace(/\n/g, '<br>'));
  const decks = new Map();
  const notes = rowsIn.map((r) => {
    const fields = r.filter((_, i) => !skip.has(i)).map(toHtml);
    const cloze = /\{\{c\d+::/.test(fields[0] || '') || /cloze/i.test(r[ntCol] || '');
    const dn = (deckCol >= 0 && r[deckCol]) || deckName;
    if (!decks.has(dn)) decks.set(dn, { srcId: dn, name: dn });
    return {
      srcId: 0, guid: guidCol >= 0 && r[guidCol] ? r[guidCol] : `t${db.stableId(`${dn}\x1f${fields[0]}`).toString(36)}`, ntSrcId: cloze ? 'cloze' : 'basic', deckSrcId: dn,
      fields: [fields[0] || '', fields.slice(1).filter(Boolean).join('<br>')], tags: tagsCol >= 0 ? (r[tagsCol] || '').split(/\s+/).filter(Boolean) : [],
    };
  }).filter((n) => n.fields[0]);
  return {
    notetypes: [{ ...STOCK.basic, srcId: STOCK.basic.id }, { ...STOCK.cloze, srcId: STOCK.cloze.id }].map((n) => ({ ...n, srcId: n.kind === 'cloze' ? 'cloze' : 'basic' })),
    decks: [...decks.values()], notes,
  };
}

// ---- Native compact format (built-in decks) ------------------------------------
// {format:'wisefowl-deck', name, desc, notes:[{type:'basic'|'cloze'|'reversed', front|text, back|extra, tags}]}
export function readNative(json) {
  const used = new Set(json.notes.map((n) => n.type || 'basic'));
  return {
    notetypes: [...used].map((k) => ({ ...STOCK[k], srcId: STOCK[k].id })),
    decks: [{ srcId: 'd', name: json.name, desc: json.desc }],
    notes: json.notes.map((n) => {
      const t = STOCK[n.type || 'basic'];
      return { srcId: 0, guid: n.guid, ntSrcId: t.id, deckSrcId: 'd', fields: t.kind === 'cloze' ? [n.text, n.extra || ''] : [n.front, n.back], tags: n.tags || [] };
    }),
  };
}

// ---- Front door ----------------------------------------------------------------
export async function importFile(file, opts = {}) {
  const name = file.name || 'Imported';
  const base = name.replace(/\.[^.]+$/, '');
  const buf = await file.arrayBuffer();
  return importBytes(buf, base, opts);
}

export async function importBytes(buf, baseName, opts = {}) {
  const u8 = new Uint8Array(buf);
  const isZip = u8[0] === 0x50 && u8[1] === 0x4b;
  if (isZip) {
    const JSZip = await jszip();
    const zip = await JSZip.loadAsync(buf);
    if (zip.file(/(^|\/)collection\.anki2(1b?)?$/).length) return ingest(await readApkg(buf, opts.onProgress), opts);
    const dj = zip.file(/(^|\/)deck\.json$/)[0] || zip.file(/\.json$/)[0];
    if (dj) {
      const dir = dj.name.replace(/[^/]*$/, '');
      const json = JSON.parse(await dj.async('string'));
      return ingest(await readCrowdAnki(json, async (m) => {
        const f = zip.file(`${dir}media/${m}`);
        return f ? new Blob([await f.async('uint8array')], { type: mimeOf(m) }) : null;
      }), opts);
    }
    throw new Error('Zip has no Anki collection or CrowdAnki deck.json.');
  }
  const text = new TextDecoder().decode(u8);
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{')) {
    const json = JSON.parse(text);
    if (json.format === 'wisefowl-deck') return ingest(readNative(json), opts);
    if (json.__type__ === 'Deck' || json.note_models) return ingest(await readCrowdAnki(json, opts.mediaFetcher), opts);
    throw new Error('Unrecognised JSON deck (expected CrowdAnki deck.json).');
  }
  return ingest(readText(text, baseName), opts);
}

// Rewrite GitHub page URLs to raw file URLs (raw.githubusercontent.com allows CORS).
export function rawUrl(url) {
  let u = url.trim();
  let m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/.exec(u);
  if (m) return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`;
  m = /^https?:\/\/github\.com\/([^/]+)\/([^/#?]+)\/?$/.exec(u);
  if (m) return `https://raw.githubusercontent.com/${m[1]}/${m[2].replace(/\.git$/, '')}/HEAD/deck.json`; // CrowdAnki repo
  return u;
}

export async function importUrl(url, opts = {}) {
  const raw = rawUrl(url);
  if (/ankiweb\.net/i.test(raw)) throw new Error('AnkiWeb does not allow other sites to download its decks. Download the .apkg from AnkiWeb, then drop it here.');
  let res;
  try { res = await fetch(raw); } catch { throw new Error(`Could not fetch ${raw} — the site may not allow cross-origin downloads (CORS). Download the file and drop it here instead.`); }
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status} for ${raw}`);
  const buf = await res.arrayBuffer();
  const base = decodeURIComponent(raw.split('/').pop().split('?')[0]).replace(/\.[^.]+$/, '') || 'Imported';
  const dir = raw.replace(/[^/]*$/, '');
  return importBytes(buf, base, {
    source: url, ...opts,
    mediaFetcher: async (m) => { const r = await fetch(`${dir}media/${encodeURIComponent(m)}`); return r.ok ? r.blob() : null; },
  });
}

// ---- Export ------------------------------------------------------------------
async function sha1Hex(s) {
  const h = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, '0')).join('');
}

const DCONF = {
  1: {
    id: 1, name: 'Default', mod: 0, usn: 0, maxTaken: 60, autoplay: true, timer: 0, replayq: true, dyn: false,
    new: { bury: false, delays: [1, 10], initialFactor: 2500, ints: [1, 4, 0], order: 1, perDay: 20 },
    lapse: { delays: [10], leechAction: 1, leechFails: 8, minInt: 1, mult: 0 },
    rev: { bury: false, ease4: 1.3, ivlFct: 1, maxIvl: 36500, perDay: 200, hardFactor: 1.2 },
  },
};

// Build a legacy (schema 11) .apkg for the given deck ids. Returns a Blob.
export async function exportApkg(deckIds, { withProgress = false } = {}) {
  const SQL = await sqlJs();
  const JSZip = await jszip();
  const decks = (await db.all('decks')).filter((d) => deckIds.includes(d.id));
  const notes = (await db.all('notes')).filter((n) => deckIds.includes(n.deckId));
  const noteIds = new Set(notes.map((n) => n.id));
  const cards = (await db.all('cards')).filter((c) => noteIds.has(c.noteId) && deckIds.includes(c.deckId));
  const nts = (await db.all('notetypes')).filter((nt) => notes.some((n) => n.ntId === nt.id));
  const now = Date.now(), nowS = Math.floor(now / 1000);
  const crt = Math.floor(dayStart(now) / 1000);

  const sdb = new SQL.Database();
  sdb.run(`
    CREATE TABLE col (id integer primary key, crt integer not null, mod integer not null, scm integer not null, ver integer not null, dty integer not null, usn integer not null, ls integer not null, conf text not null, models text not null, decks text not null, dconf text not null, tags text not null);
    CREATE TABLE notes (id integer primary key, guid text not null, mid integer not null, mod integer not null, usn integer not null, tags text not null, flds text not null, sfld integer not null, csum integer not null, flags integer not null, data text not null);
    CREATE TABLE cards (id integer primary key, nid integer not null, did integer not null, ord integer not null, mod integer not null, usn integer not null, type integer not null, queue integer not null, due integer not null, ivl integer not null, factor integer not null, reps integer not null, lapses integer not null, left integer not null, odue integer not null, odid integer not null, flags integer not null, data text not null);
    CREATE TABLE revlog (id integer primary key, cid integer not null, usn integer not null, ease integer not null, ivl integer not null, lastIvl integer not null, factor integer not null, time integer not null, type integer not null);
    CREATE TABLE graves (usn integer not null, oid integer not null, type integer not null);
    CREATE INDEX ix_notes_usn on notes (usn); CREATE INDEX ix_cards_usn on cards (usn); CREATE INDEX ix_revlog_usn on revlog (usn);
    CREATE INDEX ix_cards_nid on cards (nid); CREATE INDEX ix_cards_sched on cards (did, queue, due); CREATE INDEX ix_revlog_cid on revlog (cid); CREATE INDEX ix_notes_csum on notes (csum);
  `);
  const models = {};
  for (const nt of nts) {
    models[nt.id] = {
      id: nt.id, name: nt.name, type: nt.kind === 'cloze' ? 1 : 0, mod: nowS, usn: -1, sortf: 0, did: deckIds[0],
      tmpls: nt.templates.map((t, i) => ({ name: t.name, ord: i, qfmt: t.qfmt, afmt: t.afmt, did: null, bqfmt: '', bafmt: '' })),
      flds: nt.fields.map((f, i) => ({ name: f, ord: i, sticky: false, rtl: false, font: 'Arial', size: 20, media: [] })),
      css: nt.css || '.card {\n font-family: arial;\n font-size: 20px;\n text-align: center;\n color: black;\n background-color: white;\n}\n',
      latexPre: '\\documentclass[12pt]{article}\n\\special{papersize=3in,5in}\n\\usepackage[utf8]{inputenc}\n\\usepackage{amssymb,amsmath}\n\\pagestyle{empty}\n\\setlength{\\parindent}{0in}\n\\begin{document}\n',
      latexPost: '\\end{document}', latexsvg: false, req: nt.templates.map((_, i) => [i, 'any', [0]]), tags: [], vers: [],
    };
  }
  const deckJson = {
    1: { id: 1, name: 'Default', mod: nowS, usn: -1, lrnToday: [0, 0], revToday: [0, 0], newToday: [0, 0], timeToday: [0, 0], collapsed: true, browserCollapsed: true, desc: '', dyn: 0, conf: 1, extendNew: 0, extendRev: 0 },
  };
  for (const d of decks) deckJson[d.id] = { id: d.id, name: d.name, mod: nowS, usn: -1, lrnToday: [0, 0], revToday: [0, 0], newToday: [0, 0], timeToday: [0, 0], collapsed: false, browserCollapsed: false, desc: d.desc || '', dyn: 0, conf: 1, extendNew: 0, extendRev: 0 };
  const conf = { activeDecks: [1], curDeck: 1, newSpread: 0, collapseTime: 1200, timeLim: 0, estTimes: true, dueCounts: true, curModel: null, nextPos: cards.length + 1, sortType: 'noteFld', sortBackwards: false, addToCur: true };
  sdb.run('INSERT INTO col VALUES (1,?,?,?,11,0,0,0,?,?,?,?,?)', [crt, now, now, JSON.stringify(conf), JSON.stringify(models), JSON.stringify(deckJson), JSON.stringify(DCONF), '{}']);

  const ntById = new Map(nts.map((n) => [n.id, n]));
  for (const n of notes) {
    const sfld = stripHtml(n.fields[0] || '');
    const csum = parseInt((await sha1Hex(sfld)).slice(0, 8), 16);
    const nt = ntById.get(n.ntId);
    const flds = nt.fields.map((_, i) => n.fields[i] ?? '').join('\x1f');
    const tags = n.tags?.length ? ` ${n.tags.join(' ')} ` : '';
    sdb.run('INSERT INTO notes VALUES (?,?,?,?,-1,?,?,?,?,0,"")', [n.id, n.guid, n.ntId, Math.floor((n.mod || now) / 1000), tags, flds, sfld, csum]);
  }
  let pos = 1;
  for (const c of cards.sort((a, b) => (a.type === NEW && b.type === NEW ? a.due - b.due : 0))) {
    let type = 0, queue = 0, due = pos++, ivl = 0, factor = 0, reps = 0, lapses = 0, left = 0;
    if (withProgress && c.type !== NEW) {
      ({ ivl, reps, lapses } = c); factor = c.ease || 2500;
      if (c.type === REVIEW) { type = 2; queue = 2; due = Math.round((dayStart(c.due) / 1000 - crt) / 86400); }
      else { type = c.type === LEARN ? 1 : 3; queue = 1; due = Math.floor(c.due / 1000); left = 1001; }
    }
    if (c.suspended) queue = -1;
    sdb.run('INSERT INTO cards VALUES (?,?,?,?,?,-1,?,?,?,?,?,?,?,?,0,0,0,"")', [c.id, c.noteId, c.deckId, c.ord, Math.floor((c.mod || now) / 1000), type, queue, due, ivl, factor, reps, lapses, left]);
  }
  if (withProgress) {
    const cardIds = new Set(cards.map((c) => c.id));
    for (const r of (await db.all('revlog')).filter((r) => cardIds.has(r.cardId))) {
      sdb.run('INSERT INTO revlog VALUES (?,?,-1,?,?,?,?,?,?)', [r.id, r.cardId, r.ease, r.ivl, r.lastIvl, r.factor, r.time, r.type === NEW ? 0 : r.type === RELEARN ? 2 : 1]);
    }
  }
  const bytes = sdb.export();
  sdb.close();

  // Media referenced by the exported notes.
  const zip = new JSZip();
  zip.file('collection.anki2', bytes);
  const names = new Set();
  for (const n of notes) for (const f of n.fields) {
    for (const m of f.matchAll(/<img[^>]+src=["']?([^"'>\s]+)/gi)) names.add(decodeURIComponent(m[1]));
    for (const m of f.matchAll(/\[sound:([^\]]+)\]/g)) names.add(m[1]);
  }
  const mediaMap = {};
  let k = 0;
  for (const name of names) {
    if (/^(https?:|data:)/.test(name)) continue;
    const rec = await db.get('media', name);
    if (!rec) continue;
    zip.file(String(k), rec.blob);
    mediaMap[k++] = name;
  }
  zip.file('media', JSON.stringify(mediaMap));
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}

export async function exportText(deckIds) {
  const decks = new Map((await db.all('decks')).map((d) => [d.id, d]));
  const nts = new Map((await db.all('notetypes')).map((n) => [n.id, n]));
  const notes = (await db.all('notes')).filter((n) => deckIds.includes(n.deckId));
  const q = (s) => (/[\t\n"]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const width = Math.max(2, ...notes.map((n) => n.fields.length));
  const lines = ['#separator:tab', '#html:true', '#guid column:1', '#notetype column:2', '#deck column:3', `#tags column:${4 + width}`];
  for (const n of notes) {
    const fields = Array.from({ length: width }, (_, i) => n.fields[i] ?? '');
    lines.push([n.guid, nts.get(n.ntId)?.name || 'Basic', decks.get(n.deckId)?.name || '', ...fields, (n.tags || []).join(' ')].map(q).join('\t'));
  }
  return new Blob([lines.join('\n') + '\n'], { type: 'text/plain' });
}
