#!/usr/bin/env node
/**
 * Zero-dependency CLI converter for classic Anki .apkg files (collection.anki21 / collection.anki2)
 * using Node.js 26's built-in node:sqlite and node:zlib.
 *
 * Usage:
 *   node tools/convert_apkg.mjs <input.apkg> [options]
 *
 * Options:
 *   --out <path>         Output file path (default: <input-basename>.json or .tsv)
 *   --format json|tsv    Output format (default: json)
 *   --front <indices>    0-based field index(es) for front, comma-separated (e.g. 1 or 1,2)
 *   --back <indices>     0-based field index(es) for back, comma-separated (e.g. 2,3,4,5)
 *   --sep <kind>         Field separator: blank|newline|divider|dash (default: blank)
 *   --labels             Prefix fields with their Anki field names
 *   --deck <name>        Override output deck name
 *   --map-intervals      Map existing Anki review intervals onto nearest ladder stage
 *   --keep-html          Do not strip HTML / [sound:...] tags
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_INTERVALS_MS, mapDaysToStage } from '../js/scheduler.js';
import { buildBackupPayload, serializeTsv } from '../js/backup.js';
import { cleanAnkiHtml } from '../js/importer.js';
import { guessAnkiFields, joinCardFields, FIELD_SEPARATORS } from '../js/ankiFields.js';

/**
 * Minimal ZIP reader supporting Store (method 0) and Deflate (method 8).
 */
export function parseZipEntries(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const entries = new Map();

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end
  let eocdOff = -1;
  const minOff = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff === -1) {
    throw new Error('Invalid ZIP/.apkg file: End of Central Directory not found.');
  }

  const totalEntries = buf.readUInt16LE(eocdOff + 10);
  let cdOff = buf.readUInt32LE(eocdOff + 16);

  for (let i = 0; i < totalEntries; i++) {
    if (cdOff + 46 > buf.length || buf.readUInt32LE(cdOff) !== 0x02014b50) {
      throw new Error('Invalid ZIP/.apkg file: corrupt central directory header.');
    }
    const method = buf.readUInt16LE(cdOff + 10);
    const compSize = buf.readUInt32LE(cdOff + 20);
    const nameLen = buf.readUInt16LE(cdOff + 28);
    const extraLen = buf.readUInt16LE(cdOff + 30);
    const commentLen = buf.readUInt16LE(cdOff + 32);
    const localHeaderOff = buf.readUInt32LE(cdOff + 42);
    const name = buf.subarray(cdOff + 46, cdOff + 46 + nameLen).toString('utf8');
    cdOff += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOff + 30 > buf.length || buf.readUInt32LE(localHeaderOff) !== 0x04034b50) {
      throw new Error(`Invalid ZIP/.apkg file: corrupt local header for "${name}".`);
    }
    const lhNameLen = buf.readUInt16LE(localHeaderOff + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOff + 28);
    const dataStart = localHeaderOff + 30 + lhNameLen + lhExtraLen;
    const compData = buf.subarray(dataStart, dataStart + compSize);

    entries.set(name, {
      name,
      method,
      readData() {
        if (method === 0) return Buffer.from(compData);
        if (method === 8) return zlib.inflateRawSync(compData);
        throw new Error(`Unsupported ZIP compression method ${method} for "${name}".`);
      },
    });
  }

  return entries;
}

