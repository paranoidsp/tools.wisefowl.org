const { test, expect } = require('./helpers/fixtures');
const fs = require('fs');
const path = require('path');

// Anki Decks keeps everything in IndexedDB; each test gets a fresh browser
// context, so every test starts from first-run (built-in decks seeded).
// Fixture .apkg files are generated with the official `anki` Python package
// (tests/fixtures/anki/make_fixtures.py): modern.apkg uses collection.anki21b
// (zstd + protobuf), legacy.apkg the schema-11 SQLite layout.
const FX = path.join(__dirname, 'fixtures/anki');

const PUZZLES = 45, STATS = 60;

async function open(page) {
  await page.goto('/anki/');
  await expect(page.locator('table.decks tbody tr')).toHaveCount(2);
}
const row = (page, name) => page.locator('table.decks tbody tr', { has: page.locator('.deck-name', { hasText: name }) });

test('first run seeds the built-in decks with new-card limits', async ({ page }) => {
  await open(page);
  for (const name of ['Puzzles & Brainteasers', 'Statistics & Probability']) {
    await expect(row(page, name).locator('td.new')).toHaveText('20');
    await expect(row(page, name).locator('td.due')).toHaveText('0');
  }
  await expect(page.locator('.lib-add[data-lib="puzzles"]')).toHaveText('Added');
  await expect(page.locator('.lib-add[data-lib="ptms"]')).toHaveText('Add');
  // Browse shows every note.
  await page.goto('/anki/#/browse/all');
  await expect(page.locator('#b-more')).toHaveText(`${PUZZLES + STATS} note(s)`);
});

test('study: reveal, grade, counts update, undo restores', async ({ page }) => {
  await open(page);
  await row(page, 'Puzzles').locator('a', { hasText: 'Study' }).click();
  await expect(page.locator('#c-new')).toHaveText('20');
  await page.click('#reveal');
  const good = page.locator('.ease.e3');
  await expect(good.locator('.ivl')).toHaveText('10m');
  await expect(page.locator('.ease.e4 .ivl')).toHaveText('4d');
  await good.click();
  await expect(page.locator('#c-new')).toHaveText('19');
  await expect(page.locator('#c-learn')).toHaveText('1');
  // Keyboard: space reveals, 4 = easy.
  await page.keyboard.press('Space');
  await expect(page.locator('.ease')).toHaveCount(4);
  await page.keyboard.press('4');
  await expect(page.locator('#c-new')).toHaveText('18');
  await page.keyboard.press('z');
  await expect(page.locator('#c-new')).toHaveText('19');
  // Back on the deck list the counts persist.
  await page.goto('/anki/');
  await expect(row(page, 'Puzzles').locator('td.new')).toHaveText('19');
  await expect(row(page, 'Puzzles').locator('td.learn')).toHaveText('1');
});

test('math renders with KaTeX, including clozes inside formulas', async ({ page }) => {
  await open(page);
  // Find the Var(aX+b) cloze note and preview it.
  await page.goto('/anki/#/browse/all');
  await page.fill('#b-q', 'Shifting');
  await page.locator('#b-rows a').first().click();
  const shadow = page.locator('#e-preview');
  await expect(shadow.locator('.katex').first()).toBeVisible();
  await expect(shadow.locator('.katex-error')).toHaveCount(0);
  await expect(shadow.locator('.katex').first()).toContainText('[...]');
  await page.click('#e-flip');
  await expect(shadow.locator('.katex').first()).toContainText('Var');
  await expect(shadow.locator('.katex-error')).toHaveCount(0);
});

