import { DEFAULT_INTERVALS_MS, validateIntervals } from './scheduler.js';

export const APP_ID = 'ankiclone';
export const SCHEMA_VERSION = 1;

export function defaultSettings() {
  return {
    intervals: [...DEFAULT_INTERVALS_MS],
    dailyNewLimit: 20,
    theme: 'system',
    lastBackupAt: null,
    backupReminderDays: 14,
  };
}

/**
 * Build a versioned, portable, lossless backup JSON object.
 */
export function buildBackupPayload({ settings, decks, cards, reviews }, exportedAt = Date.now()) {
  return {
    app: APP_ID,
    schemaVersion: SCHEMA_VERSION,
    exportedAt,
    settings: {
      intervals: [...(settings?.intervals ?? DEFAULT_INTERVALS_MS)],
      dailyNewLimit: typeof settings?.dailyNewLimit === 'number' ? settings.dailyNewLimit : 20,
      theme: settings?.theme ?? 'system',
      lastBackupAt: settings?.lastBackupAt ?? exportedAt,
      backupReminderDays: typeof settings?.backupReminderDays === 'number' ? settings.backupReminderDays : 14,
    },
    decks: (decks ?? []).map((d) => ({ ...d })),
    cards: (cards ?? []).map((c) => ({ ...c })),
    reviews: (reviews ?? []).map((r) => ({ ...r })),
  };
}

/**
 * Thoroughly validate a backup payload before touching IndexedDB.
 * Returns { ok, errors, summary }.
 */
export function validateBackup(data) {
  const errors = [];

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, errors: ['Backup file must be a JSON object.'], summary: null };
  }

  if (data.app !== APP_ID) {
    errors.push(`Unrecognized app identifier: expected "${APP_ID}", got ${JSON.stringify(data.app)}.`);
  }

  if (typeof data.schemaVersion !== 'number' || !Number.isInteger(data.schemaVersion)) {
    errors.push('Missing or invalid schemaVersion.');
  } else if (data.schemaVersion > SCHEMA_VERSION || data.schemaVersion < 1) {
    errors.push(`Unsupported schemaVersion ${data.schemaVersion}. This app supports version ${SCHEMA_VERSION}.`);
  }

  // Validate settings
  if (!data.settings || typeof data.settings !== 'object' || Array.isArray(data.settings)) {
    errors.push('Missing or invalid settings object.');
  } else {
    const ivCheck = validateIntervals(data.settings.intervals);
    if (!ivCheck.ok) {
      errors.push(`settings.intervals: ${ivCheck.error}`);
    }
    if (
      data.settings.dailyNewLimit !== undefined &&
      (typeof data.settings.dailyNewLimit !== 'number' || !Number.isFinite(data.settings.dailyNewLimit) || data.settings.dailyNewLimit < 0)
    ) {
      errors.push('settings.dailyNewLimit must be a non-negative number.');
    }
    if (
      data.settings.theme !== undefined &&
      !['system', 'light', 'dark'].includes(data.settings.theme)
    ) {
      errors.push('settings.theme must be "system", "light", or "dark".');
    }
  }

  // Validate decks
  const deckIds = new Set();
  if (!Array.isArray(data.decks)) {
    errors.push('decks must be an array.');
  } else {
    for (let i = 0; i < data.decks.length; i++) {
      const d = data.decks[i];
      if (!d || typeof d !== 'object') {
        errors.push(`decks[${i}] must be an object.`);
        continue;
      }
      if (typeof d.id !== 'string' || !d.id.trim()) {
        errors.push(`decks[${i}].id must be a non-empty string.`);
        continue;
      }
      if (deckIds.has(d.id)) {
        errors.push(`Duplicate deck id: "${d.id}".`);
      }
      deckIds.add(d.id);
      if (typeof d.name !== 'string' || !d.name.trim()) {
        errors.push(`decks[${i}].name must be a non-empty string.`);
      }
      if (
        d.dailyNewLimit !== undefined &&
        d.dailyNewLimit !== null &&
        (typeof d.dailyNewLimit !== 'number' || !Number.isFinite(d.dailyNewLimit) || d.dailyNewLimit < 0)
      ) {
        errors.push(`decks[${i}].dailyNewLimit must be null or a non-negative number.`);
      }
      if (d.reverseMode !== undefined && typeof d.reverseMode !== 'boolean') {
        errors.push(`decks[${i}].reverseMode must be a boolean.`);
      }
    }
  }

  // Validate cards
  const cardIds = new Set();
  if (!Array.isArray(data.cards)) {
    errors.push('cards must be an array.');
  } else {
    for (let i = 0; i < data.cards.length; i++) {
      const c = data.cards[i];
      if (!c || typeof c !== 'object') {
        errors.push(`cards[${i}] must be an object.`);
        continue;
      }
      if (typeof c.id !== 'string' || !c.id.trim()) {
        errors.push(`cards[${i}].id must be a non-empty string.`);
        continue;
      }
      if (cardIds.has(c.id)) {
        errors.push(`Duplicate card id: "${c.id}".`);
      }
      cardIds.add(c.id);
      if (typeof c.deckId !== 'string' || !deckIds.has(c.deckId)) {
        errors.push(`cards[${i}].deckId "${c.deckId}" does not match any deck.`);
      }
      if (typeof c.front !== 'string') {
        errors.push(`cards[${i}].front must be a string.`);
      }
      if (typeof c.back !== 'string') {
        errors.push(`cards[${i}].back must be a string.`);
      }
      if (c.status !== 'new' && c.status !== 'learning') {
        errors.push(`cards[${i}].status must be "new" or "learning".`);
      }
      if (typeof c.stage !== 'number' || !Number.isInteger(c.stage) || c.stage < 0) {
        errors.push(`cards[${i}].stage must be a non-negative integer.`);
      }
      if (c.dueAt !== null && c.dueAt !== undefined && (typeof c.dueAt !== 'number' || !Number.isFinite(c.dueAt))) {
        errors.push(`cards[${i}].dueAt must be null or a finite timestamp number.`);
      } else if (c.status === 'learning' && (c.dueAt === null || c.dueAt === undefined)) {
        errors.push(`cards[${i}] with status "learning" must have a numeric dueAt timestamp.`);
      }
      // Keep error list bounded on huge corrupt files
      if (errors.length >= 25) {
        errors.push('Too many validation errors; stopped checking remaining cards.');
        break;
      }
    }
  }

  // Validate reviews
  if (!Array.isArray(data.reviews)) {
    errors.push('reviews must be an array.');
  } else if (errors.length < 25) {
    const revIds = new Set();
    for (let i = 0; i < data.reviews.length; i++) {
      const r = data.reviews[i];
      if (!r || typeof r !== 'object') {
        errors.push(`reviews[${i}] must be an object.`);
        continue;
      }
      if (typeof r.id !== 'string' || !r.id.trim()) {
        errors.push(`reviews[${i}].id must be a non-empty string.`);
      } else if (revIds.has(r.id)) {
        errors.push(`Duplicate review id: "${r.id}".`);
      } else {
        revIds.add(r.id);
      }
      if (typeof r.cardId !== 'string' || typeof r.deckId !== 'string') {
        errors.push(`reviews[${i}] must have string cardId and deckId.`);
      } else {
        if (!deckIds.has(r.deckId)) {
          errors.push(`reviews[${i}].deckId "${r.deckId}" does not match any deck.`);
        }
        if (!cardIds.has(r.cardId)) {
          errors.push(`reviews[${i}].cardId "${r.cardId}" does not match any card.`);
        }
      }
      if (typeof r.reviewedAt !== 'number' || !Number.isFinite(r.reviewedAt)) {
        errors.push(`reviews[${i}].reviewedAt must be a finite timestamp.`);
      }
      if (errors.length >= 25) {
        errors.push('Too many validation errors; stopped checking remaining reviews.');
        break;
      }
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    errors,
    summary: ok
      ? {
          schemaVersion: data.schemaVersion,
          exportedAt: typeof data.exportedAt === 'number' ? data.exportedAt : null,
          deckCount: data.decks.length,
          cardCount: data.cards.length,
          reviewCount: data.reviews.length,
          intervalCount: data.settings.intervals.length,
        }
      : null,
  };
}

