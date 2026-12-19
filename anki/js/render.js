// Anki card templates → HTML.
//
// Supports the template language Anki decks use: {{Field}}, {{#Field}}…{{/Field}},
// {{^Field}}…{{/Field}}, {{FrontSide}}, {{Tags}}, {{Deck}}, {{Card}}, and the
// filters cloze:, text:, hint:, type: (others pass through). Math uses Anki's
// MathJax delimiters \( … \) and \[ … \] (rendered with KaTeX); [sound:x] and
// <img src="x"> resolve to media stored with the deck.

import * as db from './db.js';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const stripHtml = (s) => {
  const d = document.createElement('div');
  d.innerHTML = String(s).replace(/<br\s*\/?>/gi, ' ');
  return (d.textContent || '').replace(/\s+/g, ' ').trim();
};

const CLOZE_RE = /\{\{c(\d+)::([\s\S]*?)(?:::([\s\S]*?))?\}\}/g;

export function clozeNumbers(text) {
  const out = new Set();
  for (const m of String(text).matchAll(CLOZE_RE)) out.add(+m[1]);
  return [...out].sort((a, b) => a - b);
}

// Is `offset` inside a \( … \) or \[ … \] span of `s`?
function inMath(s, offset) {
  const before = s.slice(0, offset);
  const open = (before.match(/\\\(|\\\[/g) || []).length;
  const close = (before.match(/\\\)|\\\]/g) || []).length;
  return open > close;
}

function renderCloze(text, n, back) {
  const src = String(text);
  return src.replace(CLOZE_RE, (_, num, body, hint, offset) => {
    if (+num !== n) return body;
    if (inMath(src, offset)) {
      // Cloze inside a formula (Anki supports this): stay valid TeX.
      if (back) return `\\textcolor{#2563eb}{${body}}`;
      return `\\textcolor{#2563eb}{\\text{[${hint ? hint.replace(/[{}\\]/g, '') : '...'}]}}`;
    }
    if (back) return `<span class="cloze">${body}</span>`;
    return `<span class="cloze">[${hint ? esc(hint) : '...'}]</span>`;
  });
}

function applyFilters(filters, value, ctx) {
  // Anki applies filters right to left: {{text:cloze:F}} = text(cloze(F)).
  for (const f of filters.slice().reverse()) {
    if (f === 'cloze') value = renderCloze(value, ctx.clozeOrd, ctx.back);
    else if (f === 'text') value = esc(stripHtml(value));
    else if (f === 'hint') value = value ? `<details class="hint"><summary>Show hint</summary>${value}</details>` : '';
    else if (f === 'type') {
      const want = stripHtml(value);
      value = ctx.back
        ? `<div class="typed" data-want="${esc(want)}"></div>`
        : `<input class="type-answer" autocomplete="off" spellcheck="false" placeholder="Type your answer">`;
    } else if (f.startsWith('tts') || f === 'tts-voices') value = '';
    // furigana:, kana:, kanji: and unknown filters fall through unchanged.
  }
  return value;
}

