// Anki Decks — UI. Hash-routed views over the IndexedDB store.
import * as db from './db.js';
import * as sched from './sched.js';
import * as fmt from './formats.js';
import * as sync from './sync.js';
import { renderCard, mount, stripHtml, cardOrds, showTyped } from './render.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const view = () => $('#view');
const DAY = 86_400_000;

// ---- Library: decks you can add with one click --------------------------------
export const LIBRARY = [
  { id: 'puzzles', name: 'Puzzles & Brainteasers', url: 'decks/puzzles.json', builtin: true,
    about: 'Classic probability, logic and estimation puzzles with worked answers. Built for this tool.' },
  { id: 'statistics', name: 'Statistics & Probability', url: 'decks/statistics.json', builtin: true,
    about: 'Core statistics: distributions, estimation, testing, regression, Bayes — definitions and intuition. Built for this tool.' },
  { id: 'ptms', name: 'Probability Theory and Mathematical Statistics',
    url: 'https://raw.githubusercontent.com/MilesCranmer/anki_science/master/math_ml_statistics/Probability_Theory_and_Mathematical_Statistics.apkg',
    about: '254 rigorous cloze notes (expectation, variance, MGFs, joint distributions…). By Marcus Helmer, from AnkiWeb shared deck 1296010623, mirrored on GitHub by MilesCranmer/anki_science. Downloaded from GitHub when you add it.',
    link: 'https://ankiweb.net/shared/info/1296010623' },
  { id: 'wiki-prob', name: 'Glossary of Probability & Statistics (Wikipedia)',
    url: 'https://raw.githubusercontent.com/MilesCranmer/anki_science/master/wiki_scrape/probability.apkg',
    about: '186 terms scraped from Wikipedia’s glossary (CC BY-SA). Longer answers — better for browsing than drilling.',
    link: 'https://en.wikipedia.org/wiki/Glossary_of_probability_and_statistics' },
];