export function convertApkgBuffer(apkgBuffer, options = {}) {
  const {
    frontIdx: explicitFrontIdx = null,
    backIdx: explicitBackIdx = null,
    frontIndices: explicitFrontIndices = null,
    backIndices: explicitBackIndices = null,
    separator = '\n\n',
    includeLabels = false,
    deckName: overrideDeckName = null,
    mapIntervals = false,
    keepHtml = false,
    intervals = [...DEFAULT_INTERVALS_MS],
    now = Date.now(),
  } = options;

  const entries = parseZipEntries(apkgBuffer);

  let dbEntry = null;
  if (entries.has('collection.anki21')) {
    dbEntry = entries.get('collection.anki21');
  } else if (entries.has('collection.anki2')) {
    dbEntry = entries.get('collection.anki2');
  } else if (entries.has('collection.anki21b')) {
    throw new Error(
      'This .apkg uses Zstandard compression (collection.anki21b). Please use the browser-based converter.html tool instead.'
    );
  } else {
    throw new Error('No Anki SQLite database found in .apkg archive.');
  }

  const dbBytes = dbEntry.readData();
  const tmpFile = path.join(os.tmpdir(), `ankiclone-conv-${process.pid}-${Date.now()}.sqlite`);
  fs.writeFileSync(tmpFile, dbBytes);

  let db;
  try {
    db = new DatabaseSync(tmpFile, { readOnly: true });

    let detectedDeckName = overrideDeckName || 'Imported Anki Deck';
    if (!overrideDeckName) {
      try {
        const colRow = db.prepare('SELECT decks FROM col LIMIT 1').get();
        if (colRow && colRow.decks) {
          const decksObj = JSON.parse(colRow.decks);
          const names = Object.values(decksObj)
            .map((d) => d.name)
            .filter((n) => n && n !== 'Default');
          if (names.length > 0) detectedDeckName = names[0];
        }
      } catch {
        // ignore
      }
    }

    const cardByNote = new Map();
    try {
      const cardRows = db.prepare('SELECT nid, ivl, type FROM cards').all();
      for (const r of cardRows) {
        const key = String(r.nid);
        const ivl = Number(r.ivl) || 0;
        const prev = cardByNote.get(key);
        if (!prev || ivl > prev.ivl) {
          cardByNote.set(key, { ivl, type: Number(r.type) || 0 });
        }
      }
    } catch {
      // ignore
    }

    const noteRows = db.prepare('SELECT id, flds FROM notes').all();
    const parsedNotes = noteRows.map((n) => ({
      id: n.id,
      fields: String(n.flds ?? '').split('\x1f'),
    }));

    let fieldNames = [];
    let templates = [];
    try {
      const colModelsRow = db.prepare('SELECT models FROM col LIMIT 1').get();
      if (colModelsRow && colModelsRow.models) {
        const modelsObj = JSON.parse(colModelsRow.models);
        const firstModel = Object.values(modelsObj)[0];
        if (firstModel) {
          fieldNames = Array.isArray(firstModel.flds) ? firstModel.flds.map((f) => f.name) : [];
          templates = Array.isArray(firstModel.tmpls) ? firstModel.tmpls : [];
        }
      }
    } catch {
      // models column optional in simplified test DBs
    }

    const maxFields = parsedNotes.reduce((m, n) => Math.max(m, n.fields.length), 2);
    if (fieldNames.length < maxFields) {
      fieldNames = Array.from({ length: maxFields }, (_, i) => fieldNames[i] || `Field ${i + 1}`);
    }

    const cleanFn = keepHtml ? (s) => String(s ?? '') : cleanAnkiHtml;
    const guessed = guessAnkiFields(parsedNotes, fieldNames, templates, cleanFn);

    const frontIndices = Array.isArray(explicitFrontIndices) && explicitFrontIndices.length > 0
      ? explicitFrontIndices
      : explicitFrontIdx !== null && explicitFrontIdx !== undefined
        ? [explicitFrontIdx]
        : guessed.frontIndices;

    const backIndices = Array.isArray(explicitBackIndices) && explicitBackIndices.length > 0
      ? explicitBackIndices
      : explicitBackIdx !== null && explicitBackIdx !== undefined
        ? [explicitBackIdx]
        : guessed.backIndices;

    const deckId = `deck_anki_${now.toString(36)}`;
    const deck = {
      id: deckId,
      name: detectedDeckName,
      description: 'Converted from Anki .apkg via CLI',
      dailyNewLimit: null,
      newIntroducedDate: null,
      newIntroducedCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    const joinOpts = { cleanFn, separator, includeLabels, fieldNames };
    const cards = [];
    for (let i = 0; i < parsedNotes.length; i++) {
      const n = parsedNotes[i];
      const front = joinCardFields(n.fields, frontIndices, joinOpts);
      const back = joinCardFields(n.fields, backIndices, joinOpts);
      if (!front && !back) continue;

      const cardInfo = cardByNote.get(String(n.id));
      let status = 'new';
      let stage = 0;
      let dueAt = null;
      if (mapIntervals && cardInfo && cardInfo.ivl !== 0) {
        stage = mapDaysToStage(cardInfo.ivl, intervals);
        status = 'learning';
        dueAt = now + intervals[stage];
      }

      cards.push({
        id: `card_${crypto.randomUUID()}`,
        deckId,
        front,
        back,
        status,
        stage,
        dueAt,
        reps: status === 'learning' ? 1 : 0,
        lapses: 0,
        lastReviewedAt: null,
        createdAt: now + i,
        updatedAt: now,
      });
    }

    return {
      sourceDb: dbEntry.name,
      deck,
      cards,
      payload: buildBackupPayload({
        settings: {
          intervals,
          dailyNewLimit: 20,
          theme: 'system',
          lastBackupAt: null,
          backupReminderDays: 14,
        },
        decks: [deck],
        cards,
        reviews: [],
      }, now),
    };
  } finally {
    if (db) db.close();
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup error
    }
  }
}