// Render a template string against a field map.
export function renderTemplate(tpl, fields, ctx) {
  const has = (name) => {
    const v = fields[name];
    return v != null && stripHtml(v).length > 0 || /<img|\[sound:/i.test(v || '');
  };
  // Sections, innermost first so nesting works.
  let out = tpl;
  const SECTION = /\{\{([#^])\s*([^}]+?)\s*\}\}((?:(?!\{\{[#^])[\s\S])*?)\{\{\/\s*\2\s*\}\}/;
  for (let guard = 0; guard < 200 && SECTION.test(out); guard++) {
    out = out.replace(SECTION, (_, kind, name, body) => {
      const cond = name === 'FrontSide' ? true : has(name.split(':').pop());
      return (kind === '#' ? cond : !cond) ? body : '';
    });
  }
  return out.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, expr) => {
    if (expr === 'FrontSide') return ctx.frontSide || '';
    const parts = expr.split(':');
    const name = parts.pop().trim();
    let value;
    if (name === 'Tags') value = esc((ctx.tags || []).join(' '));
    else if (name === 'Deck') value = esc(ctx.deck || '');
    else if (name === 'Subdeck') value = esc((ctx.deck || '').split('::').pop());
    else if (name === 'Card') value = esc(ctx.cardName || '');
    else if (name === 'Type') value = esc(ctx.typeName || '');
    else if (name in fields) value = fields[name] ?? '';
    else return `<span class="missing">{unknown field ${esc(name)}}</span>`;
    return applyFilters(parts.map((p) => p.trim()), value, ctx);
  });
}

export function fieldMap(nt, note) {
  return Object.fromEntries(nt.fields.map((f, i) => [f, note.fields[i] ?? '']));
}

// Which card ordinals a note produces. Cloze: one per cloze number (ord = n-1).
export function cardOrds(nt, note) {
  const fm = fieldMap(nt, note);
  if (nt.kind === 'cloze') {
    const t = nt.templates[0] || { qfmt: '' };
    const names = [...t.qfmt.matchAll(/\{\{[^}]*cloze:([^}]+)\}\}/g)].map((m) => m[1].trim());
    const nums = new Set();
    for (const n of names.length ? names : nt.fields) for (const k of clozeNumbers(fm[n] || '')) nums.add(k);
    return [...nums].map((k) => k - 1);
  }
  const empty = Object.fromEntries(nt.fields.map((f) => [f, '']));
  const ords = [];
  nt.templates.forEach((t, i) => {
    const a = stripHtml(renderTemplate(t.qfmt, fm, { clozeOrd: 1 }));
    const b = stripHtml(renderTemplate(t.qfmt, empty, { clozeOrd: 1 }));
    if (a && a !== b) ords.push(i);
  });
  return ords;
}

export function renderCard(nt, note, card, deckName) {
  const fm = fieldMap(nt, note);
  const t = nt.kind === 'cloze' ? nt.templates[0] : nt.templates[card.ord] || nt.templates[0];
  const ctx = { clozeOrd: card.ord + 1, tags: note.tags, deck: deckName, cardName: t.name, typeName: nt.name };
  const q = renderTemplate(t.qfmt, fm, { ...ctx, back: false });
  const a = renderTemplate(t.afmt, fm, { ...ctx, back: true, frontSide: q.replace(/<input class="type-answer"[^>]*>/g, '') });
  return { q, a, css: nt.css || '' };
}

// ---- Sanitizing --------------------------------------------------------------
// Imported decks come from the internet; strip anything that could run script in
// this origin (which holds your decks and sync key).
const DROP = new Set(['SCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'BASE', 'FORM']);
export function sanitize(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const walk = (node) => {
    for (const el of [...node.children]) {
      if (DROP.has(el.tagName)) { el.remove(); continue; }
      for (const a of [...el.attributes]) {
        const v = a.value.trim().toLowerCase();
        if (a.name.startsWith('on') || ((a.name === 'href' || a.name === 'src' || a.name === 'xlink:href' || a.name === 'action') && (v.startsWith('javascript:') || v.startsWith('data:text/html')))) {
          el.removeAttribute(a.name);
        }
      }
      if (el.tagName === 'A') { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer'); }
      walk(el.content || el);
    }
  };
  walk(tpl.content);
  return tpl.innerHTML;
}

// ---- Mounting ----------------------------------------------------------------
const KATEX = 'https://cdn.jsdelivr.net/npm/katex@0.16.22/dist';
let katexP;
function loadKatex() {
  if (katexP) return katexP;
  const s = (src) => new Promise((res, rej) => { const e = document.createElement('script'); e.src = src; e.onload = res; e.onerror = rej; document.head.append(e); });
  katexP = s(`${KATEX}/katex.min.js`).then(() => s(`${KATEX}/contrib/auto-render.min.js`)).catch((e) => { katexP = null; throw e; });
  return katexP;
}

const BASE_CSS = `
:host { display: block; }
.card { font-family: system-ui, -apple-system, sans-serif; font-size: 1.25rem; line-height: 1.5; text-align: center; color: #1a1a1a; padding: 1.5rem 1rem; overflow-wrap: anywhere; }
.card img { max-width: 100%; height: auto; }
.cloze { font-weight: 600; color: #2563eb; }
hr#answer, hr { border: 0; border-top: 1px solid #e5e7eb; margin: 1.25rem 0; }
.hint summary { cursor: pointer; color: #2563eb; font-size: 0.9rem; }
.type-answer { font: inherit; font-size: 1rem; padding: 0.4rem 0.6rem; border: 1px solid #d1d5db; border-radius: 5px; width: min(24rem, 100%); }
.typed { font-family: ui-monospace, monospace; font-size: 1rem; }
.typed .ok { background: #dcfce7; } .typed .bad { background: #fee2e2; }
.missing { color: #dc2626; font-size: 0.8rem; }
table { margin: 0 auto; border-collapse: collapse; } td, th { border: 1px solid #e5e7eb; padding: 0.2rem 0.5rem; }
.small, small { font-size: 0.85rem; color: #6b7280; line-height: 1.45; display: inline-block; }
`;

function prepare(html) {
  return sanitize(String(html)
    .replace(/\[sound:([^\]]+)\]/g, (_, f) => `<audio controls preload="none" data-media="${esc(f)}"></audio>`)
    .replace(/\[\$\$\]([\s\S]*?)\[\/\$\$\]/g, '\\[$1\\]')
    .replace(/\[\$\]([\s\S]*?)\[\/\$\]/g, '\\($1\\)')
    .replace(/\[latex\]([\s\S]*?)\[\/latex\]/g, '\\[$1\\]'));
}

const urlCache = new Map();
async function mediaUrl(name) {
  const key = name;
  if (urlCache.has(key)) return urlCache.get(key);
  const rec = await db.get('media', key);
  const url = rec ? URL.createObjectURL(rec.blob) : null;
  urlCache.set(key, url);
  return url;
}

// Render `html` into `host` (a shadow root keeps deck CSS from leaking into the page).
export async function mount(host, html, css) {
  const root = host.shadowRoot || host.attachShadow({ mode: 'open' });
  root.innerHTML = `<link rel="stylesheet" href="${KATEX}/katex.min.css"><style>${BASE_CSS}\n${css.replace(/<\/style/gi, '')}</style><div class="card">${prepare(html)}</div>`;
  const card = root.querySelector('.card');
  for (const img of card.querySelectorAll('img[src]')) {
    const src = img.getAttribute('src');
    if (/^(https?:|data:|blob:)/i.test(src)) continue;
    const url = await mediaUrl(decodeURIComponent(src));
    if (url) img.src = url; else img.alt = img.alt || `[missing image: ${src}]`;
  }
  for (const au of card.querySelectorAll('audio[data-media]')) {
    const url = await mediaUrl(au.dataset.media);
    if (url) au.src = url; else au.replaceWith(document.createTextNode(`[missing audio: ${au.dataset.media}]`));
  }
  if (/\\\(|\\\[/.test(card.innerHTML)) {
    const { html: clean, macros } = extractMacros(card.innerHTML);
    if (clean !== card.innerHTML) card.innerHTML = clean;
    try {
      await loadKatex();
      window.renderMathInElement(card, {
        delimiters: [{ left: '\\[', right: '\\]', display: true }, { left: '\\(', right: '\\)', display: false }],
        throwOnError: false,
        macros,
      });
    } catch { /* offline: leave the TeX source visible */ }
  }
  return card;
}

// Shared decks often define MathJax macros on the card itself, e.g.
// \( \newcommand{\E}{\operatorname{E}} \). KaTeX would scope those to one
// formula (and refuses to redefine builtins), so lift every definition into a
// macros map and drop the math blocks that held nothing else.
export function extractMacros(html) {
  const macros = {};
  const CMD = /\\(newcommand|renewcommand|providecommand|DeclareMathOperator\*?)\s*/g;
  const group = (s, i) => {
    // s[i] === '{' → return [content, indexAfter]
    let depth = 0;
    for (let j = i; j < s.length; j++) {
      if (s[j] === '\\') { j++; continue; }
      if (s[j] === '{') depth++;
      else if (s[j] === '}' && --depth === 0) return [s.slice(i + 1, j), j + 1];
    }
    return null;
  };
  let out = '', last = 0, m;
  while ((m = CMD.exec(html))) {
    let i = m.index + m[0].length, name;
    if (html[i] === '{') { const g = group(html, i); if (!g) continue; [name, i] = g; }
    else { const n = /^\\[A-Za-z]+/.exec(html.slice(i)); if (!n) continue; name = n[0]; i += name.length; }
    while (html[i] === ' ') i++;
    while (html[i] === '[') { const e = html.indexOf(']', i); if (e < 0) break; i = e + 1; while (html[i] === ' ') i++; }
    if (html[i] !== '{') continue;
    const body = group(html, i);
    if (!body) continue;
    name = name.trim();
    macros[name] = m[1].startsWith('Declare') ? `\\operatorname{${body[0]}}` : body[0];
    out += html.slice(last, m.index);
    last = body[1];
    CMD.lastIndex = body[1];
  }
  out += html.slice(last);
  out = out.replace(/\\\((?:\s|<br\s*\/?>)*\\\)/g, '').replace(/\\\[(?:\s|<br\s*\/?>)*\\\]/g, '');
  return { html: out, macros };
}

// Compare a typed answer with the expected one, Anki-style.
export function showTyped(card, typed) {
  const box = card.querySelector('.typed');
  if (!box) return;
  const want = box.dataset.want || '';
  const got = typed || '';
  if (!got) { box.innerHTML = `<span>${esc(want)}</span>`; return; }
  if (got.trim().toLowerCase() === want.trim().toLowerCase()) { box.innerHTML = `<span class="ok">${esc(got)}</span>`; return; }
  box.innerHTML = `<span class="bad">${esc(got)}</span><br>↓<br><span class="ok">${esc(want)}</span>`;
}
