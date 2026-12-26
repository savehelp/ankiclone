export const MS = {
  SECOND: 1000,
  MINUTE: 60 * 1000,
  HOUR: 60 * 60 * 1000,
  DAY: 24 * 60 * 60 * 1000,
  WEEK: 7 * 24 * 60 * 60 * 1000,
  MONTH: 30 * 24 * 60 * 60 * 1000,
  YEAR: 365 * 24 * 60 * 60 * 1000,
};

export const DEFAULT_INTERVALS_MS = Object.freeze([
  1 * MS.MINUTE,
  10 * MS.MINUTE,
  1 * MS.HOUR,
  1 * MS.DAY,
  3 * MS.DAY,
  7 * MS.DAY,
  14 * MS.DAY,
  30 * MS.DAY,
  90 * MS.DAY,
  180 * MS.DAY,
  365 * MS.DAY,
]);

export const REVIEW_DELTAS = Object.freeze([-2, -1, 0, 1, 2]);

export const REVIEW_BUTTON_META = Object.freeze({
  [-2]: { label: '-2', title: '2 steps back', key: '1', cls: 'rate-m2' },
  [-1]: { label: '-1', title: '1 step back', key: '2', cls: 'rate-m1' },
  [0]: { label: 'Stay', title: 'Repeat stage', key: '3', cls: 'rate-0' },
  [1]: { label: '+1', title: '1 step forward', key: '4', cls: 'rate-p1' },
  [2]: { label: '+2', title: '2 steps forward', key: '5', cls: 'rate-p2' },
});

const UNIT_MAP = {
  s: MS.SECOND,
  sec: MS.SECOND,
  secs: MS.SECOND,
  second: MS.SECOND,
  seconds: MS.SECOND,
  m: MS.MINUTE,
  min: MS.MINUTE,
  mins: MS.MINUTE,
  minute: MS.MINUTE,
  minutes: MS.MINUTE,
  h: MS.HOUR,
  hr: MS.HOUR,
  hrs: MS.HOUR,
  hour: MS.HOUR,
  hours: MS.HOUR,
  d: MS.DAY,
  day: MS.DAY,
  days: MS.DAY,
  w: MS.WEEK,
  wk: MS.WEEK,
  wks: MS.WEEK,
  week: MS.WEEK,
  weeks: MS.WEEK,
  mo: MS.MONTH,
  mon: MS.MONTH,
  month: MS.MONTH,
  months: MS.MONTH,
  y: MS.YEAR,
  yr: MS.YEAR,
  yrs: MS.YEAR,
  year: MS.YEAR,
  years: MS.YEAR,
};

/**
 * Parse a human duration string such as "10m", "1h", "1d", "30d", "1.5h", "1y" into integer ms.
 * Returns null if invalid.
 */
export function parseDuration(input) {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) return null;
    return Math.round(input);
  }
  if (typeof input !== 'string') return null;
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return null;

  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*([a-z]+)$/);
  if (!match) return null;

  const value = Number(match[1]);
  const unit = UNIT_MAP[match[2]];
  if (!unit || !Number.isFinite(value) || value <= 0) return null;

  const ms = Math.round(value * unit);
  return ms > 0 ? ms : null;
}

/**
 * Format milliseconds into a compact deterministic duration string (e.g. "10m", "1h", "3d", "1y").
 */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const rounded = Math.round(ms);

  const units = [
    ['y', MS.YEAR],
    ['mo', MS.MONTH],
    ['d', MS.DAY],
    ['h', MS.HOUR],
    ['m', MS.MINUTE],
    ['s', MS.SECOND],
  ];

  for (const [suffix, unitMs] of units) {
    if (rounded >= unitMs && rounded % unitMs === 0) {
      return `${rounded / unitMs}${suffix}`;
    }
  }

  // Fallback for fractional/mixed durations
  if (rounded >= MS.YEAR) return `${+(rounded / MS.YEAR).toFixed(1)}y`;
  if (rounded >= MS.DAY) return `${+(rounded / MS.DAY).toFixed(1)}d`;
  if (rounded >= MS.HOUR) return `${+(rounded / MS.HOUR).toFixed(1)}h`;
  if (rounded >= MS.MINUTE) return `${+(rounded / MS.MINUTE).toFixed(1)}m`;
  return `${Math.max(1, Math.round(rounded / MS.SECOND))}s`;
}

/**
 * Format a countdown duration (time until next due card).
 */
