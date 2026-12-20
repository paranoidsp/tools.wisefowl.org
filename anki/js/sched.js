// Spaced-repetition scheduler: Anki's SM-2 variant (the "v2/v3" defaults).
//
// Card state (same meanings as Anki's cards table):
//   type   0 new · 1 learning · 2 review · 3 relearning
//   due    new: queue position · otherwise: epoch ms when due
//   ivl    interval in days (review cards)
//   ease   ease factor in permille (2500 = 250%)
//   step   index of the current learning step
// Answers: 1 Again · 2 Hard · 3 Good · 4 Easy.

export const NEW = 0, LEARN = 1, REVIEW = 2, RELEARN = 3;
const MIN = 60_000, DAY = 86_400_000;
const ROLLOVER_HOUR = 4; // like Anki, the "day" starts at 4am local time

export const DEFAULT_CONF = {
  newPerDay: 20,
  revPerDay: 200,
  learnSteps: [1, 10],   // minutes
  relearnSteps: [10],    // minutes
  graduatingIvl: 1,      // days
  easyIvl: 4,            // days
  startingEase: 2500,
  easyBonus: 1.3,
  hardIvl: 1.2,
  lapseMult: 0,          // new interval after a lapse = ivl * lapseMult (min 1 day)
  maxIvl: 36500,
};

export const conf = (deck) => ({ ...DEFAULT_CONF, ...(deck && deck.conf) });

// Start of the scheduling day containing `now`.
export function dayStart(now = Date.now()) {
  const d = new Date(now);
  if (d.getHours() < ROLLOVER_HOUR) d.setDate(d.getDate() - 1);
  d.setHours(ROLLOVER_HOUR, 0, 0, 0);
  return d.getTime();
}
export const dayEnd = (now = Date.now()) => dayStart(now) + DAY;

// Deterministic-per-card fuzz so the same answer previews and applies identically.
function fuzz(ivl, card) {
  if (ivl < 3) return ivl;
  const r = ((card.id * 9301 + (card.reps || 0) * 49297) % 233280) / 233280; // 0..1
  const span = ivl < 7 ? 1 : ivl < 30 ? Math.max(2, Math.round(ivl * 0.15)) : Math.max(4, Math.round(ivl * 0.05));
  return Math.max(1, Math.round(ivl - span + r * 2 * span));
}

const atDay = (now, days) => dayStart(now) + days * DAY;

// Return the card's next state for `ease` (1–4). Pure: does not mutate `card`.
export function answer(card, ease, c, now = Date.now()) {
  const n = { ...card, reps: (card.reps || 0) + 1, mod: now };
  const steps = card.type === RELEARN ? c.relearnSteps : c.learnSteps;

  const graduate = (ivl) => {
    n.type = REVIEW; n.step = 0;
    n.ivl = Math.min(c.maxIvl, Math.max(1, Math.round(ivl)));
    n.due = atDay(now, n.ivl);
  };
  const toStep = (i, mins) => { n.step = i; n.due = now + mins * MIN; };

  if (card.type === NEW || card.type === LEARN || card.type === RELEARN) {
    if (card.type === NEW) { n.type = LEARN; n.ease = c.startingEase; n.step = 0; }
    const i = card.type === NEW ? 0 : (card.step || 0);
    if (ease === 1) {
      if (!steps.length) return graduate(card.type === RELEARN ? card.ivl : c.graduatingIvl), n;
      toStep(0, steps[0]);
    } else if (ease === 2) {
      // Hard repeats the current step; on the first step it is the average of steps 1 and 2.
      const cur = steps[i] ?? steps[steps.length - 1] ?? 1;
      const mins = i === 0 && steps.length > 1 ? (steps[0] + steps[1]) / 2 : cur * (i === 0 ? 1.5 : 1);
      toStep(i, mins);
    } else if (ease === 3) {
      if (i + 1 < steps.length) toStep(i + 1, steps[i + 1]);
      else graduate(card.type === RELEARN ? Math.max(1, card.ivl) : c.graduatingIvl);
    } else {
      graduate(card.type === RELEARN ? Math.max(1, card.ivl) + 1 : c.easyIvl);
    }
    return n;
  }

  // Review card.
  const ivl = card.ivl || 1;
  const daysLate = Math.max(0, Math.floor((dayStart(now) - dayStart(card.due)) / DAY));
  const ef = (card.ease || c.startingEase) / 1000;
  if (ease === 1) {
    n.lapses = (card.lapses || 0) + 1;
    n.ease = Math.max(1300, (card.ease || c.startingEase) - 200);
    n.ivl = Math.max(1, Math.round(ivl * c.lapseMult));
    if (c.relearnSteps.length) { n.type = RELEARN; toStep(0, c.relearnSteps[0]); }
    else { n.due = atDay(now, n.ivl); }
    return n;
  }
  const hard = Math.max(ivl + 1, ivl * c.hardIvl);
  const good = Math.max(hard + 1, (ivl + daysLate / 2) * ef);
  const easy = Math.max(good + 1, (ivl + daysLate) * ef * c.easyBonus);
  const next = ease === 2 ? hard : ease === 3 ? good : easy;
  n.ease = Math.max(1300, (card.ease || c.startingEase) + (ease === 2 ? -150 : ease === 4 ? 150 : 0));
  n.ivl = Math.min(c.maxIvl, fuzz(Math.round(next), card));
  n.due = atDay(now, n.ivl);
  n.type = REVIEW;
  return n;
}