// ---- Helpers --------------------------------------------------------------------
function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg; t.className = `show ${kind}`;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.className = ''; }, kind === 'error' ? 7000 : 3000);
}
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
const safeName = (s) => s.replace(/[\\/:*?"<>|]+/g, '_');
const depth = (name) => name.split('::').length - 1;
const leaf = (name) => name.split('::').pop();

async function deckTree(deckId) {
  const decks = await db.all('decks');
  const d = decks.find((x) => x.id === deckId);
  if (!d) return { deck: null, ids: [] };
  return { deck: d, ids: decks.filter((x) => x.id === d.id || x.name.startsWith(`${d.name}::`)).map((x) => x.id) };
}

async function todayRevlog() {
  const start = sched.dayStart();
  return (await db.all('revlog')).filter((r) => r.id >= start);
}

async function deckCounts() {
  const [decks, cards, revs] = await Promise.all([db.all('decks'), db.all('cards'), todayRevlog()]);
  const out = new Map();
  for (const d of decks) {
    const ids = new Set(decks.filter((x) => x.id === d.id || x.name.startsWith(`${d.name}::`)).map((x) => x.id));
    const q = sched.buildQueue(cards.filter((c) => ids.has(c.deckId)), d, revs.filter((r) => ids.has(r.deckId)));
    out.set(d.id, { ...sched.counts(q), total: cards.filter((c) => c.deckId === d.id).length });
  }
  return out;
}

// ---- Router ---------------------------------------------------------------------
const routes = {
  '': home, study, test, browse, edit, add, stats, options, sync: syncView, import: importView, notetypes,
};
let cleanup = null;
async function route() {
  if (cleanup) { cleanup(); cleanup = null; }
  const [name, arg] = location.hash.replace(/^#\/?/, '').split('/');
  const fn = routes[name] || home;
  try {
    await fn(arg && decodeURIComponent(arg));
  } catch (e) {
    console.error(e);
    view().innerHTML = `<p class="error">Something went wrong: ${esc(e.message)}</p><p><a href="#/">Back to decks</a></p>`;
  }
  window.scrollTo(0, 0);
}
const go = (h) => { if (location.hash === h) route(); else location.hash = h; };

// ---- Home -------------------------------------------------------------------------
async function home() {
  const startedAt = location.hash;
  const onHome = () => { const r = location.hash.replace(/^#\/?/, '').split('/')[0]; return !r || !(r in routes); };
  if (!onHome()) return; // e.g. a library import finished after you moved to another page
  const decks = (await db.all('decks')).sort((a, b) => a.name.localeCompare(b.name));
  const counts = await deckCounts();
  const badge = await syncBadge();
  if (location.hash !== startedAt) return; // you navigated away while this was loading
  const installed = new Set(decks.map((d) => d.libraryId).filter(Boolean));
  view().innerHTML = `
    <div class="toolbar">
      <button class="primary" id="new-deck">+ New deck</button>
      <a class="btn" href="#/import">Import</a>
      <a class="btn" href="#/browse/all">Browse</a>
      <a class="btn" href="#/stats/all">Stats</a>
      <a class="btn" href="#/notetypes">Note types</a>
    </div>
    ${decks.length ? `
    <table class="decks">
      <thead><tr><th>Deck</th><th class="n" title="New">New</th><th class="n" title="Learning">Learn</th><th class="n" title="Due for review">Due</th><th></th></tr></thead>
      <tbody>${decks.map((d) => {
        const c = counts.get(d.id) || {};
        return `<tr data-id="${d.id}">
          <td style="padding-left:${0.5 + depth(d.name) * 1.25}rem"><a class="deck-name" href="#/study/${d.id}">${esc(leaf(d.name))}</a>
            ${d.desc ? `<div class="deck-desc">${esc(stripHtml(d.desc)).slice(0, 140)}</div>` : ''}</td>
          <td class="n new">${c.fresh || 0}</td><td class="n learn">${c.learn || 0}</td><td class="n due">${c.review || 0}</td>
          <td class="actions">
            <a class="btn small" href="#/study/${d.id}">Study</a>
            <a class="btn small" href="#/test/${d.id}">Test</a>
            <details class="menu"><summary class="btn small" aria-label="More actions">⋯</summary><div>
              <a href="#/add/${d.id}">Add cards</a><a href="#/browse/${d.id}">Browse</a><a href="#/stats/${d.id}">Stats</a><a href="#/options/${d.id}">Options &amp; export</a>
            </div></details>
          </td></tr>`;
      }).join('')}</tbody>
    </table>` : '<p class="empty-state">No decks yet. Add one from the library below, import an Anki file, or create your own.</p>'}

    <h2>Deck library</h2>
    <ul class="library">${LIBRARY.map((l) => `
      <li><div><strong>${esc(l.name)}</strong> ${l.builtin ? '<span class="badge">built-in</span>' : '<span class="badge online">online</span>'}
        <div class="deck-desc">${esc(l.about)} ${l.link ? `<a href="${l.link}" target="_blank" rel="noopener">source</a>` : ''}</div></div>
        <button class="small lib-add" data-lib="${l.id}" ${installed.has(l.id) ? 'disabled' : ''}>${installed.has(l.id) ? 'Added' : 'Add'}</button></li>`).join('')}
    </ul>
    <p class="notice">Your decks and progress are stored in this browser (IndexedDB). ${badge}</p>`;

  $('#new-deck').onclick = async () => {
    const name = prompt('Deck name (use :: for subdecks, e.g. Maths::Probability)');
    if (!name?.trim()) return;
    const d = { id: db.newId(), name: name.trim(), desc: '', conf: {}, created: Date.now(), mod: Date.now() };
    await db.put('decks', d);
    go(`#/add/${d.id}`);
  };
  for (const b of $$('.lib-add')) b.onclick = () => addFromLibrary(b.dataset.lib, b);
}

async function syncBadge() {
  const s = await sync.getState();
  return s.enabled
    ? `Cloud sync is <strong>on</strong>${s.last ? ` (last ${new Date(s.last).toLocaleString()})` : ''} — <a href="#/sync">manage</a>.`
    : `Want it on other devices? <a href="#/sync">Turn on cloud sync</a> (optional, end-to-end encrypted).`;
}

async function addFromLibrary(id, btn) {
  const l = LIBRARY.find((x) => x.id === id);
  if (btn) { btn.disabled = true; btn.textContent = 'Adding…'; }
  try {
    const r = await fmt.importUrl(new URL(l.url, location.href).href, { source: l.link || l.url, onProgress: (m) => btn && (btn.textContent = m) });
    for (const d of r.decks) await db.put('decks', { ...d, libraryId: id });
    toast(`Added “${l.name}”: ${r.added} notes, ${r.cards} cards.`);
    if (btn) home(); // no-op if you have navigated away (home checks)
    return r;
  } catch (e) {
    toast(e.message, 'error');
    if (btn) { btn.disabled = false; btn.textContent = 'Add'; }
    throw e;
  }
}

// ---- Import ----------------------------------------------------------------------
async function importView() {
  view().innerHTML = `
    <p><a href="#/">← Decks</a></p>
    <h2>Import a deck</h2>
    <div class="drop-zone" id="drop">
      <p>Drop an Anki file here, or <button class="link" id="browse-files">browse files</button></p>
      <p class="hint">.apkg / .colpkg (AnkiWeb shared decks, Anki desktop exports) · CrowdAnki deck.json or .zip · CSV / TSV / Anki .txt</p>
      <input type="file" id="file-input" accept=".apkg,.colpkg,.json,.zip,.csv,.tsv,.txt" multiple hidden>
    </div>
    <h3>From a link</h3>
    <form id="url-form" class="row">
      <input id="url-input" type="url" placeholder="https://github.com/user/repo/blob/main/deck.apkg" required>
      <button class="primary">Import</button>
    </form>
    <p class="hint">Works with GitHub (file links, raw links, or a CrowdAnki repo’s front page) and any site that allows cross-origin downloads.
      <strong>AnkiWeb</strong> doesn’t, so for <a href="https://ankiweb.net/shared/decks" target="_blank" rel="noopener">AnkiWeb shared decks</a> download the .apkg and drop it above.</p>
    <div id="import-status" class="status"></div>
    <h3>Notes</h3>
    <ul class="hint bullets">
      <li>Re-importing a deck updates notes it already has (matched by Anki’s note id), so you can pull in fixes without losing progress.</li>
      <li>Scheduling from Anki exports that include it is kept; shared decks arrive as new cards.</li>
      <li>Images and audio are imported. Add-on-specific features and card JavaScript are not supported (scripts are stripped for safety).</li>
    </ul>`;
  const status = $('#import-status');
  const run = async (fn) => {
    status.className = 'status'; status.textContent = 'Working…';
    try {
      const r = await fn((m) => { status.textContent = m; });
      status.className = 'status ok';
      status.innerHTML = `Imported ${r.added} new notes${r.updated ? `, updated ${r.updated}` : ''} (${r.cards} new cards${r.media ? `, ${r.media} media files` : ''}) into ${r.decks.map((d) => `<a href="#/study/${d.id}">${esc(d.name)}</a>`).join(', ') || 'existing decks'}.`;
    } catch (e) {
      console.error(e);
      status.className = 'status error'; status.textContent = e.message;
    }
  };
  const files = async (list) => { for (const f of list) await run((onProgress) => fmt.importFile(f, { onProgress, source: f.name })); };
  const drop = $('#drop'), input = $('#file-input');
  $('#browse-files').onclick = () => input.click();
  input.onchange = async () => { const list = [...input.files]; input.value = ''; await files(list); };
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('drag-over'); };
  drop.ondragleave = () => drop.classList.remove('drag-over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('drag-over'); files([...e.dataTransfer.files]); };
  $('#url-form').onsubmit = (e) => { e.preventDefault(); run((onProgress) => fmt.importUrl($('#url-input').value, { onProgress })); };
}

// ---- Study -------------------------------------------------------------------------
async function study(deckId) {
  const { deck, ids } = await deckTree(+deckId);
  if (!deck) return go('#/');
  const c = sched.conf(deck);
  const idSet = new Set(ids);
  let cards = (await db.all('cards')).filter((k) => idSet.has(k.deckId));
  let revs = (await todayRevlog()).filter((r) => idSet.has(r.deckId));
  const notes = new Map((await db.all('notes')).filter((n) => idSet.has(n.deckId) || cards.some((k) => k.noteId === n.id)).map((n) => [n.id, n]));
  const nts = new Map((await db.all('notetypes')).map((n) => [n.id, n]));
  const deckNames = new Map((await db.all('decks')).map((d) => [d.id, d.name]));
  let extraNew = 0;
  const undo = [];
  let current = null, shownAt = 0, revealed = false;

  view().innerHTML = `
    <div class="study-head">
      <a href="#/">← Decks</a>
      <strong>${esc(deck.name)}</strong>
      <span class="counts"><span class="new" id="c-new"></span> · <span class="learn" id="c-learn"></span> · <span class="due" id="c-due"></span></span>
    </div>
    <div id="card-host" class="card-host"></div>
    <div id="controls" class="controls"></div>
    <p class="hint keys">Space: show answer / Good · 1–4: Again, Hard, Good, Easy · E: edit · Z: undo</p>`;
  const host = $('#card-host'), controls = $('#controls');

  const queue = () => {
    const q = sched.buildQueue(cards, { ...deck, conf: { ...c, newPerDay: c.newPerDay + extraNew } }, revs);
    const n = sched.counts(q);
    $('#c-new').textContent = n.fresh; $('#c-learn').textContent = n.learn; $('#c-due').textContent = n.review;
    $('#c-new').title = 'New'; $('#c-learn').title = 'Learning'; $('#c-due').title = 'Review';
    return q;
  };

  const show = async () => {
    revealed = false;
    const q = queue();
    current = sched.nextCard(q);
    if (!current) return finished(q);
    const note = notes.get(current.noteId), nt = nts.get(note?.ntId);
    if (!note || !nt) { cards = cards.filter((k) => k !== current); return show(); }
    const r = renderCard(nt, note, current, deckNames.get(current.deckId));
    await mount(host, r.q, r.css);
    $('.type-answer', host.shadowRoot)?.focus();
    controls.innerHTML = `<button class="primary big" id="reveal">Show answer</button>`;
    $('#reveal').onclick = reveal;
    shownAt = Date.now();
  };

  const reveal = async () => {
    if (!current || revealed) return;
    revealed = true;
    const note = notes.get(current.noteId), nt = nts.get(note.ntId);
    const typed = $('.type-answer', host.shadowRoot)?.value;
    const r = renderCard(nt, note, current, deckNames.get(current.deckId));
    const card = await mount(host, r.a, r.css);
    showTyped(card, typed);
    card.querySelector('#answer')?.scrollIntoView({ block: 'nearest' });
    const labels = ['Again', 'Hard', 'Good', 'Easy'];
    controls.innerHTML = labels.map((l, i) => `<button class="ease e${i + 1}" data-ease="${i + 1}"><span class="ivl">${sched.previewLabel(current, i + 1, c)}</span>${l}</button>`).join('');
    for (const b of $$('.ease', controls)) b.onclick = () => answer(+b.dataset.ease);
  };

  const answer = async (ease) => {
    if (!current || !revealed) return;
    const now = Date.now();
    const before = current;
    const after = sched.answer(before, ease, c, now);
    const log = {
      id: now, cardId: before.id, deckId: before.deckId, ease,
      ivl: after.type === sched.REVIEW ? after.ivl : -Math.round((after.due - now) / 1000),
      lastIvl: before.type === sched.REVIEW ? before.ivl : 0, factor: after.ease || 0,
      time: Math.min(60_000, now - shownAt), type: before.type === sched.NEW ? sched.NEW : before.type === sched.REVIEW ? sched.REVIEW : before.type,
    };
    await db.tx(['cards', 'revlog'], 'readwrite', (s) => { s.cards.put(after); s.revlog.put(log); });
    cards = cards.map((k) => (k.id === before.id ? after : k));
    revs.push(log);
    undo.push({ before, log });
    sync.scheduleSync(syncToast);
    show();
  };

  const doUndo = async () => {
    const u = undo.pop();
    if (!u) return toast('Nothing to undo');
    await db.tx(['cards', 'revlog'], 'readwrite', (s) => { s.cards.put(u.before); s.revlog.delete(u.log.id); });
    cards = cards.map((k) => (k.id === u.before.id ? u.before : k));
    revs = revs.filter((r) => r.id !== u.log.id);
    toast('Undid last answer');
    show();
  };

  const finished = (q) => {
    const nextLearn = q.learn[0];
    const tomorrow = cards.filter((k) => k.type === sched.REVIEW && k.due < sched.dayEnd() + DAY).length;
    const newLeft = cards.filter((k) => k.type === sched.NEW && !k.suspended).length;
    host.shadowRoot && (host.shadowRoot.innerHTML = '');
    host.innerHTML = '';
    controls.innerHTML = `
      <div class="done">
        <h3>Congratulations! You’ve finished this deck for now.</h3>
        ${nextLearn ? `<p>${q.learn.length} learning card(s) come back in ${sched.fmtIvl(nextLearn.due - Date.now())}.</p>` : ''}
        <p>${tomorrow} review(s) due by tomorrow · ${newLeft} new card(s) not yet seen.</p>
        <div class="row center">
          ${newLeft ? '<button id="more-new">Learn 10 more new cards</button>' : ''}
          <a class="btn" href="#/test/${deck.id}">Test yourself</a>
          <a class="btn" href="#/">Back to decks</a>
        </div>
      </div>`;
    $('#more-new') && ($('#more-new').onclick = () => { extraNew += 10; show(); });
  };

  const onKey = (e) => {
    if (e.target.closest?.('input, textarea') || e.composedPath?.()[0]?.classList?.contains('type-answer')) {
      if (e.key === 'Enter') { e.preventDefault(); reveal(); }
      return;
    }
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); revealed ? answer(3) : reveal(); }
    else if (/^[1-4]$/.test(e.key) && revealed) answer(+e.key);
    else if (e.key === 'z' || e.key === 'Z') doUndo();
    else if ((e.key === 'e' || e.key === 'E') && current) go(`#/edit/${current.noteId}`);
  };
  document.addEventListener('keydown', onKey);
  cleanup = () => document.removeEventListener('keydown', onKey);
  show();
}

function syncToast(err) {
  if (err) toast(`Cloud sync: ${err.message}`, 'error');
}

// ---- Test (quiz mode: doesn't touch the schedule) --------------------------------
async function test(deckId) {
  const { deck, ids } = await deckTree(+deckId);
  if (!deck) return go('#/');
  const idSet = new Set(ids);
  const cards = (await db.all('cards')).filter((k) => idSet.has(k.deckId) && !k.suspended);
  const notes = new Map((await db.all('notes')).map((n) => [n.id, n]));
  const nts = new Map((await db.all('notetypes')).map((n) => [n.id, n]));
  const deckNames = new Map((await db.all('decks')).map((d) => [d.id, d.name]));
  const pools = {
    all: cards,
    seen: cards.filter((k) => k.type !== sched.NEW),
    weak: cards.filter((k) => k.lapses > 0 || (k.ease && k.ease < 2300) || k.type === sched.RELEARN),
    new: cards.filter((k) => k.type === sched.NEW),
    due: cards.filter((k) => k.type !== sched.NEW && k.due < sched.dayEnd()),
  };
  const params = new URLSearchParams(location.hash.split('?')[1] || '');

  const setup = () => {
    cleanup?.(); cleanup = null;
    view().innerHTML = `
      <p><a href="#/">← Decks</a></p>
      <h2>Test: ${esc(deck.name)}</h2>
      <p class="hint">A quick self-test. It doesn’t change your study schedule; at the end you can send missed cards back for review.</p>
      <form id="test-form" class="test-setup">
        <label>Cards from
          <select id="pool">
            <option value="all">All cards (${pools.all.length})</option>
            <option value="seen">Cards I’ve studied (${pools.seen.length})</option>
            <option value="due">Due today (${pools.due.length})</option>
            <option value="weak">Weak spots — lapsed or hard (${pools.weak.length})</option>
            <option value="new">Unseen cards (${pools.new.length})</option>
          </select></label>
        <label>How many
          <select id="howmany"><option>10</option><option selected>20</option><option>50</option><option value="0">All</option></select></label>
        <button class="primary">Start test</button>
      </form>
      <div id="history"></div>`;
    $('#test-form').onsubmit = (e) => {
      e.preventDefault();
      const pool = pools[$('#pool').value].slice();
      for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
      const n = +$('#howmany').value || pool.length;
      if (!pool.length) return toast('No cards in that selection');
      run(pool.slice(0, n));
    };
    showHistory();
  };

  const showHistory = async () => {
    const hist = (await db.getMeta('tests', [])).filter((t) => idSet.has(t.deckId)).slice(-10).reverse();
    if (!hist.length) return;
    $('#history').innerHTML = `<h3>Recent tests</h3><table class="simple"><tr><th>When</th><th>Score</th></tr>${hist.map((t) => `<tr><td>${new Date(t.at).toLocaleString()}</td><td>${t.right}/${t.total} (${Math.round((100 * t.right) / t.total)}%)</td></tr>`).join('')}</table>`;
  };

  const run = (list) => {
    let i = 0, revealed = false;
    const results = [];
    view().innerHTML = `
      <div class="study-head"><a href="#/test/${deck.id}" id="quit">← End test</a><strong>Test: ${esc(deck.name)}</strong><span id="t-progress"></span></div>
      <div class="progress"><div id="t-bar"></div></div>
      <div id="card-host" class="card-host"></div>
      <div id="controls" class="controls"></div>
      <p class="hint keys">Space: show answer · 1 or ←: missed · 2 or →: got it</p>`;
    const host = $('#card-host'), controls = $('#controls');
    $('#quit').onclick = (e) => { e.preventDefault(); finish(); };
    const render = (k) => {
      const note = notes.get(k.noteId), nt = nts.get(note.ntId);
      return renderCard(nt, note, k, deckNames.get(k.deckId));
    };
    const show = async () => {
      if (i >= list.length) return finish();
      revealed = false;
      $('#t-progress').textContent = `${i + 1} / ${list.length}`;
      $('#t-bar').style.width = `${(100 * i) / list.length}%`;
      const r = render(list[i]);
      await mount(host, r.q, r.css);
      controls.innerHTML = '<button class="primary big" id="reveal">Show answer</button>';
      $('#reveal').onclick = reveal;
    };
    const reveal = async () => {
      if (revealed) return;
      revealed = true;
      const typed = $('.type-answer', host.shadowRoot)?.value;
      const r = render(list[i]);
      showTyped(await mount(host, r.a, r.css), typed);
      controls.innerHTML = '<button class="ease e1" id="miss">✗ Missed it</button><button class="ease e3" id="got">✓ Got it</button>';
      $('#miss').onclick = () => mark(false);
      $('#got').onclick = () => mark(true);
    };
    const mark = (ok) => { if (!revealed) return; results.push({ card: list[i], ok }); i++; show(); };
    const finish = async () => {
      cleanup?.(); cleanup = null;
      const right = results.filter((r) => r.ok).length;
      const missed = results.filter((r) => !r.ok).map((r) => r.card);
      if (results.length) {
        const hist = await db.getMeta('tests', []);
        hist.push({ deckId: deck.id, at: Date.now(), right, total: results.length });
        await db.setMeta('tests', hist.slice(-200));
      }
      const pct = results.length ? Math.round((100 * right) / results.length) : 0;
      view().innerHTML = `
        <p><a href="#/">← Decks</a></p>
        <h2>Test results: ${esc(deck.name)}</h2>
        <p class="score"><strong id="t-score">${right} / ${results.length}</strong> correct (${pct}%)</p>
        ${missed.length ? `<h3>Missed</h3><ol class="missed">${missed.map((k) => `<li>${esc(stripHtml(render(k).q)).slice(0, 160)}</li>`).join('')}</ol>` : results.length ? '<p>Perfect score.</p>' : ''}
        <div class="row">
          ${missed.length ? '<button class="primary" id="retry">Retry missed</button><button id="requeue">Send missed cards back for review today</button>' : ''}
          <button id="again">New test</button>
        </div>`;
      $('#again').onclick = setup;
      if (missed.length) {
        $('#retry').onclick = () => run(missed.slice());
        $('#requeue').onclick = async () => {
          const now = Date.now();
          const upd = missed.filter((k) => k.type === sched.REVIEW).map((k) => ({ ...k, due: now, mod: now }));
          await db.putMany('cards', upd);
          toast(`${upd.length} review card(s) are due again now${upd.length < missed.length ? ' (unseen and learning cards are already in the queue)' : ''}.`);
          $('#requeue').disabled = true;
        };
      }
    };
    const onKey = (e) => {
      if (e.composedPath?.()[0]?.classList?.contains('type-answer')) { if (e.key === 'Enter') { e.preventDefault(); reveal(); } return; }
      if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); reveal(); }
      else if (revealed && (e.key === '1' || e.key === 'ArrowLeft')) mark(false);
      else if (revealed && (e.key === '2' || e.key === 'ArrowRight')) mark(true);
    };
    document.addEventListener('keydown', onKey);
    cleanup = () => document.removeEventListener('keydown', onKey);
    show();
  };
  setup();
  if (params.get('n')) { $('#howmany').value = params.get('n'); }
}

// ---- Browse ------------------------------------------------------------------------
async function browse(deckArg) {
  const decks = (await db.all('decks')).sort((a, b) => a.name.localeCompare(b.name));
  const nts = new Map((await db.all('notetypes')).map((n) => [n.id, n]));
  const allNotes = await db.all('notes');
  const allCards = await db.all('cards');
  const cardsByNote = new Map();
  for (const c of allCards) { if (!cardsByNote.has(c.noteId)) cardsByNote.set(c.noteId, []); cardsByNote.get(c.noteId).push(c); }
  let deckSel = deckArg || 'all';
  let limit = 300;
  const selected = new Set();

  view().innerHTML = `
    <p><a href="#/">← Decks</a></p>
    <div class="row browse-bar">
      <select id="b-deck"><option value="all">All decks</option>${decks.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}</select>
      <input id="b-q" type="search" placeholder="Search text, tag:name, is:new, is:due, is:suspended">
      <a class="btn primary" id="b-add" href="#/add/${deckArg && deckArg !== 'all' ? deckArg : decks[0]?.id || ''}">+ Add</a>
    </div>
    <div class="row bulk" id="bulk" hidden>
      <span id="b-count"></span>
      <select id="b-move"><option value="">Move to deck…</option>${decks.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}</select>
      <button class="small" id="b-suspend">Suspend / unsuspend</button>
      <button class="small danger" id="b-delete">Delete</button>
    </div>
    <table class="notes"><thead><tr><th><input type="checkbox" id="b-all" aria-label="Select all"></th><th>Sort field</th><th>Type</th><th>Deck</th><th>Due</th><th>Tags</th></tr></thead><tbody id="b-rows"></tbody></table>
    <p id="b-more"></p>`;
  $('#b-deck').value = deckSel;
  const deckName = new Map(decks.map((d) => [d.id, d.name]));

  const filtered = () => {
    const q = $('#b-q').value.trim().toLowerCase();
    const terms = q.split(/\s+/).filter(Boolean);
    let ids = null;
    if (deckSel !== 'all') { const d = decks.find((x) => x.id === +deckSel); ids = new Set(decks.filter((x) => x.id === d.id || x.name.startsWith(`${d.name}::`)).map((x) => x.id)); }
    const end = sched.dayEnd();
    return allNotes.filter((n) => {
      if (ids && !ids.has(n.deckId)) return false;
      const cs = cardsByNote.get(n.id) || [];
      return terms.every((t) => {
        if (t.startsWith('tag:')) { const re = new RegExp(`^${t.slice(4).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}(::.*)?$`); return (n.tags || []).some((x) => re.test(x.toLowerCase())); }
        if (t === 'is:new') return cs.some((c) => c.type === sched.NEW);
        if (t === 'is:due') return cs.some((c) => c.type !== sched.NEW && c.due < end);
        if (t === 'is:suspended') return cs.some((c) => c.suspended);
        if (t === 'is:review') return cs.some((c) => c.type === sched.REVIEW);
        return stripHtml(n.fields.join(' ')).toLowerCase().includes(t) || (n.tags || []).join(' ').toLowerCase().includes(t);
      });
    });
  };
  const draw = () => {
    const list = filtered();
    $('#b-rows').innerHTML = list.slice(0, limit).map((n) => {
      const cs = cardsByNote.get(n.id) || [];
      const due = cs.filter((c) => c.type !== sched.NEW).map((c) => c.due).sort((a, b) => a - b)[0];
      const susp = cs.length && cs.every((c) => c.suspended);
      return `<tr data-id="${n.id}" class="${susp ? 'suspended' : ''}">
        <td><input type="checkbox" class="b-sel" ${selected.has(n.id) ? 'checked' : ''}></td>
        <td><a href="#/edit/${n.id}">${esc(stripHtml(n.fields[0] || '').slice(0, 90)) || '<em>(empty)</em>'}</a></td>
        <td>${esc(nts.get(n.ntId)?.name || '?')}${cs.length > 1 ? ` <span class="meta">×${cs.length}</span>` : ''}</td>
        <td class="meta">${esc(deckName.get(n.deckId) || '')}</td>
        <td class="meta">${susp ? 'suspended' : due ? new Date(due).toLocaleDateString() : 'new'}</td>
        <td class="meta">${esc((n.tags || []).join(' '))}</td></tr>`;
    }).join('') || '<tr><td colspan="6" class="empty-state">No notes match.</td></tr>';
    $('#b-more').innerHTML = list.length > limit ? `<button id="more">Show more (${list.length - limit} hidden)</button>` : `<span class="meta">${list.length} note(s)</span>`;
    $('#more') && ($('#more').onclick = () => { limit += 500; draw(); });
    for (const cb of $$('.b-sel')) cb.onchange = () => { const id = +cb.closest('tr').dataset.id; cb.checked ? selected.add(id) : selected.delete(id); bulkBar(); };
  };
  const bulkBar = () => { $('#bulk').hidden = !selected.size; $('#b-count').textContent = `${selected.size} selected`; };
  $('#b-deck').onchange = () => { deckSel = $('#b-deck').value; selected.clear(); bulkBar(); draw(); };
  $('#b-q').oninput = () => { limit = 300; draw(); };
  $('#b-all').onchange = () => { const on = $('#b-all').checked; for (const n of filtered().slice(0, limit)) on ? selected.add(n.id) : selected.delete(n.id); bulkBar(); draw(); };
  $('#b-move').onchange = async () => {
    const to = +$('#b-move').value; if (!to) return;
    const now = Date.now();
    await db.putMany('notes', allNotes.filter((n) => selected.has(n.id)).map((n) => Object.assign(n, { deckId: to, mod: now })));
    await db.putMany('cards', allCards.filter((c) => selected.has(c.noteId)).map((c) => Object.assign(c, { deckId: to, mod: now })));
    toast(`Moved ${selected.size} note(s)`); selected.clear(); bulkBar(); $('#b-move').value = ''; draw();
  };
  $('#b-suspend').onclick = async () => {
    const cs = allCards.filter((c) => selected.has(c.noteId));
    const to = !cs.every((c) => c.suspended);
    const now = Date.now();
    await db.putMany('cards', cs.map((c) => Object.assign(c, { suspended: to, mod: now })));
    toast(`${to ? 'Suspended' : 'Unsuspended'} ${cs.length} card(s)`); draw();
  };
  $('#b-delete').onclick = async () => {
    if (!confirm(`Delete ${selected.size} note(s) and their cards? This can’t be undone.`)) return;
    const cs = allCards.filter((c) => selected.has(c.noteId)).map((c) => c.id);
    await db.del('cards', cs); await db.del('notes', [...selected]);
    toast(`Deleted ${selected.size} note(s)`);
    browse(deckSel);
  };
  draw();
}

// ---- Add / Edit --------------------------------------------------------------------
async function add(deckId) { return editor({ deckId: +deckId }); }
async function edit(noteId) {
  const note = await db.get('notes', +noteId);
  if (!note) return go('#/');
  return editor({ note });
}

async function editor({ note, deckId }) {
  await fmt.ensureStock();
  const decks = (await db.all('decks')).sort((a, b) => a.name.localeCompare(b.name));
  const nts = (await db.all('notetypes')).sort((a, b) => a.id - b.id);
  if (!decks.length) { toast('Create a deck first'); return go('#/'); }
  const isNew = !note;
  const lastNt = await db.getMeta('lastNt', 1);
  let nt = note ? nts.find((n) => n.id === note.ntId) : nts.find((n) => n.id === lastNt) || nts[0];
  let fields = note ? note.fields.slice() : nt.fields.map(() => '');
  const deckOf = note ? note.deckId : (decks.find((d) => d.id === deckId) || decks[0]).id;
  let previewSide = 'q', previewOrd = 0;

  view().innerHTML = `
    <p><a href="javascript:history.back()">← Back</a></p>
    <h2>${isNew ? 'Add notes' : 'Edit note'}</h2>
    <div class="row">
      <label>Type <select id="e-nt" ${isNew ? '' : 'disabled'}>${nts.map((n) => `<option value="${n.id}">${esc(n.name)}</option>`).join('')}</select></label>
      <label>Deck <select id="e-deck">${decks.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}</select></label>
    </div>
    <div id="e-fields"></div>
    <label class="block">Tags <input id="e-tags" placeholder="space separated" value="${esc((note?.tags || []).join(' '))}"></label>
    <div class="row">
      <button class="primary" id="e-save">${isNew ? 'Add' : 'Save'}</button>
      ${isNew ? '' : '<button class="danger" id="e-del">Delete note</button>'}
      <span class="hint">Ctrl+Enter to ${isNew ? 'add' : 'save'} · fields accept HTML · math: \\( … \\) or \\[ … \\] · cloze: {{c1::answer::hint}}</span>
    </div>
    <h3>Preview <span class="row inline" id="e-pv-tabs"></span></h3>
    <div id="e-preview" class="card-host preview"></div>`;
  $('#e-nt').value = nt.id; $('#e-deck').value = deckOf;

  const drawFields = () => {
    $('#e-fields').innerHTML = nt.fields.map((f, i) => `
      <label class="block">${esc(f)}
        <textarea data-i="${i}" rows="${i === 0 ? 3 : 2}">${esc(fields[i] || '')}</textarea></label>`).join('')
      + (nt.kind === 'cloze' ? '<p class="hint"><button class="small" id="e-cloze" type="button">Wrap selection in {{c#::…}}</button> (Ctrl+Shift+C)</p>' : '');
    for (const ta of $$('#e-fields textarea')) ta.oninput = () => { fields[+ta.dataset.i] = ta.value; preview(); };
    $('#e-cloze') && ($('#e-cloze').onclick = () => clozeWrap($('#e-fields textarea')));
  };
  const clozeWrap = (ta) => {
    const all = fields.join(' ');
    const n = Math.max(0, ...[...all.matchAll(/\{\{c(\d+)::/g)].map((m) => +m[1])) + 1;
    const { selectionStart: a, selectionEnd: b, value } = ta;
    ta.value = `${value.slice(0, a)}{{c${n}::${value.slice(a, b)}}}${value.slice(b)}`;
    ta.dispatchEvent(new Event('input'));
    ta.focus();
  };
  const preview = async () => {
    const tmp = { fields, tags: $('#e-tags').value.split(/\s+/).filter(Boolean) };
    const ords = cardOrds(nt, tmp);
    if (!ords.includes(previewOrd)) previewOrd = ords[0] ?? 0;
    $('#e-pv-tabs').innerHTML = (ords.length ? ords : [0]).map((o) => `<button class="small ${o === previewOrd ? 'active' : ''}" data-o="${o}" type="button">${esc(nt.kind === 'cloze' ? `Cloze ${o + 1}` : nt.templates[o]?.name || 'Card')}</button>`).join('')
      + `<button class="small" id="e-flip" type="button">${previewSide === 'q' ? 'Show back' : 'Show front'}</button>`;
    for (const b of $$('#e-pv-tabs [data-o]')) b.onclick = () => { previewOrd = +b.dataset.o; preview(); };
    $('#e-flip').onclick = () => { previewSide = previewSide === 'q' ? 'a' : 'q'; preview(); };
    if (!ords.length) { const h = $('#e-preview'); (h.shadowRoot || h.attachShadow({ mode: 'open' })).innerHTML = '<p style="color:#9ca3af;text-align:center">This note would make no cards yet.</p>'; return; }
    const r = renderCard(nt, tmp, { ord: previewOrd }, decks.find((d) => d.id === +$('#e-deck').value)?.name);
    await mount($('#e-preview'), previewSide === 'q' ? r.q : r.a, r.css);
  };
  $('#e-nt').onchange = () => {
    const next = nts.find((n) => n.id === +$('#e-nt').value);
    fields = next.fields.map((_, i) => fields[i] || '');
    nt = next; db.setMeta('lastNt', nt.id); drawFields(); preview();
  };
  $('#e-tags').oninput = preview;

  const save = async () => {
    const now = Date.now();
    const tags = $('#e-tags').value.split(/\s+/).filter(Boolean);
    const did = +$('#e-deck').value;
    const n = note ? { ...note, fields: fields.slice(), tags, deckId: did, mod: now }
      : { id: db.newId(), guid: db.newGuid(), ntId: nt.id, deckId: did, fields: fields.slice(), tags, mod: now };
    const ords = cardOrds(nt, n);
    if (!ords.length) return toast(nt.kind === 'cloze' ? 'Add at least one {{c1::…}} deletion.' : 'The first field is empty — this note would make no cards.', 'error');
    const existing = note ? await db.byIndex('cards', 'noteId', note.id) : [];
    const have = new Map(existing.map((c) => [c.ord, c]));
    const maxDue = Math.max(0, ...(await db.all('cards')).filter((c) => c.type === sched.NEW).map((c) => c.due)) + 1;
    const put = ords.filter((o) => !have.has(o)).map((o, i) => ({ id: db.newId(), noteId: n.id, deckId: did, ord: o, type: sched.NEW, due: maxDue + i, ivl: 0, ease: 0, reps: 0, lapses: 0, step: 0, mod: now }));
    for (const c of existing) if (c.deckId !== did && ords.includes(c.ord)) put.push({ ...c, deckId: did, mod: now });
    const gone = existing.filter((c) => !ords.includes(c.ord) && c.type === sched.NEW).map((c) => c.id);
    await db.put('notes', n);
    await db.putMany('cards', put);
    if (gone.length) await db.del('cards', gone);
    sync.scheduleSync(syncToast, 10_000);
    if (isNew) {
      toast(`Added (${ords.length} card${ords.length > 1 ? 's' : ''})`);
      fields = nt.fields.map(() => ''); drawFields(); preview();
      $('#e-fields textarea')?.focus();
    } else {
      note = n; toast('Saved');
    }
  };
  $('#e-save').onclick = save;
  $('#e-del') && ($('#e-del').onclick = async () => {
    if (!confirm('Delete this note and its cards?')) return;
    await db.del('cards', (await db.byIndex('cards', 'noteId', note.id)).map((c) => c.id));
    await db.del('notes', note.id);
    toast('Deleted'); go(`#/browse/${note.deckId}`);
  });
  const onKey = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); save(); }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'C' || e.key === 'c') && nt.kind === 'cloze' && e.target.tagName === 'TEXTAREA') { e.preventDefault(); clozeWrap(e.target); }
  };
  document.addEventListener('keydown', onKey);
  cleanup = () => document.removeEventListener('keydown', onKey);
  drawFields(); preview();
  $('#e-fields textarea')?.focus();
}

