const { test, expect } = require('./helpers/fixtures');

// The quiz is self-contained except for the answer reveal, which embeds the song
// from youtube-nocookie.com. Stub that so the suite stays offline, and run with
// ?order=fixed so songs come in the order they are listed in the page.
test.beforeEach(async ({ page }) => {
  await page.route(/youtube-nocookie\.com|open\.spotify\.com/, route =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>stub</title>' }));
});

const open = page => page.goto('/melody-quiz.html?order=fixed');
const TOTAL = 31;

test('draws the first melody and hides the answer', async ({ page }) => {
  await open(page);
  await expect(page.locator('#progress')).toHaveText(`Song 1 of ${TOTAL}`);
  await expect(page.locator('#score')).toHaveText('0');
  await expect(page.locator('#roll')).toHaveAttribute('data-notes', '7');
  await expect(page.locator('#roll')).toHaveAttribute('data-barlines', 'hidden');
  await expect(page.locator('#reveal')).toBeHidden();
  // Nothing third-party loads before the reveal.
  await expect(page.locator('iframe')).toHaveCount(0);
});

test('a wrong guess keeps the question open', async ({ page }) => {
  await open(page);
  await page.fill('#guess-input', 'Bohemian Rhapsody');
  await page.press('#guess-input', 'Enter');
  await expect(page.locator('#feedback')).toContainText('Not “Bohemian Rhapsody”');
  await expect(page.locator('#reveal')).toBeHidden();
});

test('a correct guess (with a typo) scores full points, plays the melody, and embeds the song on request', async ({ page }) => {
  await open(page);
  await page.fill('#guess-input', 'seven nation armi');
  await page.click('#guess-btn');
  await expect(page.locator('#reveal')).toBeVisible();
  await expect(page.locator('#answer-title')).toHaveText('Seven Nation Army');
  await expect(page.locator('#answer-points')).toHaveText('+4 points');
  await expect(page.locator('#score')).toHaveText('4');
  // The reveal plays the synth melody; the video only loads when asked for.
  await expect(page.locator('#replay-btn')).toHaveText('Stop');
  await expect(page.locator('#player iframe')).toHaveCount(0);
  await expect(page.locator('#player')).toBeHidden();
  await page.click('#watch-btn');
  await expect(page.locator('#replay-btn')).toHaveText('Play melody');
  await expect(page.locator('#watch-btn')).toBeHidden();
  await expect(page.locator('#player')).toBeVisible();
  await expect(page.locator('#player iframe')).toHaveAttribute('src', /youtube-nocookie\.com\/embed\/0J2QdDbelmY/);
  // Replaying the melody is still possible after the video is open.
  await page.click('#replay-btn');
  await expect(page.locator('#replay-btn')).toHaveText('Stop');
});

test('hints arrive in order and cost a point each', async ({ page }) => {
  await open(page);
  await page.click('#hint-btn');
  await expect(page.locator('#hints li')).toHaveCount(1);
  await expect(page.locator('#hints li').first()).toContainText('124 BPM');

  await page.click('#hint-btn');
  await expect(page.locator('#hints li').nth(1)).toContainText('Beat 1');
  await expect(page.locator('#roll')).toHaveAttribute('data-barlines', 'shown');

  await page.click('#hint-btn');   // third hint starts the synth
  await expect(page.locator('#hint-btn')).toBeHidden();
  await expect(page.locator('#play-btn')).toBeVisible();
  await expect(page.locator('#play-btn')).toHaveText('Stop');
  await page.click('#play-btn');
  await expect(page.locator('#play-btn')).toHaveText('Play melody');

  await page.fill('#guess-input', 'Seven Nation Army');
  await page.press('#guess-input', 'Enter');
  await expect(page.locator('#answer-points')).toHaveText('+1 point');
});

test('giving up reveals with no points, and the game ends with a summary', async ({ page }) => {
  await open(page);
  await page.click('#giveup-btn');
  await expect(page.locator('#answer-points')).toHaveText('no points');
  await page.click('#next-btn');
  await expect(page.locator('#progress')).toHaveText(`Song 2 of ${TOTAL}`);
  await expect(page.locator('#player iframe')).toHaveCount(0);
  // Song 2 is Smoke on the Water: a lowercase guess without "the" counts.
  await page.fill('#guess-input', 'smoke on water');
  await page.press('#guess-input', 'Enter');
  await expect(page.locator('#score')).toHaveText('4');
  // Enter must not also click the now-focused Next button.
  await expect(page.locator('#reveal')).toBeVisible();
  await page.click('#next-btn');

  // Diacritics are optional: "Fur Elise" matches "Für Elise" (song 8).
  for (let i = 3; i <= 7; i++) {
    await page.click('#giveup-btn');
    await page.click('#next-btn');
  }
  await expect(page.locator('#progress')).toHaveText(`Song 8 of ${TOTAL}`);
  await page.fill('#guess-input', 'fur elise');
  await page.press('#guess-input', 'Enter');
  await expect(page.locator('#answer-title')).toHaveText('Für Elise');
  await page.click('#next-btn');

  // Song 9 (Happy Birthday) has a generated pickup hint: two pickup notes.
  await page.click('#hint-btn');
  await page.click('#hint-btn');
  await expect(page.locator('#hints li').nth(1)).toContainText('The first 2 notes are a pickup; beat 1 is note 3.');
  await page.click('#giveup-btn');
  await page.click('#next-btn');

  for (let i = 10; i < TOTAL; i++) {
    await page.click('#giveup-btn');
    await page.click('#next-btn');
  }
  await expect(page.locator('#progress')).toHaveText(`Song ${TOTAL} of ${TOTAL}`);
  await page.click('#giveup-btn');
  await expect(page.locator('#next-btn')).toHaveText('See final score →');
  await page.click('#next-btn');

  await expect(page.locator('#summary')).toBeVisible();
  await expect(page.locator('#final-score')).toHaveText(`8 of ${TOTAL * 4}`);
  await expect(page.locator('#summary-list li')).toHaveCount(TOTAL);

  await page.click('#again-btn');
  await expect(page.locator('#progress')).toHaveText(`Song 1 of ${TOTAL}`);
  await expect(page.locator('#score')).toHaveText('0');
});
