import { APP_ID, validateBackup } from './backup.js';

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
};

export function decodeHtmlEntities(str) {
  return String(str ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, ent) => {
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const code = parseInt(ent.slice(2), 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    if (ent.startsWith('#')) {
      const code = parseInt(ent.slice(1), 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, ent) ? NAMED_ENTITIES[ent] : full;
  });
}

/**
 * Clean Anki HTML & [sound:...] tags into crisp plain multiline text while preserving Unicode.
 */
export function cleanAnkiHtml(text) {
  let s = String(text ?? '');
  // Strip Anki audio/media markers
  s = s.replace(/\[sound:[^\]]*\]/gi, '');
  // Convert line-breaking HTML tags to newlines without doubling </div><br>
  s = s.replace(/<\/(?:div|p|li|tr|h[1-6])>\s*<br\s*\/?>/gi, '\n');
  s = s.replace(/<br\s*\/?>\s*<(?:div|p|li|tr|h[1-6])(?:\s[^>]*)?>/gi, '\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(?:div|p|li|tr|h[1-6])>/gi, '\n');
  s = s.replace(/<(?:div|p|li|tr|h[1-6])(?:\s[^>]*)?>/gi, '\n');
  // Strip remaining HTML tags
  s = s.replace(/<style[\s\S]*?<\/style>/gi, '');
  s = s.replace(/<script[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<[^>]+>/g, '');
  // Decode entities
  s = decodeHtmlEntities(s);
  // Normalize whitespace/newlines cleanly
  s = s.replace(/\r\n|\r/g, '\n');
  s = s
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, '').replace(/^[ \t]+/g, ''))
    .join('\n');
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  return s;
}

/**
 * Unescape literal \n / \t / \\ produced by our TSV exporter.
 */
export function unescapeTsvField(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/\\(n|t|\\)/g, (_, ch) => {
    if (ch === 'n') return '\n';
    if (ch === 't') return '\t';
    return '\\';
  });
}

/**
 * Strip UTF-8 BOM if present.
 */
export function stripBom(text) {
  if (typeof text !== 'string') return '';
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * RFC-4180 compliant delimited text parser supporting quoted fields, escaped quotes (""),
 * multiline cells inside quotes, CRLF/LF, and custom delimiters (comma, tab, semicolon).
 */
export function parseDelimited(inputText, delimiter = ',') {
  const text = stripBom(inputText);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < len && text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else {
        field += ch;
        i++;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i++;
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      field = '';
      i++;
      continue;
    }

    if (ch === '\r') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
      i += i + 1 < len && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }

    if (ch === '\n') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
      i++;
      continue;
    }

    field += ch;
    i++;
  }

  if (inQuotes) {
    throw new Error('Malformed quoted field: missing closing quote (").');
  }

  // Push trailing field/row if non-empty
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // Filter completely blank rows
  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

/**
 * Parse Anki plain-text export metadata headers (#separator:, #html:, #columns:, etc.)
 * and return cleaned body text + detected metadata.
 */
export function parseAnkiHeaders(rawText) {
  const text = stripBom(rawText);
  const lines = text.split(/\r\n|\r|\n/);
  let isAnkiText = false;
  let delimiter = null;
  let htmlMode = false;
  let columns = null;
  let bodyStart = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('#')) {
      bodyStart = i;
      break;
    }
    const lower = line.toLowerCase();
    if (lower.startsWith('#separator:')) {
      isAnkiText = true;
      const val = line.slice('#separator:'.length).trim().toLowerCase();
      if (val === 'tab' || val === '\\t') delimiter = '\t';
      else if (val === 'comma' || val === ',') delimiter = ',';
      else if (val === 'semicolon' || val === ';') delimiter = ';';
      else if (val === 'pipe' || val === '|') delimiter = '|';
      else if (val === 'space' || val === ' ') delimiter = ' ';
      else if (val === 'colon' || val === ':') delimiter = ':';
    } else if (lower.startsWith('#html:')) {
      isAnkiText = true;
      htmlMode = line.slice('#html:'.length).trim().toLowerCase() === 'true';
    } else if (lower.startsWith('#columns:')) {
      isAnkiText = true;
      const colVal = line.slice('#columns:'.length).trim();
      columns = colVal ? colVal.split(/\t|,/) : null;
    } else if (
      lower.startsWith('#deck:') ||
      lower.startsWith('#notetype:') ||
      lower.startsWith('#tags:') ||
      lower.startsWith('#deck column:') ||
      lower.startsWith('#notetype column:') ||
      lower.startsWith('#tags column:') ||
      lower.startsWith('#guid column:')
    ) {
      isAnkiText = true;
    } else {
      // Unrecognized leading '#' line belongs to actual card data (e.g. "#1,one")
      bodyStart = i;
      break;
    }
    bodyStart = i + 1;
  }

  return {
    isAnkiText,
    delimiter,
    htmlMode,
    columns,
    body: lines.slice(bodyStart).join('\n'),
  };
}