// ---- Note types -------------------------------------------------------------------
async function notetypes(id) {
  await fmt.ensureStock();
  const nts = (await db.all('notetypes')).sort((a, b) => a.id - b.id);
  const notes = await db.all('notes');
  const nt = nts.find((n) => n.id === +id);
  if (!nt) {
    view().innerHTML = `<p><a href="#/">← Decks</a></p><h2>Note types</h2>
      <p class="hint">A note type defines the fields of a note and the card templates made from it (same as Anki).</p>
      <ul class="rows">${nts.map((n) => `<li><a href="#/notetypes/${n.id}">${esc(n.name)}</a> <span class="meta">${n.kind === 'cloze' ? 'cloze' : `${n.templates.length} card type(s)`} · ${notes.filter((x) => x.ntId === n.id).length} notes</span></li>`).join('')}</ul>`;
    return;
  }
  const used = notes.filter((x) => x.ntId === nt.id).length;
  view().innerHTML = `<p><a href="#/notetypes">← Note types</a></p>
    <h2>${esc(nt.name)}</h2>
    <label class="block">Name <input id="n-name" value="${esc(nt.name)}"></label>
    <label class="block">Fields (one per line, in order — renaming keeps the content in each position)
      <textarea id="n-fields" rows="${nt.fields.length + 1}">${esc(nt.fields.join('\n'))}</textarea></label>
    ${nt.templates.map((t, i) => `
      <fieldset><legend>${nt.kind === 'cloze' ? 'Cloze template' : `Card type ${i + 1}: <input class="n-tname" data-i="${i}" value="${esc(t.name)}">`}</legend>
        <label class="block">Front template<textarea class="mono n-q" data-i="${i}" rows="4">${esc(t.qfmt)}</textarea></label>
        <label class="block">Back template<textarea class="mono n-a" data-i="${i}" rows="4">${esc(t.afmt)}</textarea></label>
      </fieldset>`).join('')}
    <label class="block">Styling (CSS)<textarea id="n-css" class="mono" rows="5">${esc(nt.css)}</textarea></label>
    <div class="row">
      <button class="primary" id="n-save">Save</button>
      ${nt.kind === 'normal' ? '<button id="n-addt">Add card type</button>' : ''}
      <button id="n-clone">Clone</button>
      ${used ? `<span class="hint">Used by ${used} note(s). New card types create cards on next save of each note.</span>` : '<button class="danger" id="n-del">Delete</button>'}
    </div>`;
  const collect = () => ({
    ...nt, name: $('#n-name').value.trim() || nt.name, css: $('#n-css').value, mod: Date.now(),
    fields: $('#n-fields').value.split('\n').map((s) => s.trim()).filter(Boolean),
    templates: nt.templates.map((t, i) => ({ name: $(`.n-tname[data-i="${i}"]`)?.value || t.name, qfmt: $(`.n-q[data-i="${i}"]`).value, afmt: $(`.n-a[data-i="${i}"]`).value })),
  });
  $('#n-save').onclick = async () => {
    const next = collect();
    if (!next.fields.length) return toast('A note type needs at least one field', 'error');
    await db.put('notetypes', next); toast('Saved'); notetypes(nt.id);
  };
  $('#n-addt') && ($('#n-addt').onclick = async () => {
    const next = collect();
    next.templates.push({ name: `Card ${next.templates.length + 1}`, qfmt: `{{${next.fields[1] || next.fields[0]}}}`, afmt: `{{FrontSide}}\n\n<hr id=answer>\n\n{{${next.fields[0]}}}` });
    await db.put('notetypes', next); notetypes(nt.id);
  });
  $('#n-clone').onclick = async () => { const c = { ...collect(), id: db.newId(), name: `${nt.name} copy` }; await db.put('notetypes', c); go(`#/notetypes/${c.id}`); };
  $('#n-del') && ($('#n-del').onclick = async () => { await db.del('notetypes', nt.id); go('#/notetypes'); });
}