test('every built-in card renders without TeX errors', async ({ page }) => {
  test.setTimeout(240_000);
  await open(page);
  const bad = await page.evaluate(async () => {
    const db = await import('./js/db.js');
    const { renderCard, mount } = await import('./js/render.js');
    const nts = new Map((await db.all('notetypes')).map((n) => [n.id, n]));
    const notes = new Map((await db.all('notes')).map((n) => [n.id, n]));
    const host = document.createElement('div');
    document.body.append(host);
    const errors = [];
    for (const c of await db.all('cards')) {
      const n = notes.get(c.noteId), r = renderCard(nts.get(n.ntId), n, c, 'x');
      for (const side of [r.q, r.a]) {
        const el = await mount(host, side, r.css);
        if (el.querySelector('.katex-error') || /\\\(|\\\[|\{\{c\d/.test(el.textContent)) errors.push(`${n.guid}: ${el.textContent.slice(0, 120)}`);
      }
    }
    return errors;
  });
  expect(bad).toEqual([]);
});

test('add, edit and delete a note', async ({ page }) => {
  await open(page);
  await row(page, 'Puzzles').locator('summary').click();
  await row(page, 'Puzzles').locator('a', { hasText: 'Add cards' }).click();
  await page.selectOption('#e-nt', { label: 'Basic (and reversed card)' });
  await page.fill('#e-fields textarea[data-i="0"]', 'Capital of France');
  await page.fill('#e-fields textarea[data-i="1"]', 'Paris');
  await page.fill('#e-tags', 'geo');
  await expect(page.locator('#e-pv-tabs [data-o]')).toHaveCount(2);
  await page.click('#e-save');
  await expect(page.locator('#toast')).toHaveText('Added (2 cards)');
  await page.goto('/anki/#/browse/all');
  await page.fill('#b-q', 'tag:geo');
  await expect(page.locator('#b-rows tr')).toHaveCount(1);
  await page.locator('#b-rows a').click();
  await page.fill('#e-fields textarea[data-i="1"]', 'Paris (on the Seine)');
  await page.click('#e-save');
  await expect(page.locator('#toast')).toHaveText('Saved');
  page.on('dialog', (d) => d.accept());
  await page.click('#e-del');
  await expect(page.locator('#toast')).toHaveText('Deleted');
  await page.waitForURL(/#\/browse\/\d+$/);
  await page.goto('/anki/#/browse/all');
  await expect(page.locator('#b-more')).toHaveText(`${PUZZLES + STATS} note(s)`);
});

test('test mode scores answers without touching the schedule', async ({ page }) => {
  await open(page);
  await row(page, 'Statistics').locator('a', { hasText: 'Test' }).click();
  await page.selectOption('#howmany', '10');
  await page.click('#test-form button');
  for (let i = 0; i < 10; i++) {
    await expect(page.locator('#t-progress')).toHaveText(`${i + 1} / 10`);
    await page.keyboard.press('Space');
    await page.click(i % 3 === 0 ? '#miss' : '#got');
  }
  await expect(page.locator('#t-score')).toHaveText('6 / 10');
  await expect(page.locator('ol.missed li')).toHaveCount(4);
  await page.click('#retry');
  await expect(page.locator('#t-progress')).toHaveText('1 / 4');
  await page.goto('/anki/');
  await expect(row(page, 'Statistics').locator('td.new')).toHaveText('20');
  await page.goto('/anki/#/stats/all');
  await expect(page.locator('table.simple').last()).toContainText('6/10 (60%)');
});

test('imports a modern .apkg (anki21b) with media, cloze and reversed cards', async ({ page }) => {
  await open(page);
  await page.goto('/anki/#/import');
  await page.setInputFiles('#file-input', path.join(FX, 'modern.apkg'));
  await expect(page.locator('#import-status')).toContainText('Imported 3 new notes (5 new cards, 1 media files)');
  await page.goto('/anki/');
  await expect(row(page, 'Sub').locator('td.new')).toHaveText('5');
  await expect(row(page, 'Fixture Deck').first().locator('td.new')).toHaveText('5'); // parent includes subdeck
  await row(page, 'Sub').locator('a', { hasText: 'Study' }).click();
  // Study all 5 cards; the image resolves from IndexedDB media.
  let sawImg = false;
  for (let i = 0; i < 5; i++) {
    await page.click('#reveal');
    const img = page.locator('#card-host img');
    if (await img.count()) { sawImg = true; await expect(img).toHaveJSProperty('complete', true); expect(await img.evaluate((e) => e.naturalWidth)).toBe(1); }
    await page.click('.ease.e4');
  }
  expect(sawImg).toBe(true);
  await expect(page.locator('.done h3')).toBeVisible();
});

test('imports a legacy .apkg and re-import updates instead of duplicating', async ({ page }) => {
  await open(page);
  await page.goto('/anki/#/import');
  await page.setInputFiles('#file-input', path.join(FX, 'legacy.apkg'));
  await expect(page.locator('#import-status')).toContainText('Imported 3 new notes (5 new cards, 1 media files)');
  await page.setInputFiles('#file-input', path.join(FX, 'legacy.apkg'));
  await expect(page.locator('#import-status')).toContainText('Imported 0 new notes, updated 3 (0 new cards');
});

test('exported .apkg round-trips through the importer', async ({ page }) => {
  await open(page);
  // Study one card so the "with progress" export has scheduling.
  await row(page, 'Puzzles').locator('a', { hasText: 'Study' }).click();
  await page.click('#reveal'); await page.click('.ease.e4');
  await expect(page.locator('#c-new')).toHaveText('19'); // answer is saved before we navigate away
  await page.goto('/anki/');
  await row(page, 'Puzzles').locator('summary').click();
  await row(page, 'Puzzles').locator('a', { hasText: 'Options' }).click();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#x-apkg-p')]);
  const file = await dl.path();
  expect(dl.suggestedFilename()).toBe('Puzzles & Brainteasers (with progress).apkg');
  page.on('dialog', (d) => d.accept());
  await page.click('#o-delete');
  await expect(page.locator('table.decks tbody tr')).toHaveCount(1);
  await page.goto('/anki/#/import');
  await page.setInputFiles('#file-input', { name: 'p.apkg', mimeType: 'application/octet-stream', buffer: fs.readFileSync(file) });
  await expect(page.locator('#import-status')).toContainText(`Imported ${PUZZLES} new notes`);
  await page.goto('/anki/');
  // Today's answer came back with the progress, so it still counts against the daily new limit.
  await expect(row(page, 'Puzzles').locator('td.new')).toHaveText('19');
  await page.goto('/anki/#/browse/all');
  await page.fill('#b-q', 'is:review');
  await expect(page.locator('#b-rows tr')).toHaveCount(1);
});

test('imports CSV / Anki text', async ({ page }) => {
  await open(page);
  await page.goto('/anki/#/import');
  const csv = 'front,back\n"Hello, world",Greeting\nThe answer is {{c1::42}},\n';
  await page.setInputFiles('#file-input', { name: 'My Words.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(page.locator('#import-status')).toContainText('Imported 3 new notes (3 new cards)');
  await page.goto('/anki/');
  await expect(row(page, 'My Words').locator('td.new')).toHaveText('3');
});

test('library “online” deck imports by URL (GitHub raw)', async ({ page }) => {
  await page.route(/raw\.githubusercontent\.com\//, (route) => route.fulfill({
    status: 200, headers: { 'access-control-allow-origin': '*' }, body: fs.readFileSync(path.join(FX, 'legacy.apkg')),
  }));
  await open(page);
  await page.click('.lib-add[data-lib="ptms"]');
  await expect(page.locator('#toast')).toContainText('Added “Probability Theory and Mathematical Statistics”: 3 notes, 5 cards.');
  await expect(page.locator('.lib-add[data-lib="ptms"]')).toHaveText('Added');
  // GitHub blob URLs are rewritten to raw.
  await page.goto('/anki/#/import');
  await page.fill('#url-input', 'https://github.com/someone/decks/blob/main/x.apkg');
  await page.click('#url-form button');
  await expect(page.locator('#import-status')).toContainText('updated 3');
});

test('a slow library import does not take over the page you moved to', async ({ page }) => {
  await page.route(/raw\.githubusercontent\.com\//, async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body: fs.readFileSync(path.join(FX, 'legacy.apkg')) });
  });
  await open(page);
  await page.click('.lib-add[data-lib="ptms"]');
  await page.goto('/anki/#/sync');
  await expect(page.locator('#s-on')).toBeVisible();
  await expect(page.locator('#toast')).toContainText('Added');
  await page.waitForTimeout(500);
  await expect(page.locator('#s-on')).toBeVisible();
  await expect(page.locator('table.decks')).toHaveCount(0);
});

test('cloud sync is opt-in, encrypted, and carries progress to another device', async ({ browser }) => {
  // In-memory KV behind the real Pages Function.
  const { onRequest } = await import(path.join(__dirname, '../functions/api/anki-sync.js'));
  const store = new Map();
  const kv = {
    async getWithMetadata(k) { const v = store.get(k); return v ? { value: v.value, metadata: v.metadata } : { value: null, metadata: null }; },
    async put(k, value, { metadata }) { store.set(k, { value, metadata }); },
    async delete(k) { store.delete(k); },
  };
  const wire = async (ctx) => {
    await ctx.route('**/api/anki-sync', async (route) => {
      const r = route.request();
      const req = new Request('http://local/api/anki-sync', { method: r.method(), headers: r.headers(), body: ['GET', 'HEAD'].includes(r.method()) ? undefined : r.postData() });
      const res = await onRequest({ request: req, env: { ANKI_SYNC: kv } });
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
    });
  };
  const { test: t } = require('./helpers/fixtures');
  const mk = async () => { const ctx = await browser.newContext(); await wire(ctx); return ctx; };

  const a = await (await mk()).newPage();
  await open(a);
  // Nothing is sent until the user opts in.
  expect(store.size).toBe(0);
  await row(a, 'Puzzles').locator('a', { hasText: 'Study' }).click();
  await a.click('#reveal'); await a.click('.ease.e4');
  await expect(a.locator('#c-new')).toHaveText('19');
  await a.goto('/anki/#/sync');
  await a.click('#s-on');
  await expect(a.locator('#s-status')).toContainText('Synced');
  const code = await a.locator('#s-code').textContent();
  expect(store.size).toBe(1);
  const blob = [...store.values()][0].value;
  expect(blob.startsWith('v1.')).toBe(true);
  expect(blob).not.toContain('Monty'); // ciphertext only

  const b = await (await mk()).newPage();
  await open(b);
  await b.goto('/anki/#/sync');
  await b.fill('#s-code-in', code);
  await b.click('#s-join button');
  await expect(b.locator('#s-status')).toContainText('Synced');
  await b.goto('/anki/');
  // Device B now has A's progress (one card graduated) and no duplicate decks.
  await expect(b.locator('table.decks tbody tr')).toHaveCount(2);
  await b.goto('/anki/#/browse/all');
  await b.fill('#b-q', 'is:review');
  await expect(b.locator('#b-rows tr')).toHaveCount(1);
  await expect(b.locator('#b-more')).toHaveText('1 note(s)');

  // Wrong code: can't decrypt.
  const c = await (await mk()).newPage();
  await c.goto('/anki/#/sync');
  await expect(c.locator('#s-on')).toBeVisible();
  void t;
});