// Human label for how long until the card would be due after `ease`.
export function previewLabel(card, ease, c, now = Date.now()) {
  const n = answer(card, ease, c, now);
  return fmtIvl(n.type === REVIEW ? n.ivl * DAY : n.due - now);
}

export function fmtIvl(ms) {
  const m = ms / MIN;
  if (m < 60) return `${Math.max(1, Math.round(m))}m`;
  const h = m / 60;
  if (h < 24) return `${Math.round(h)}h`;
  const d = h / 24;
  if (d < 30) return `${Math.round(d)}d`;
  if (d < 365) return `${(d / 30).toFixed(1).replace(/\.0$/, '')}mo`;
  return `${(d / 365).toFixed(1).replace(/\.0$/, '')}y`;
}

// Build today's queue for a deck. `revlog` entries since dayStart count against limits.
export function buildQueue(cards, deck, todayRevlog, now = Date.now()) {
  const c = conf(deck);
  const end = dayEnd(now);
  const newDone = new Set(todayRevlog.filter((r) => r.type === NEW).map((r) => r.cardId)).size;
  const revDone = new Set(todayRevlog.filter((r) => r.type === REVIEW).map((r) => r.cardId)).size;
  const learn = cards.filter((k) => (k.type === LEARN || k.type === RELEARN)).sort((a, b) => a.due - b.due);
  const review = cards.filter((k) => k.type === REVIEW && k.due < end && !k.suspended)
    .sort((a, b) => a.due - b.due).slice(0, Math.max(0, c.revPerDay - revDone));
  const fresh = cards.filter((k) => k.type === NEW && !k.suspended)
    .sort((a, b) => a.due - b.due || a.id - b.id).slice(0, Math.max(0, c.newPerDay - newDone));
  return { learn, review, fresh };
}

// Pick the next card: due learning cards first, then mix reviews and new cards.
export function nextCard(q, now = Date.now(), learnAheadMs = 20 * MIN) {
  const dueLearn = q.learn.find((k) => k.due <= now);
  if (dueLearn) return dueLearn;
  if (q.review.length && (!q.fresh.length || q.review.length >= q.fresh.length)) return q.review[0];
  if (q.fresh.length) return q.fresh[0];
  if (q.review.length) return q.review[0];
  const ahead = q.learn.find((k) => k.due <= now + learnAheadMs);
  return ahead || null;
}

export function counts(q, now = Date.now()) {
  return {
    fresh: q.fresh.length,
    learn: q.learn.filter((k) => k.due < dayEnd(now)).length,
    review: q.review.length,
  };
}