// ---- Deck options & export ----------------------------------------------------------
async function options(deckId) {
  const deck = await db.get('decks', +deckId);
  if (!deck) return go('#/');
  const c = sched.conf(deck);
  const { ids } = await deckTree(deck.id);
  view().innerHTML = `
    <p><a href="#/">← Decks</a></p>
    <h2>${esc(deck.name)}</h2>
    <label class="block">Name <input id="o-name" value="${esc(deck.name)}"></label>
    <label class="block">Description <textarea id="o-desc" rows="2">${esc(deck.desc || '')}</textarea></label>
    ${deck.source ? `<p class="hint">Imported from ${/^https?:/.test(deck.source) ? `<a href="${esc(deck.source)}" target="_blank" rel="noopener">${esc(deck.source)}</a>` : esc(deck.source)}</p>` : ''}
    <h3>Daily limits & steps</h3>
    <div class="grid2">
      <label>New cards / day <input id="o-new" type="number" min="0" value="${c.newPerDay}"></label>
      <label>Reviews / day <input id="o-rev" type="number" min="0" value="${c.revPerDay}"></label>
      <label>Learning steps (minutes) <input id="o-ls" value="${c.learnSteps.join(' ')}"></label>
      <label>Relearning steps (minutes) <input id="o-rs" value="${c.relearnSteps.join(' ')}"></label>
      <label>Graduating interval (days) <input id="o-gi" type="number" min="1" value="${c.graduatingIvl}"></label>
      <label>Easy interval (days) <input id="o-ei" type="number" min="1" value="${c.easyIvl}"></label>
    </div>
    <div class="row"><button class="primary" id="o-save">Save</button></div>
    <h2>Export</h2>
    <p class="hint">.apkg files open in Anki desktop, AnkiDroid, AnkiMobile and can be shared on AnkiWeb.${ids.length > 1 ? ' Subdecks are included.' : ''}</p>
    <div class="row">
      <button id="x-apkg">Download .apkg</button>
      <button id="x-apkg-p">Download .apkg with my progress</button>
      <button id="x-txt">Download as text (.txt)</button>
    </div>
    <h2>Danger zone</h2>
    <div class="row">
      <button id="o-reset">Reset progress (make all cards new)</button>
      <button class="danger" id="o-delete">Delete deck</button>
    </div>`;
  const steps = (s) => s.split(/[\s,]+/).map(Number).filter((x) => x > 0);
  $('#o-save').onclick = async () => {
    const next = {
      ...deck, name: $('#o-name').value.trim() || deck.name, desc: $('#o-desc').value, mod: Date.now(),
      conf: { ...deck.conf, newPerDay: +$('#o-new').value, revPerDay: +$('#o-rev').value, learnSteps: steps($('#o-ls').value), relearnSteps: steps($('#o-rs').value), graduatingIvl: +$('#o-gi').value || 1, easyIvl: +$('#o-ei').value || 4 },
    };
    // Renaming a parent renames its subdecks too.
    if (next.name !== deck.name) {
      const kids = (await db.all('decks')).filter((d) => d.name.startsWith(`${deck.name}::`));
      await db.putMany('decks', kids.map((d) => ({ ...d, name: next.name + d.name.slice(deck.name.length), mod: Date.now() })));
    }
    await db.put('decks', next); toast('Saved');
  };
  const exp = async (btn, fn, name) => {
    const label = btn.textContent; btn.disabled = true; btn.textContent = 'Building…';
    try { download(await fn(), name); } catch (e) { toast(e.message, 'error'); } finally { btn.disabled = false; btn.textContent = label; }
  };
  $('#x-apkg').onclick = (e) => exp(e.target, () => fmt.exportApkg(ids), `${safeName(deck.name)}.apkg`);
  $('#x-apkg-p').onclick = (e) => exp(e.target, () => fmt.exportApkg(ids, { withProgress: true }), `${safeName(deck.name)} (with progress).apkg`);
  $('#x-txt').onclick = (e) => exp(e.target, () => fmt.exportText(ids), `${safeName(deck.name)}.txt`);
  $('#o-reset').onclick = async () => {
    if (!confirm('Reset all cards in this deck to new? Review history is kept.')) return;
    const now = Date.now();
    const cs = (await db.all('cards')).filter((k) => ids.includes(k.deckId));
    await db.putMany('cards', cs.map((k, i) => ({ ...k, type: sched.NEW, due: i, ivl: 0, ease: 0, reps: 0, lapses: 0, step: 0, mod: now })));
    toast('Progress reset');
  };
  $('#o-delete').onclick = async () => {
    if (!confirm(`Delete “${deck.name}”${ids.length > 1 ? ' and its subdecks' : ''} with all notes and progress? This can’t be undone.`)) return;
    for (const id of ids) await db.deleteDeck(id);
    toast('Deck deleted'); go('#/');
  };
}

