import { cleanAnkiHtml } from './importer.js';

const SPECIAL_TEMPLATE_FIELDS = new Set([
  'frontside',
  'tags',
  'type',
  'deck',
  'subdeck',
  'card',
  'cardflag',
]);

const SKIP_FIELD_NAME_RE =
  /^(id|nid|guid|uid|index|idx|rank|freq|frequency|num|number|order|sort|audio|sound|image|img|pic|picture|media|tags?|source|url|link)$/i;

const FRONT_NAME_RE =
  /(front|word|term|question|expression|vocab|spanish|japanese|korean|chinese|french|german|italian|portuguese|russian|arabic|target|prompt|kanji|hanzi)/i;

const BACK_NAME_RE =
  /(back|english|meaning|translation|definition|answer|gloss|reading|hint)/i;

const NUMERIC_ID_RE = /^\s*#?\d+(?:[.,:/-]\d+)*\s*$/;

/**
 * Extract field names referenced inside an Anki qfmt/afmt template string.
 * Ignores conditionals (#, ^, /), strips filter prefixes (hint:, furigana:, type:, etc.),
 * and excludes built-in special fields like FrontSide and Tags.
 */
export function extractTemplateFields(templateStr) {
  if (typeof templateStr !== 'string' || !templateStr) return [];
  const fields = [];
  const seen = new Set();
  const re = /\{\{([^}]+)\}\}/g;
  let match;
  while ((match = re.exec(templateStr)) !== null) {
    let raw = match[1].trim();
    if (!raw) continue;
    // Skip conditional openers/closers
    if (raw.startsWith('#') || raw.startsWith('^') || raw.startsWith('/')) continue;
    // Strip filter prefixes like "hint:", "furigana:", "type:", "edit:", "text:"
    if (raw.includes(':')) {
      const parts = raw.split(':');
      raw = parts[parts.length - 1].trim();
    }
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (SPECIAL_TEMPLATE_FIELDS.has(lower)) continue;
    if (!seen.has(lower)) {
      seen.add(lower);
      fields.push(raw);
    }
  }
  return fields;
}

/**
 * Generate concise single-line sample snippets for each field index so dropdowns
 * show real preview values (e.g. 'Field 2 — "el tiempo"').
 */
export function getFieldSamples(notes, fieldCount, cleanFn = cleanAnkiHtml) {
  const limit = Math.min(notes.length, 30);
  const samples = [];
  for (let idx = 0; idx < fieldCount; idx++) {
    let found = '';
    for (let i = 0; i < limit; i++) {
      const raw = notes[i]?.fields?.[idx] ?? '';
      const cleaned = cleanFn(raw).replace(/\s+/g, ' ').trim();
      if (cleaned) {
        found = cleaned.length > 28 ? `${cleaned.slice(0, 27)}…` : cleaned;
        break;
      }
    }
    samples.push(found);
  }
  return samples;
}

/**
 * Inspect sample notes and Anki note templates to pick the most likely Front and Back
 * field indices, automatically skipping numeric IDs, constant metadata, and media-only columns.
 */