export function formatCountdown(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'now';
  const totalSec = Math.ceil(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) {
    const sec = totalSec % 60;
    return sec > 0 ? `${totalMin}m ${sec}s` : `${totalMin}m`;
  }
  const totalHours = Math.floor(totalMin / 60);
  if (totalHours < 24) {
    const min = totalMin % 60;
    return min > 0 ? `${totalHours}h ${min}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hrs = totalHours % 24;
  return hrs > 0 ? `${days}d ${hrs}h` : `${days}d`;
}

/**
 * Validate and normalize an interval ladder array.
 * Ensures non-empty array of positive finite integers, sorted ascending.
 */
export function validateIntervals(intervals) {
  if (!Array.isArray(intervals) || intervals.length === 0) {
    return { ok: false, error: 'Interval ladder must contain at least one step.', intervals: [] };
  }
  const normalized = [];
  for (let i = 0; i < intervals.length; i++) {
    const raw = intervals[i];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
      return {
        ok: false,
        error: `Step ${i + 1} must be a positive number of milliseconds.`,
        intervals: [],
      };
    }
    normalized.push(Math.round(raw));
  }
  normalized.sort((a, b) => a - b);
  for (let i = 1; i < normalized.length; i++) {
    if (normalized[i] === normalized[i - 1]) {
      return {
        ok: false,
        error: 'Interval ladder cannot contain duplicate steps.',
        intervals: [],
      };
    }
  }
  return { ok: true, error: null, intervals: normalized };
}

/**
 * Return local calendar date key "YYYY-MM-DD" for daily new-card tracking.
 */
export function getLocalDateKey(now = Date.now()) {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function clampStage(stage, intervals) {
  const max = Math.max(0, intervals.length - 1);
  if (!Number.isFinite(stage)) return 0;
  return Math.max(0, Math.min(Math.trunc(stage), max));
}

export function generateReviewId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `rev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Compute preview descriptors for the 5 deterministic rating buttons.
 */
export function getButtonPreviews(card, intervals = DEFAULT_INTERVALS_MS) {
  const currentStage = clampStage(card.stage ?? 0, intervals);
  return REVIEW_DELTAS.map((delta) => {
    const nextStage = clampStage(currentStage + delta, intervals);
    const intervalMs = intervals[nextStage];
    const meta = REVIEW_BUTTON_META[delta];
    return {
      delta,
      label: meta.label,
      title: meta.title,
      key: meta.key,
      cls: meta.cls,
      currentStage,
      nextStage,
      intervalMs,
      intervalLabel: formatDuration(intervalMs),
    };
  });
}

/**
 * Apply a review rating delta (-2, -1, 0, +1, +2) with strict millisecond dueAt.
 * Returns { updatedCard, reviewRecord }.
 */
export function computeReview(card, delta, intervals = DEFAULT_INTERVALS_MS, now = Date.now()) {
  if (!REVIEW_DELTAS.includes(delta)) {
    throw new Error(`Invalid review delta: ${delta}. Expected one of ${REVIEW_DELTAS.join(', ')}.`);
  }
  if (!Array.isArray(intervals) || intervals.length === 0) {
    throw new Error('Interval ladder must be a non-empty array.');
  }

  const fromStage = clampStage(card.stage ?? 0, intervals);
  const toStage = clampStage(fromStage + delta, intervals);
  const intervalMs = intervals[toStage];
  const dueAt = now + intervalMs;

  const updatedCard = {
    ...card,
    status: 'learning',
    stage: toStage,
    dueAt,
    lapses: (card.lapses ?? 0) + (delta < 0 ? 1 : 0),
    reps: (card.reps ?? 0) + 1,
    lastReviewedAt: now,
    updatedAt: now,
  };

  const reviewRecord = {
    id: generateReviewId(),
    cardId: card.id,
    deckId: card.deckId,
    reviewedAt: now,
    delta,
    fromStatus: card.status ?? 'new',
    fromStage,
    toStage,
    intervalMs,
    dueAt,
  };

  return { updatedCard, reviewRecord };
}

export function getEffectiveDailyNewLimit(deck, globalDailyNewLimit = 20) {
  if (deck && typeof deck.dailyNewLimit === 'number' && Number.isFinite(deck.dailyNewLimit) && deck.dailyNewLimit >= 0) {
    return Math.trunc(deck.dailyNewLimit);
  }
  if (typeof globalDailyNewLimit === 'number' && Number.isFinite(globalDailyNewLimit) && globalDailyNewLimit >= 0) {
    return Math.trunc(globalDailyNewLimit);
  }
  return 20;
}

export function getNewIntroducedToday(deck, now = Date.now()) {
  const today = getLocalDateKey(now);
  if (!deck || deck.newIntroducedDate !== today) return 0;
  return Math.max(0, Math.trunc(deck.newIntroducedCount ?? 0));
}

/**
 * Determine the next card to study and queue counts.
 * Strict priority:
 * 1. All pending due cards (status === 'learning' && dueAt <= now), earliest dueAt first.
 * 2. Only when 0 due cards remain, new cards up to dailyNewLimit + extraNewAllowed.
 */
export function selectNextCard(cards, deck, globalDailyNewLimit = 20, now = Date.now(), extraNewAllowed = 0) {
  const dueCards = [];
  const newCards = [];
  let nextDueAt = null;
  let learningCount = 0;

  for (let i = 0; i < cards.length; i++) {
    const c = cards[i];
    if (c.status === 'new' || c.dueAt == null) {
      newCards.push(c);
    } else {
      learningCount++;
      if (c.dueAt <= now) {
        dueCards.push(c);
      } else if (nextDueAt === null || c.dueAt < nextDueAt) {
        nextDueAt = c.dueAt;
      }
    }
  }

  dueCards.sort((a, b) => (a.dueAt - b.dueAt) || ((a.createdAt ?? 0) - (b.createdAt ?? 0)));
  newCards.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));

  const dailyLimit = getEffectiveDailyNewLimit(deck, globalDailyNewLimit);
  const introducedToday = getNewIntroducedToday(deck, now);
  const remainingAllowance = Math.max(0, dailyLimit + Math.max(0, Math.trunc(extraNewAllowed)) - introducedToday);
  const newRemainingToday = Math.min(newCards.length, remainingAllowance);

  let card = null;
  let reason = 'done';

  if (dueCards.length > 0) {
    card = dueCards[0];
    reason = 'due';
  } else if (newRemainingToday > 0) {
    card = newCards[0];
    reason = 'new';
  } else if (newCards.length > 0) {
    reason = 'new_limit_reached';
  } else if (nextDueAt !== null) {
    reason = 'waiting';
  }

  // Also expose the earliest upcoming future card for optional "Study early"
  let nextUpcomingCard = null;
  if (nextDueAt !== null) {
    let best = null;
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      if (c.status !== 'new' && c.dueAt != null && c.dueAt > now) {
        if (!best || c.dueAt < best.dueAt) best = c;
      }
    }
    nextUpcomingCard = best;
  }

  return {
    card,
    reason,
    dueCount: dueCards.length,
    newRemainingToday,
    totalNew: newCards.length,
    learningCount,
    dailyLimit,
    introducedToday,
    nextDueAt,
    nextUpcomingCard,
  };
}