// ---- Stats ------------------------------------------------------------------------
function bars(data, { label, color = '#2563eb', unit = '', empty = 'Nothing yet.' }) {
  if (!data.some((d) => d.v)) return `<figure class="chart"><figcaption>${label}</figcaption><p class="empty-state">${empty}</p></figure>`;
  const max = Math.max(1, ...data.map((d) => d.v));
  const w = 100 / data.length;
  return `<figure class="chart"><figcaption>${label}</figcaption>
    <svg viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label="${esc(label)}">
      ${data.map((d, i) => `<rect x="${i * w + w * 0.12}" y="${40 - (38 * d.v) / max}" width="${w * 0.76}" height="${(38 * d.v) / max}" fill="${color}" rx="0.4"><title>${esc(d.k)}: ${d.v}${unit}</title></rect>`).join('')}
    </svg>
    <div class="axis"><span>${esc(data[0]?.k || '')}</span><span>max ${max}${unit}</span><span>${esc(data[data.length - 1]?.k || '')}</span></div></figure>`;
}

async function stats(deckArg) {
  const decks = await db.all('decks');
  let ids, title;
  if (!deckArg || deckArg === 'all') { ids = decks.map((d) => d.id); title = 'All decks'; }
  else { const t = await deckTree(+deckArg); ids = t.ids; title = t.deck?.name || 'Deck'; }
  const idSet = new Set(ids);
  const cards = (await db.all('cards')).filter((c) => idSet.has(c.deckId));
  const revs = (await db.all('revlog')).filter((r) => idSet.has(r.deckId));
  const now = Date.now(), start = sched.dayStart(now);
  const today = revs.filter((r) => r.id >= start);
  const month = revs.filter((r) => r.id >= start - 29 * DAY);
  const reviewAnswers = month.filter((r) => r.type === sched.REVIEW);
  const retention = reviewAnswers.length ? Math.round((100 * reviewAnswers.filter((r) => r.ease > 1).length) / reviewAnswers.length) : null;
  const k = {
    total: cards.length, fresh: cards.filter((c) => c.type === sched.NEW).length,
    learning: cards.filter((c) => c.type === sched.LEARN || c.type === sched.RELEARN).length,
    young: cards.filter((c) => c.type === sched.REVIEW && c.ivl < 21).length,
    mature: cards.filter((c) => c.type === sched.REVIEW && c.ivl >= 21).length,
    suspended: cards.filter((c) => c.suspended).length,
  };
  const day = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const forecast = Array.from({ length: 30 }, (_, i) => ({
    k: i === 0 ? 'today' : day(start + i * DAY),
    v: cards.filter((c) => c.type !== sched.NEW && !c.suspended && (i === 0 ? c.due < start + DAY : c.due >= start + i * DAY && c.due < start + (i + 1) * DAY)).length,
  }));
  const history = Array.from({ length: 30 }, (_, i) => {
    const s = start - (29 - i) * DAY;
    return { k: i === 29 ? 'today' : day(s), v: revs.filter((r) => r.id >= s && r.id < s + DAY).length };
  });
  let streak = 0;
  for (let s = start; revs.some((r) => r.id >= s && r.id < s + DAY); s -= DAY) streak++;
  const tests = (await db.getMeta('tests', [])).filter((t) => idSet.has(t.deckId));
  const deckName = new Map(decks.map((d) => [d.id, d.name]));
  view().innerHTML = `
    <p><a href="#/">← Decks</a></p>
    <h2>Stats: ${esc(title)}</h2>
    <div class="tiles">
      <div class="tile"><span class="v">${today.length}</span><span class="l">answers today (${Math.round(today.reduce((s, r) => s + r.time, 0) / 60000)} min)</span></div>
      <div class="tile"><span class="v">${retention == null ? '—' : `${retention}%`}</span><span class="l">review retention, 30 days</span></div>
      <div class="tile"><span class="v">${streak}</span><span class="l">day streak</span></div>
      <div class="tile"><span class="v">${forecast[0].v}</span><span class="l">due today</span></div>
    </div>
    <h3>Cards</h3>
    <table class="simple"><tr><th>Total</th><th>New</th><th>Learning</th><th>Young (&lt;21d)</th><th>Mature</th><th>Suspended</th></tr>
      <tr><td>${k.total}</td><td>${k.fresh}</td><td>${k.learning}</td><td>${k.young}</td><td>${k.mature}</td><td>${k.suspended}</td></tr></table>
    ${bars(forecast, { label: 'Reviews due, next 30 days', empty: 'No reviews scheduled yet — study some new cards first.' })}
    ${bars(history, { label: 'Answers per day, last 30 days', color: '#16a34a', empty: 'No answers in the last 30 days.' })}
    <h3>Test results</h3>
    ${tests.length ? `<table class="simple"><tr><th>When</th><th>Deck</th><th>Score</th></tr>${tests.slice(-15).reverse().map((t) => `<tr><td>${new Date(t.at).toLocaleString()}</td><td>${esc(deckName.get(t.deckId) || '')}</td><td>${t.right}/${t.total} (${Math.round((100 * t.right) / t.total)}%)</td></tr>`).join('')}</table>` : '<p class="empty-state">No tests taken yet.</p>'}`;
}