export function guessAnkiFields(notes, fieldNames, templates = [], cleanFn = cleanAnkiHtml) {
  const fieldCount = Math.max(fieldNames?.length ?? 0, 2);
  const sampleSize = Math.min(notes.length, 50);

  const stats = Array.from({ length: fieldCount }, (_, idx) => {
    const name = String(fieldNames?.[idx] ?? `Field ${idx + 1}`).trim();
    let nonEmpty = 0;
    let numericCount = 0;
    let totalLen = 0;
    const valueCounts = new Map();

    for (let i = 0; i < sampleSize; i++) {
      const raw = notes[i]?.fields?.[idx] ?? '';
      const cleaned = cleanFn(raw).trim();
      if (!cleaned) continue;
      nonEmpty++;
      totalLen += cleaned.length;
      if (NUMERIC_ID_RE.test(cleaned)) numericCount++;
      valueCounts.set(cleaned, (valueCounts.get(cleaned) ?? 0) + 1);
    }

    let maxSame = 0;
    for (const c of valueCounts.values()) {
      if (c > maxSame) maxSame = c;
    }

    const nonEmptyRatio = sampleSize > 0 ? nonEmpty / sampleSize : 0;
    const numericRatio = nonEmpty > 0 ? numericCount / nonEmpty : 0;
    const constantRatio = nonEmpty > 0 ? maxSame / nonEmpty : 0;
    const avgLen = nonEmpty > 0 ? totalLen / nonEmpty : 0;
    const isMediaOrEmpty = nonEmpty === 0;
    const isNumericOnly = nonEmpty > 0 && numericRatio >= 0.8;
    const isConstant = nonEmpty >= 3 && constantRatio >= 0.8;
    const badName = SKIP_FIELD_NAME_RE.test(name);

    return {
      idx,
      name,
      nonEmpty,
      nonEmptyRatio,
      numericRatio,
      constantRatio,
      avgLen,
      isMediaOrEmpty,
      isNumericOnly,
      isConstant,
      badName,
      isUsable: !isMediaOrEmpty && !isNumericOnly && !isConstant,
    };
  });

  const findFieldIndexByName = (targetName) => {
    const lower = targetName.toLowerCase();
    for (let i = 0; i < fieldNames.length; i++) {
      if (String(fieldNames[i] ?? '').trim().toLowerCase() === lower) return i;
    }
    return -1;
  };

  let frontIdx = -1;
  let backIdx = -1;
  const frontIndices = [];
  const backIndices = [];

  // Step A: Prefer actual Anki card template fields (qfmt / afmt) when available
  if (Array.isArray(templates) && templates.length > 0 && templates[0]) {
    const qFields = extractTemplateFields(templates[0].qfmt || '');
    const aFields = extractTemplateFields(templates[0].afmt || '');

    for (const fName of qFields) {
      const idx = findFieldIndexByName(fName);
      if (idx >= 0 && stats[idx]?.isUsable && !frontIndices.includes(idx)) {
        frontIndices.push(idx);
      }
    }

    for (const fName of aFields) {
      const idx = findFieldIndexByName(fName);
      if (idx >= 0 && stats[idx]?.isUsable && !frontIndices.includes(idx) && !backIndices.includes(idx)) {
        backIndices.push(idx);
      }
    }

    if (frontIndices.length > 0) frontIdx = frontIndices[0];
    if (backIndices.length > 0) backIdx = backIndices[0];
  }

  // Step B: Smart content + field-name heuristic fallback
  const usable = stats.filter((s) => s.isUsable && !s.badName);
  const pool = usable.length > 0 ? usable : stats.filter((s) => s.isUsable);

  if (frontIdx === -1) {
    const namedFront = pool.find((s) => FRONT_NAME_RE.test(s.name));
    if (namedFront) {
      frontIdx = namedFront.idx;
    } else if (pool.length > 0) {
      frontIdx = pool[0].idx;
    }
  }

  if (backIdx === -1) {
    const remaining = pool.filter((s) => s.idx !== frontIdx);
    const namedBack = remaining.find((s) => BACK_NAME_RE.test(s.name));
    if (namedBack) {
      backIdx = namedBack.idx;
    } else if (remaining.length > 0) {
      backIdx = remaining[0].idx;
    }
  }

  // Final safe fallbacks
  if (frontIdx === -1) frontIdx = 0;
  if (backIdx === -1 || backIdx === frontIdx) {
    const fallback = stats.find((s) => s.idx !== frontIdx && !s.isMediaOrEmpty);
    backIdx = fallback ? fallback.idx : Math.min(1, fieldCount - 1);
  }

  if (frontIndices.length === 0) frontIndices.push(frontIdx);
  if (backIndices.length === 0) backIndices.push(backIdx);

  return { frontIdx, backIdx, frontIndices, backIndices };
}

export const FIELD_SEPARATORS = Object.freeze({
  blank: { label: 'Blank line', value: '\n\n' },
  newline: { label: 'New line', value: '\n' },
  divider: { label: 'Divider line (---)', value: '\n---\n' },
  dash: { label: 'Inline dash ( — )', value: ' — ' },
});

/**
 * Join multiple selected field indices into a single clean text string.
 * Skips empty values so there are never stray or doubled separators.
 */
export function joinCardFields(
  rawFields,
  indices,
  { cleanFn = cleanAnkiHtml, separator = '\n\n', includeLabels = false, fieldNames = [] } = {}
) {
  if (!Array.isArray(rawFields) || !Array.isArray(indices) || indices.length === 0) return '';
  const parts = [];
  for (const idx of indices) {
    const raw = rawFields[idx] ?? '';
    const text = (cleanFn ? cleanFn(raw) : String(raw)).trim();
    if (!text) continue;
    if (includeLabels && fieldNames[idx]) {
      parts.push(`${fieldNames[idx]}: ${text}`);
    } else {
      parts.push(text);
    }
  }
  return parts.join(separator);
}