function escapeCsvCell(value, delimiter) {
  const str = String(value ?? '');
  if (str.includes(delimiter) || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serialize cards to RFC-4180 UTF-8 CSV (Front, Back).
 */
export function serializeCsv(cards, delimiter = ',') {
  const lines = [['Front', 'Back'].map((h) => escapeCsvCell(h, delimiter)).join(delimiter)];
  for (const c of cards) {
    lines.push([escapeCsvCell(c.front, delimiter), escapeCsvCell(c.back, delimiter)].join(delimiter));
  }
  return lines.join('\r\n');
}

/**
 * Serialize cards to UTF-8 TSV (Front\tBack), escaping literal tabs and newlines cleanly.
 */
export function serializeTsv(cards) {
  const esc = (v) =>
    String(v ?? '')
      .replace(/\\/g, '\\\\')
      .replace(/\r\n|\r|\n/g, '\\n')
      .replace(/\t/g, '\\t');
  const lines = ['Front\tBack'];
  for (const c of cards) {
    lines.push(`${esc(c.front)}\t${esc(c.back)}`);
  }
  return lines.join('\n');
}

/**
 * Save a file to the user's device.
 * Prefers Web Share API with File on mobile/iOS Safari so users can save straight to iCloud Drive/Files,
 * falling back cleanly to a standard <a download> trigger.
 */
export async function deliverFile(content, filename, mimeType = 'application/json') {
  const blob = new Blob([content], { type: mimeType });
  const file = typeof File === 'function' ? new File([blob], filename, { type: mimeType }) : null;

  // Prefer native share sheet only on touch/mobile devices where <a download> is clunky
  const isTouchMobile =
    typeof navigator !== 'undefined' &&
    (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '') ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

  if (isTouchMobile && file && typeof navigator.canShare === 'function' && navigator.share) {
    try {
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: filename });
        return { method: 'share', cancelled: false };
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        return { method: 'share', cancelled: true };
      }
      // Fall through to anchor download if share fails for another reason
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
  return { method: 'download', cancelled: false };
}

export function formatBackupFilename(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `ankiclone-backup-${y}-${m}-${d}-${hh}${mm}.json`;
}