// ---- Sync settings ----------------------------------------------------------------
async function syncView() {
  const s = await sync.getState();
  view().innerHTML = `
    <p><a href="#/">← Decks</a></p>
    <h2>Cloud sync <span class="badge">optional</span></h2>
    <p>By default everything stays in this browser. Turn on cloud sync to back up your progress and use it on other devices.</p>
    <ul class="hint bullets">
      <li><strong>End-to-end encrypted.</strong> Your sync code is the key; the server (Cloudflare KV on wisefowl.org’s free tier) only stores ciphertext and can’t read your cards.</li>
      <li>Syncs decks, notes, scheduling and review history. <strong>Images and audio aren’t synced</strong> — re-import media-heavy decks on each device (progress still lines up).</li>
      <li>Anyone with your code can read and overwrite your data. Keep it like a password. Lose it and the cloud copy is unrecoverable (your local data is unaffected).</li>
    </ul>
    ${s.enabled ? `
      <div class="sync-box">
        <p>Sync is <strong>on</strong>. Your sync code:</p>
        <p><code id="s-code" class="code">${esc(s.code)}</code> <button class="small" id="s-copy">Copy</button></p>
        <p class="hint">${s.last ? `Last synced ${new Date(s.last).toLocaleString()}.` : 'Not synced yet.'} Syncs automatically a minute after you study or edit.</p>
        <div class="row"><button class="primary" id="s-now">Sync now</button><button id="s-off">Turn off on this device</button><button class="danger" id="s-wipe">Delete cloud copy</button></div>
      </div>` : `
      <div class="sync-box">
        <div class="row"><button class="primary" id="s-on">Turn on with a new code</button></div>
        <form id="s-join" class="row"><input id="s-code-in" placeholder="Or enter a code from another device" autocomplete="off"><button>Use this code</button></form>
      </div>`}
    <div id="s-status" class="status"></div>`;
  const runSync = async () => {
    const status = $('#s-status');
    status.className = 'status'; status.textContent = 'Syncing…';
    try {
      const r = await sync.syncNow();
      status.className = 'status ok'; status.textContent = `Synced (${r.records} records, version ${r.version}).`;
      const last = $('.sync-box .hint'); if (last) last.textContent = `Last synced ${new Date().toLocaleString()}. Syncs automatically a minute after you study or edit.`;
    } catch (e) { const status = $('#s-status'); status.className = 'status error'; status.textContent = e.message; }
  };
  if (s.enabled) {
    $('#s-copy').onclick = () => navigator.clipboard.writeText(s.code).then(() => toast('Copied'));
    $('#s-now').onclick = runSync;
    $('#s-off').onclick = async () => { await sync.disable(); syncView(); };
    $('#s-wipe').onclick = async () => {
      if (!confirm('Delete the cloud copy? Other devices using this code will stop syncing. Local data stays.')) return;
      try { await sync.wipe(); await sync.disable(); toast('Cloud copy deleted'); syncView(); } catch (e) { toast(e.message, 'error'); }
    };
  } else {
    $('#s-on').onclick = async () => { await sync.enable(); await syncView(); runSync(); };
    $('#s-join').onsubmit = async (e) => {
      e.preventDefault();
      const code = $('#s-code-in').value.trim();
      if (sync.normalizeCode(code).length < 20) return toast('That code looks too short', 'error');
      await sync.enable(code); await syncView(); runSync();
    };
  }
}

// ---- Boot ----------------------------------------------------------------------------
async function seed() {
  if (await db.getMeta('seeded', false)) return;
  await db.setMeta('seeded', true);
  await fmt.ensureStock();
  for (const l of LIBRARY.filter((x) => x.builtin)) {
    try { await addFromLibrary(l.id); } catch (e) { console.warn('seed failed', l.id, e); }
  }
}

export async function boot() {
  await seed();
  window.addEventListener('hashchange', route);
  await route();
  const s = await sync.getState();
  if (s.enabled) sync.syncNow().catch((e) => console.warn('sync', e));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') sync.scheduleSync(null, 0); });
}