function parseIndexList(raw) {
  return String(raw)
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0);
}

function parseArgs(argv) {
  const opts = {
    input: null,
    out: null,
    format: 'json',
    frontIndices: null,
    backIndices: null,
    separator: '\n\n',
    includeLabels: false,
    deckName: null,
    mapIntervals: false,
    keepHtml: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') opts.out = argv[++i];
    else if (arg === '--format') opts.format = (argv[++i] || 'json').toLowerCase();
    else if (arg === '--front') opts.frontIndices = parseIndexList(argv[++i]);
    else if (arg === '--back') opts.backIndices = parseIndexList(argv[++i]);
    else if (arg === '--sep') {
      const key = (argv[++i] || 'blank').toLowerCase();
      opts.separator = FIELD_SEPARATORS[key]?.value ?? '\n\n';
    } else if (arg === '--labels') opts.includeLabels = true;
    else if (arg === '--deck') opts.deckName = argv[++i];
    else if (arg === '--map-intervals') opts.mapIntervals = true;
    else if (arg === '--keep-html') opts.keepHtml = true;
    else if (arg === '-h' || arg === '--help') {
      console.log(`Usage: node tools/convert_apkg.mjs <input.apkg> [--out file] [--format json|tsv] [--front 1] [--back 2,3,4,5] [--sep blank|newline|divider|dash] [--labels] [--deck name] [--map-intervals] [--keep-html]`);
      process.exit(0);
    } else if (!arg.startsWith('-') && !opts.input) {
      opts.input = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

// Run as CLI only when executed directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (!opts.input) {
      console.error('Error: missing input .apkg file path. Use --help for usage.');
      process.exit(1);
    }
    if (opts.format !== 'json' && opts.format !== 'tsv') {
      console.error('Error: --format must be "json" or "tsv".');
      process.exit(1);
    }

    const apkgBuf = fs.readFileSync(opts.input);
    const result = convertApkgBuffer(apkgBuf, {
      frontIndices: opts.frontIndices,
      backIndices: opts.backIndices,
      separator: opts.separator,
      includeLabels: opts.includeLabels,
      deckName: opts.deckName,
      mapIntervals: opts.mapIntervals,
      keepHtml: opts.keepHtml,
    });

    const base = opts.input.replace(/\.apkg$/i, '');
    const outPath = opts.out || (opts.format === 'json' ? `${base}.ankiclone.json` : `${base}.tsv`);
    const output =
      opts.format === 'json'
        ? JSON.stringify(result.payload, null, 2)
        : serializeTsv(result.cards);

    fs.writeFileSync(outPath, output, 'utf8');
    console.log(
      `Converted ${result.cards.length} card(s) from ${result.sourceDb} -> ${outPath} (${opts.format.toUpperCase()})`
    );
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}