/**
 * Summarize deck counts for the deck list screen.
 */
export function getDeckStats(cards, deck, globalDailyNewLimit = 20, now = Date.now()) {
  const q = selectNextCard(cards, deck, globalDailyNewLimit, now, 0);
  return {
    total: cards.length,
    due: q.dueCount,
    newAvailable: q.newRemainingToday,
    newTotal: q.totalNew,
    learning: q.learningCount,
    dailyLimit: q.dailyLimit,
    introducedToday: q.introducedToday,
    nextDueAt: q.nextDueAt,
  };
}

/**
 * Map an existing Anki review interval (in days; negative = seconds in Anki learning)
 * to the closest stage index in an AnkiClone interval ladder.
 */
export function mapDaysToStage(ankiIvl, intervals = DEFAULT_INTERVALS_MS) {
  if (!Array.isArray(intervals) || intervals.length === 0) return 0;
  if (!Number.isFinite(ankiIvl) || ankiIvl === 0) return 0;

  const targetMs = ankiIvl < 0 ? Math.abs(ankiIvl) * MS.SECOND : ankiIvl * MS.DAY;
  let bestIdx = 0;
  let bestDiff = Math.abs(Math.log(intervals[0]) - Math.log(targetMs));
  for (let i = 1; i < intervals.length; i++) {
    const diff = Math.abs(Math.log(intervals[i]) - Math.log(targetMs));
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Return local midnight epoch ms for the calendar day containing `now`.
 */
export function getStartOfLocalDayMs(now = Date.now()) {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/**
 * Count reviews completed on the same local calendar day as `now`.
 * DST-safe via getLocalDateKey.
 */
export function summarizeTodayReviews(reviews, now = Date.now()) {
  const todayKey = getLocalDateKey(now);
  let total = 0;
  const byDeck = new Map();
  if (!Array.isArray(reviews)) return { total, byDeck };

  for (let i = 0; i < reviews.length; i++) {
    const r = reviews[i];
    if (!r || typeof r.reviewedAt !== 'number' || !Number.isFinite(r.reviewedAt)) continue;
    if (getLocalDateKey(r.reviewedAt) !== todayKey) continue;
    total++;
    if (r.deckId) {
      byDeck.set(r.deckId, (byDeck.get(r.deckId) ?? 0) + 1);
    }
  }
  return { total, byDeck };
}

export const MAX_REVIEW_DURATION_MS = 120_000; // 2-minute cap per review so AFK gaps don't skew pace
export const DEFAULT_PACE_MS_PER_CARD = 8_000;

/**
 * Estimate total active study time (ms) and unique timed card count per deck
 * from review history. Uses explicit review.durationMs when present (capped at
 * MAX_REVIEW_DURATION_MS), and falls back to inter-review gaps (<= MAX_REVIEW_DURATION_MS)
 * for legacy reviews.
 */
export function estimateDeckPaceByDeck(reviews) {
  const byDeck = new Map();
  if (!Array.isArray(reviews) || reviews.length === 0) return byDeck;

  const grouped = new Map();
  for (let i = 0; i < reviews.length; i++) {
    const r = reviews[i];
    if (!r || !r.deckId) continue;
    if (!grouped.has(r.deckId)) grouped.set(r.deckId, []);
    grouped.get(r.deckId).push(r);
  }

  for (const [deckId, list] of grouped) {
    list.sort((a, b) => (a.reviewedAt ?? 0) - (b.reviewedAt ?? 0));
    let totalMs = 0;
    const timedCards = new Set();
    let prevReviewedAt = null;
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      let added = 0;
      if (typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) && r.durationMs > 0) {
        added = Math.min(r.durationMs, MAX_REVIEW_DURATION_MS);
      } else if (
        prevReviewedAt !== null &&
        typeof r.reviewedAt === 'number' &&
        Number.isFinite(r.reviewedAt)
      ) {
        const gap = r.reviewedAt - prevReviewedAt;
        if (gap > 0 && gap <= MAX_REVIEW_DURATION_MS) {
          added = gap;
        }
      }
      if (added > 0) {
        totalMs += added;
        if (r.cardId) timedCards.add(r.cardId);
      }
      if (typeof r.reviewedAt === 'number' && Number.isFinite(r.reviewedAt)) {
        prevReviewedAt = r.reviewedAt;
      }
    }
    byDeck.set(deckId, { totalMs, reviewedCardCount: timedCards.size });
  }

  return byDeck;
}

/**
 * Estimate total active study time (ms) spent on each deck from its review history.
 */
export function estimateDeckTimeSpentByDeck(reviews) {
  const result = new Map();
  for (const [deckId, info] of estimateDeckPaceByDeck(reviews)) {
    result.set(deckId, info.totalMs);
  }
  return result;
}

/**
 * Estimate time left (ms) to finish a deck using average pace.
 * Prefers timedCardCount (unique cards with recorded review time in AnkiClone)
 * so pre-mapped Anki cards with 0 review time do not skew the pace downward.
 */
export function estimateDeckTimeLeftMs({
  totalCards,
  remainingNew,
  dueCount,
  totalTimeSpentMs,
  timedCardCount = null,
}) {
  const total = Math.max(0, Number(totalCards) || 0);
  const remaining = Math.max(0, Number(remainingNew) || 0);
  const due = Math.max(0, Number(dueCount) || 0);
  const spent = Math.max(0, Number(totalTimeSpentMs) || 0);
  const seenCount = Math.max(0, total - remaining);
  const paceDenominator =
    typeof timedCardCount === 'number' && timedCardCount > 0 ? timedCardCount : seenCount;

  if (remaining > 0) {
    const pace = paceDenominator > 0 && spent > 0 ? spent / paceDenominator : DEFAULT_PACE_MS_PER_CARD;
    return pace * remaining;
  }

  if (due > 0) {
    const pace =
      paceDenominator > 0 && spent > 0
        ? Math.min(spent / paceDenominator, 30_000)
        : DEFAULT_PACE_MS_PER_CARD;
    return pace * due;
  }

  return 0;
}

/**
 * Format estimated time left in hours (or minutes if less than an hour).
 */
export function formatTimeLeft(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  if (ms < MS.HOUR) {
    const mins = Math.max(1, Math.round(ms / MS.MINUTE));
    if (mins >= 60) return '1h';
    return `${mins}m`;
  }
  const hours = ms / MS.HOUR;
  if (hours < 10) {
    const rounded = Math.round(hours * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}h` : `${rounded.toFixed(1)}h`;
  }
  return `${Math.round(hours)}h`;
}