/**
 * Heuristic delimiter detection for CSV/TSV text.
 */
export function detectDelimiter(text, filename = '') {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.tsv')) return '\t';
  if (lower.endsWith('.csv')) return ',';

  const sample = stripBom(text)
    .split(/\r\n|\r|\n/)
    .filter((l) => l.trim() && !l.startsWith('#'))
    .slice(0, 10)
    .join('\n');

  const count = (ch) => {
    let n = 0;
    let inQ = false;
    for (let i = 0; i < sample.length; i++) {
      if (sample[i] === '"') inQ = !inQ;
      else if (!inQ && sample[i] === ch) n++;
    }
    return n;
  };

  const tabs = count('\t');
  const commas = count(',');
  const semis = count(';');

  if (tabs >= commas && tabs >= semis && tabs > 0) return '\t';
  if (semis > commas && semis > 0) return ';';
  return ',';
}

const FRONT_HEADER_WORDS = /^(front|word|term|question|prompt|expression|vocab|vocabulary|kanji|hanzi|source)$/i;
const BACK_HEADER_WORDS = /^(back|meaning|translation|answer|definition|english|gloss|reading|target)$/i;

export function guessHasHeader(rows) {
  if (!rows || rows.length < 2) return false;
  const first = rows[0].map((c) => c.trim());
  return first.some((c) => FRONT_HEADER_WORDS.test(c) || BACK_HEADER_WORDS.test(c));
}

/**
 * Parse any supported import input: native JSON backup/deck, Anki .txt, TSV, or CSV.
 */
export function parseImportInput(rawText, filename = '', forcedDelimiter = null) {
  const text = stripBom(rawText);
  if (!text.trim()) {
    return { ok: false, error: 'Input is empty.', format: null, rows: [] };
  }

  const lowerName = filename.toLowerCase();
  const trimmed = text.trim();
  const looksLikeJson = lowerName.endsWith('.json') || trimmed.startsWith('{') || trimmed.startsWith('[');

  if (looksLikeJson) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return { ok: false, error: `Invalid JSON: ${err.message}`, format: 'json', rows: [] };
    }

    // Native AnkiClone full backup format
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.app === APP_ID) {
      const check = validateBackup(parsed);
      if (!check.ok) {
        return {
          ok: false,
          error: `Invalid AnkiClone JSON: ${check.errors.join(' ')}`,
          format: 'ankiclone-json',
          rows: [],
        };
      }
      return {
        ok: true,
        format: 'ankiclone-json',
        nativeData: parsed,
        summary: check.summary,
        rows: parsed.cards.map((c) => [c.front, c.back]),
        headers: ['Front', 'Back'],
        hasHeaderGuess: false,
        htmlModeGuess: false,
        delimiter: null,
      };
    }

    // Simple JSON array of {front, back} cards
    if (Array.isArray(parsed)) {
      const rows = [];
      for (const item of parsed) {
        if (item && typeof item === 'object' && ('front' in item || 'back' in item)) {
          rows.push([String(item.front ?? ''), String(item.back ?? '')]);
        }
      }
      if (rows.length === 0) {
        return {
          ok: false,
          error: 'JSON array must contain objects with "front" and "back" fields.',
          format: 'json',
          rows: [],
        };
      }
      return {
        ok: true,
        format: 'json-cards',
        rows,
        headers: ['Front', 'Back'],
        hasHeaderGuess: false,
        htmlModeGuess: false,
        delimiter: null,
      };
    }

    return {
      ok: false,
      error: 'Unsupported JSON format. Expected an AnkiClone backup/export JSON or an array of {front, back} objects.',
      format: 'json',
      rows: [],
    };
  }

  // Delimited text / Anki .txt
  const anki = parseAnkiHeaders(text);
  const delimiter = forcedDelimiter || anki.delimiter || detectDelimiter(anki.body, filename);

  let rows;
  if (delimiter === '\t') {
    // For TSV / Anki tab-separated text, avoid RFC-4180 stripping leading literal quotes
    // like `"hola" means hello`. Only treat a cell as quoted if the entire cell is wrapped in quotes.
    rows = stripBom(anki.body)
      .split(/\r\n|\r|\n/)
      .map((line) =>
        line.split('\t').map((cell) => {
          if (cell.length >= 2 && cell.startsWith('"') && cell.endsWith('"')) {
            const inner = cell.slice(1, -1);
            if (!inner.replace(/""/g, '').includes('"')) {
              return inner.replace(/""/g, '"');
            }
          }
          return cell;
        })
      )
      .filter((r) => r.some((cell) => cell.trim() !== ''));
  } else {
    try {
      rows = parseDelimited(anki.body, delimiter);
    } catch (err) {
      return { ok: false, error: err.message, format: anki.isAnkiText ? 'anki-txt' : 'delimited', rows: [] };
    }
  }

  if (rows.length === 0) {
    return { ok: false, error: 'No non-empty rows found in input.', format: anki.isAnkiText ? 'anki-txt' : 'delimited', rows: [] };
  }

  const maxCols = rows.reduce((m, r) => Math.max(m, r.length), 0);
  const hasHeaderGuess = anki.isAnkiText ? false : guessHasHeader(rows);
  const headers = anki.columns && anki.columns.length >= maxCols
    ? anki.columns
    : hasHeaderGuess
      ? rows[0].map((c, idx) => c.trim() || `Column ${idx + 1}`)
      : Array.from({ length: maxCols }, (_, idx) => `Column ${idx + 1}`);

  const format = anki.isAnkiText ? 'anki-txt' : delimiter === '\t' ? 'tsv' : 'csv';

  return {
    ok: true,
    format,
    delimiter,
    rows,
    headers,
    maxCols,
    hasHeaderGuess,
    htmlModeGuess: anki.htmlMode || /<(?:br|div|p|b|i|span|font|img|table)\b/i.test(anki.body) || /\[sound:/i.test(anki.body),
  };
}

/**
 * Plan which cards to insert, update, or skip based on duplicateMode:
 * - 'skip': ignore duplicates (matching trimmed front text)
 * - 'update': update the back text of existing matching card (preserving scheduling!)
 * - 'keep': import every row including duplicates
 */
export function planCardImport(parsedCards, existingDeckCards, duplicateMode = 'skip') {
  const existingByFront = new Map();
  for (const c of existingDeckCards) {
    const key = String(c.front ?? '').trim();
    if (key && !existingByFront.has(key)) {
      existingByFront.set(key, c);
    }
  }

  const seenInBatch = new Set();
  const toInsert = [];
  const toUpdate = [];
  let skipped = 0;

  for (const item of parsedCards) {
    const front = String(item.front ?? '').trim();
    const back = String(item.back ?? '').trim();
    if (!front && !back) {
      skipped++;
      continue;
    }

    const key = front;
    if (duplicateMode === 'keep') {
      toInsert.push({ ...item, front, back });
      continue;
    }

    if (key && seenInBatch.has(key)) {
      if (duplicateMode === 'update') {
        const prevInsert = toInsert.find((c) => c.front === key);
        if (prevInsert) {
          prevInsert.back = back;
        } else {
          const prevUpdate = toUpdate.find((c) => String(c.front ?? '').trim() === key);
          if (prevUpdate) prevUpdate.back = back;
        }
      }
      skipped++;
      continue;
    }

    if (key) seenInBatch.add(key);

    const existing = key ? existingByFront.get(key) : null;
    if (existing) {
      if (duplicateMode === 'update') {
        toUpdate.push({
          ...existing,
          back,
        });
      } else {
        skipped++;
      }
    } else {
      toInsert.push({ ...item, front, back });
    }
  }

  return {
    toInsert,
    toUpdate,
    skipped,
  };
}
