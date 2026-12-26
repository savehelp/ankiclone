import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

import {
  MS,
  DEFAULT_INTERVALS_MS,
  parseDuration,
  formatDuration,
  validateIntervals,
  getLocalDateKey,
  getButtonPreviews,
  computeReview,
  selectNextCard,
  getDeckStats,
  mapDaysToStage,
  getStartOfLocalDayMs,
  summarizeTodayReviews,
  MAX_REVIEW_DURATION_MS,
  DEFAULT_PACE_MS_PER_CARD,
  estimateDeckPaceByDeck,
  estimateDeckTimeSpentByDeck,
  estimateDeckTimeLeftMs,
  formatTimeLeft,
} from '../js/scheduler.js';

import {
  buildBackupPayload,
  validateBackup,
  serializeCsv,
  serializeTsv,
} from '../js/backup.js';

import {
  cleanAnkiHtml,
  decodeHtmlEntities,
  parseDelimited,
  parseImportInput,
  planCardImport,
} from '../js/importer.js';

import { convertApkgBuffer } from '../tools/convert_apkg.mjs';
import { guessAnkiFields, joinCardFields } from '../js/ankiFields.js';
import { isNewerBuildAvailable } from '../js/updater.js';
import { createStudySession } from '../js/ui/study.js';

// ─── 1. Duration Parsing & Formatting ────────────────────────────────────────

test('duration parsing & formatting round-trips', () => {
  assert.equal(parseDuration('1m'), MS.MINUTE);
  assert.equal(parseDuration('10m'), 10 * MS.MINUTE);
  assert.equal(parseDuration('1h'), MS.HOUR);
  assert.equal(parseDuration('1d'), MS.DAY);
  assert.equal(parseDuration('3d'), 3 * MS.DAY);
  assert.equal(parseDuration('1w'), 7 * MS.DAY);
  assert.equal(parseDuration('1mo'), 30 * MS.DAY);
  assert.equal(parseDuration('1y'), 365 * MS.DAY);
  assert.equal(parseDuration('1.5h'), 90 * MS.MINUTE);

  assert.equal(parseDuration('0d'), null);
  assert.equal(parseDuration('-5m'), null);
  assert.equal(parseDuration('abc'), null);
  assert.equal(parseDuration(''), null);

  for (const ms of DEFAULT_INTERVALS_MS) {
    const label = formatDuration(ms);
    assert.equal(parseDuration(label), ms, `Round-trip failed for ${ms} -> ${label}`);
  }
});

test('validateIntervals rejects invalid ladders and sorts ascending', () => {
  assert.equal(validateIntervals([]).ok, false);
  assert.equal(validateIntervals([0, 60000]).ok, false);
  assert.equal(validateIntervals([-100]).ok, false);
  const res = validateIntervals([86400000, 60000, 3600000]);
  assert.equal(res.ok, true);
  assert.deepEqual(res.intervals, [60000, 3600000, 86400000]);
});

// ─── 2. Deterministic 5-Button Scheduler ─────────────────────────────────────

test('5-button transitions clamp cleanly at 0 and final stage with strict timestamps', () => {
  const ladder = [...DEFAULT_INTERVALS_MS];
  const last = ladder.length - 1;
  const now = 1_700_000_000_000;

  // New card at stage 0
  const newCard = {
    id: 'c1',
    deckId: 'd1',
    front: '犬',
    back: 'dog',
    status: 'new',
    stage: 0,
    dueAt: null,
    reps: 0,
    lapses: 0,
  };

  const previews = getButtonPreviews(newCard, ladder);
  assert.equal(previews.length, 5);
  assert.deepEqual(
    previews.map((p) => p.nextStage),
    [0, 0, 0, 1, 2]
  );

  // +1 from stage 0 -> stage 1 (10m)
  const r1 = computeReview(newCard, 1, ladder, now);
  assert.equal(r1.updatedCard.status, 'learning');
  assert.equal(r1.updatedCard.stage, 1);
  assert.equal(r1.updatedCard.dueAt, now + 10 * MS.MINUTE);
  assert.equal(r1.updatedCard.reps, 1);
  assert.equal(r1.updatedCard.lapses, 0);

  // +2 from stage 1 -> stage 3 (strict 24h = 86,400,000 ms)
  const r2 = computeReview(r1.updatedCard, 2, ladder, now);
  assert.equal(r2.updatedCard.stage, 3);
  assert.equal(r2.updatedCard.dueAt, now + MS.DAY);

  // Stay at stage 3 -> repeats 1d
  const rStay = computeReview(r2.updatedCard, 0, ladder, now);
  assert.equal(rStay.updatedCard.stage, 3);
  assert.equal(rStay.updatedCard.dueAt, now + MS.DAY);

  // -1 from stage 3 -> stage 2 (1h), increments lapses
  const rBack1 = computeReview(r2.updatedCard, -1, ladder, now);
  assert.equal(rBack1.updatedCard.stage, 2);
  assert.equal(rBack1.updatedCard.dueAt, now + MS.HOUR);
  assert.equal(rBack1.updatedCard.lapses, 1);

  // -2 from stage 3 -> stage 1 (10m)
  const rBack2 = computeReview(r2.updatedCard, -2, ladder, now);
  assert.equal(rBack2.updatedCard.stage, 1);
  assert.equal(rBack2.updatedCard.dueAt, now + 10 * MS.MINUTE);

  // Final stage repeats indefinitely
  const maxCard = { ...newCard, status: 'learning', stage: last, dueAt: now };
  const rMax = computeReview(maxCard, 2, ladder, now);
  assert.equal(rMax.updatedCard.stage, last);
  assert.equal(rMax.updatedCard.dueAt, now + 365 * MS.DAY);

  // Ladder shrinking clamps safely without crashing
  const shortLadder = [MS.MINUTE, MS.HOUR];
  const rShrunk = computeReview(maxCard, 0, shortLadder, now);
  assert.equal(rShrunk.updatedCard.stage, 1);
  assert.equal(rShrunk.updatedCard.dueAt, now + MS.HOUR);
});

test('queue always prioritizes due cards before new cards and enforces daily new limit', () => {
  const now = 1_766_700_000_000;
  const today = getLocalDateKey(now);

  const deck = {
    id: 'd1',
    name: 'Test',
    dailyNewLimit: 2,
    newIntroducedDate: today,
    newIntroducedCount: 2,
  };

  const cards = [
    { id: 'new1', deckId: 'd1', front: 'a', back: '1', status: 'new', stage: 0, dueAt: null, createdAt: 1 },
    { id: 'new2', deckId: 'd1', front: 'b', back: '2', status: 'new', stage: 0, dueAt: null, createdAt: 2 },
    { id: 'due2', deckId: 'd1', front: 'c', back: '3', status: 'learning', stage: 1, dueAt: now - 1000, createdAt: 3 },
    { id: 'due1', deckId: 'd1', front: 'd', back: '4', status: 'learning', stage: 1, dueAt: now - 5000, createdAt: 4 },
    { id: 'future', deckId: 'd1', front: 'e', back: '5', status: 'learning', stage: 2, dueAt: now + 60_000, createdAt: 5 },
  ];

  // Due card comes first (earliest dueAt)
  const q1 = selectNextCard(cards, deck, 20, now, 0);
  assert.equal(q1.card.id, 'due1');
  assert.equal(q1.reason, 'due');
  assert.equal(q1.dueCount, 2);
  assert.equal(q1.newRemainingToday, 0);

  // Remove due cards -> daily limit reached
  const noDue = cards.filter((c) => !c.id.startsWith('due'));
  const q2 = selectNextCard(noDue, deck, 20, now, 0);
  assert.equal(q2.card, null);
  assert.equal(q2.reason, 'new_limit_reached');
  assert.equal(q2.nextDueAt, now + 60_000);

  // Explicit extraNewAllowed unlocks new cards
  const q3 = selectNextCard(noDue, deck, 20, now, 10);
  assert.equal(q3.card.id, 'new1');
  assert.equal(q3.reason, 'new');

  // Next day resets new-card allowance
  const nextDayDeck = { ...deck, newIntroducedDate: '1999-01-01', newIntroducedCount: 99 };
  const q4 = selectNextCard(noDue, nextDayDeck, 20, now, 0);
  assert.equal(q4.card.id, 'new1');
  assert.equal(q4.newRemainingToday, 2);
});

test('mapDaysToStage maps Anki intervals to closest ladder stage', () => {
  assert.equal(mapDaysToStage(0, DEFAULT_INTERVALS_MS), 0);
  assert.equal(mapDaysToStage(1, DEFAULT_INTERVALS_MS), 3); // 1d
  assert.equal(mapDaysToStage(7, DEFAULT_INTERVALS_MS), 5); // 7d
  assert.equal(mapDaysToStage(28, DEFAULT_INTERVALS_MS), 7); // 30d
  assert.equal(mapDaysToStage(400, DEFAULT_INTERVALS_MS), 10); // 365d
});

// ─── 3. Importer: Unicode, CSV, TSV, Anki Text, Duplicates ───────────────────

test('CSV parser handles UTF-8 BOM, Unicode, quotes, commas, and multiline cells', () => {
  const csv = '\uFEFFFront,Back\r\n"こんにちは, 世界","Hello,\n""World"" 🌍"\r\n"café","coffee"\r\n"한국어","Korean"';
  const rows = parseDelimited(csv, ',');
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[1], ['こんにちは, 世界', 'Hello,\n"World" 🌍']);
  assert.deepEqual(rows[2], ['café', 'coffee']);
  assert.deepEqual(rows[3], ['한국어', 'Korean']);
});

test('CSV parser rejects unclosed quoted field', () => {
  assert.throws(() => parseDelimited('"unclosed,value', ','), /quote/i);
});

test('Anki plain-text export parsing and HTML cleaning', () => {
  const ankiTxt = [
    '#separator:tab',
    '#html:true',
    '#deck:Japanese',
    '食べる[sound:taberu.mp3]\t<div>to eat</div><br><i>ichidan verb</i> &amp; more',
    '猫\tcat&nbsp;(<b>neko</b>)',
  ].join('\n');

  const res = parseImportInput(ankiTxt, 'export.txt');
  assert.equal(res.ok, true);
  assert.equal(res.format, 'anki-txt');
  assert.equal(res.htmlModeGuess, true);
  assert.equal(res.rows.length, 2);
  assert.equal(cleanAnkiHtml(res.rows[0][0]), '食べる');
  assert.equal(cleanAnkiHtml(res.rows[0][1]), 'to eat\nichidan verb & more');
  assert.equal(cleanAnkiHtml(res.rows[1][1]), 'cat (neko)');
});

test('duplicate handling modes: skip, update, keep', () => {
  const existing = [
    { id: 'e1', deckId: 'd1', front: '犬', back: 'old dog', status: 'learning', stage: 4, dueAt: 12345 },
  ];
  const incoming = [
    { front: '犬', back: 'new dog' },
    { front: '猫', back: 'cat' },
    { front: '猫', back: 'duplicate cat' },
  ];

  const skipPlan = planCardImport(incoming, existing, 'skip');
  assert.equal(skipPlan.toInsert.length, 1);
  assert.equal(skipPlan.toUpdate.length, 0);
  assert.equal(skipPlan.skipped, 2);

  const updatePlan = planCardImport(incoming, existing, 'update');
  assert.equal(updatePlan.toInsert.length, 1);
  assert.equal(updatePlan.toUpdate.length, 1);
  assert.equal(updatePlan.toUpdate[0].back, 'new dog');
  assert.equal(updatePlan.toUpdate[0].stage, 4); // preserves scheduling!

  const keepPlan = planCardImport(incoming, existing, 'keep');
  assert.equal(keepPlan.toInsert.length, 3);
  assert.equal(keepPlan.skipped, 0);
});

test('CSV and TSV export round-trip cleanly with multiline Unicode', () => {
  const cards = [
    { front: '你好', back: 'hello\nworld' },
    { front: 'a, "b"', back: 'c\td' },
  ];
  const csv = serializeCsv(cards);
  const parsedCsv = parseDelimited(csv, ',');
  assert.equal(parsedCsv.length, 3);
  assert.equal(parsedCsv[1][0], '你好');
  assert.equal(parsedCsv[1][1], 'hello\nworld');
  assert.equal(parsedCsv[2][0], 'a, "b"');

  const tsv = serializeTsv(cards);
  assert.ok(tsv.startsWith('Front\tBack\n'));
  const tsvRes = parseImportInput(tsv, 'deck.tsv');
  assert.equal(tsvRes.ok, true);
  assert.equal(tsvRes.format, 'tsv');
  assert.equal(tsvRes.rows.length, 3);
});

// ─── 4. Full Backup Validation & Round-Trip ──────────────────────────────────

test('backup payload round-trip and strict validation', () => {
  const payload = buildBackupPayload({
    settings: { intervals: [...DEFAULT_INTERVALS_MS], dailyNewLimit: 15, theme: 'dark', lastBackupAt: 1000, backupReminderDays: 7 },
    decks: [{ id: 'd1', name: '日本語', description: '', dailyNewLimit: null, newIntroducedDate: null, newIntroducedCount: 0, createdAt: 1, updatedAt: 1 }],
    cards: [{ id: 'c1', deckId: 'd1', front: '水', back: 'water', status: 'learning', stage: 2, dueAt: 5000, reps: 2, lapses: 0, lastReviewedAt: 1000, createdAt: 1, updatedAt: 1 }],
    reviews: [{ id: 'r1', cardId: 'c1', deckId: 'd1', reviewedAt: 1000, delta: 1, fromStatus: 'new', fromStage: 0, toStage: 2, intervalMs: 3600000, dueAt: 5000 }],
  }, 9999);

  const roundTrip = JSON.parse(JSON.stringify(payload));
  const ok = validateBackup(roundTrip);
  assert.equal(ok.ok, true);
  assert.equal(ok.summary.deckCount, 1);
  assert.equal(ok.summary.cardCount, 1);
  assert.equal(ok.summary.reviewCount, 1);

  // Reject wrong app
  assert.equal(validateBackup({ ...roundTrip, app: 'other' }).ok, false);
  // Reject unsupported schemaVersion
  assert.equal(validateBackup({ ...roundTrip, schemaVersion: 99 }).ok, false);
  // Reject orphan deckId
  assert.equal(
    validateBackup({ ...roundTrip, cards: [{ ...roundTrip.cards[0], deckId: 'missing' }] }).ok,
    false
  );
  // Reject empty intervals
  assert.equal(
    validateBackup({ ...roundTrip, settings: { ...roundTrip.settings, intervals: [] } }).ok,
    false
  );
});

// ─── 5. Scale Benchmark (10,000 Unicode cards) ───────────────────────────────

test('handles 10,000 Unicode cards efficiently across scheduling and full backup', () => {
  const N = 10_000;
  const now = 1_766_700_000_000;
  const deck = { id: 'd_big', name: 'Core 10k', dailyNewLimit: 20, newIntroducedDate: null, newIntroducedCount: 0, createdAt: 1, updatedAt: 1 };
  const cards = Array.from({ length: N }, (_, i) => ({
    id: `c_${i}`,
    deckId: 'd_big',
    front: `単語_${i}_漢字`,
    back: `meaning_${i}_café_한국어`,
    status: i % 3 === 0 ? 'learning' : 'new',
    stage: i % DEFAULT_INTERVALS_MS.length,
    dueAt: i % 3 === 0 ? now + (i - 5000) * 1000 : null,
    reps: i % 3 === 0 ? 3 : 0,
    lapses: 0,
    lastReviewedAt: null,
    createdAt: i,
    updatedAt: i,
  }));

  const t0 = performance.now();
  const stats = getDeckStats(cards, deck, 20, now);
  const next = selectNextCard(cards, deck, 20, now, 0);
  const backup = buildBackupPayload({ settings: { intervals: [...DEFAULT_INTERVALS_MS], dailyNewLimit: 20, theme: 'system' }, decks: [deck], cards, reviews: [] }, now);
  const json = JSON.stringify(backup);
  const parsed = JSON.parse(json);
  const validation = validateBackup(parsed);
  const elapsedMs = performance.now() - t0;

  assert.equal(stats.total, N);
  assert.ok(next.card !== null);
  assert.equal(validation.ok, true);
  assert.equal(validation.summary.cardCount, N);
  assert.ok(elapsedMs < 3000, `Expected <3000ms for 10k card round-trip, got ${elapsedMs.toFixed(0)}ms`);
  console.log(`  [scale] 10,000 cards backup size: ${(json.length / 1024 / 1024).toFixed(2)} MB, total round-trip: ${elapsedMs.toFixed(1)} ms`);
});

// ─── 6. End-to-End .apkg Converter Test ──────────────────────────────────────

function makeSimpleZip(files) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = zlib.deflateRawSync(data);
    const crc = crc32(data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);

    localParts.push(lh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('convertApkgBuffer converts classic collection.anki21 .apkg cleanly', () => {
  const tmpDb = path.join(os.tmpdir(), `ankiclone-test-${process.pid}-${Date.now()}.sqlite`);
  const db = new DatabaseSync(tmpDb);
  db.exec(`
    CREATE TABLE col (decks TEXT);
    CREATE TABLE notes (id INTEGER PRIMARY KEY, flds TEXT);
    CREATE TABLE cards (id INTEGER PRIMARY KEY, nid INTEGER, ivl INTEGER, type INTEGER);
  `);
  db.prepare('INSERT INTO col (decks) VALUES (?)').run(JSON.stringify({ '1': { name: 'Default' }, '42': { name: 'JLPT N5' } }));
  db.prepare('INSERT INTO notes (id, flds) VALUES (?, ?)').run(101, '桜[sound:sakura.mp3]\x1f<div>cherry blossom</div><br><i>sakura</i>');
  db.prepare('INSERT INTO notes (id, flds) VALUES (?, ?)').run(102, 'café\x1fcoffee &amp; tea');
  db.prepare('INSERT INTO cards (id, nid, ivl, type) VALUES (?, ?, ?, ?)').run(201, 101, 7, 2);
  db.prepare('INSERT INTO cards (id, nid, ivl, type) VALUES (?, ?, ?, ?)').run(202, 102, 0, 0);
  db.close();

  const dbBytes = fs.readFileSync(tmpDb);
  fs.unlinkSync(tmpDb);

  const apkg = makeSimpleZip([{ name: 'collection.anki21', data: dbBytes }]);

  const res = convertApkgBuffer(apkg, { mapIntervals: true, now: 1_700_000_000_000 });
  assert.equal(res.sourceDb, 'collection.anki21');
  assert.equal(res.deck.name, 'JLPT N5');
  assert.equal(res.cards.length, 2);
  assert.equal(res.cards[0].front, '桜');
  assert.equal(res.cards[0].back, 'cherry blossom\nsakura');
  assert.equal(res.cards[0].status, 'learning');
  assert.equal(res.cards[0].stage, 5); // 7d
  assert.equal(res.cards[1].front, 'café');
  assert.equal(res.cards[1].back, 'coffee & tea');
  assert.equal(res.cards[1].status, 'new');

  const check = validateBackup(res.payload);
  assert.equal(check.ok, true);
});

// ─── 7. Smart Anki Field Auto-Detection ──────────────────────────────────────

test('guessAnkiFields skips ID/numeric/constant/media columns using templates and heuristics', () => {
  // Case A: classic template mapping skips ID column 0
  const spanishNotesWithTemplate = [
    { fields: ['4338238145', 'el tiempo', 'the time'] },
    { fields: ['4338238145', 'el agua', 'the water'] },
    { fields: ['4338238145', 'la casa', 'the house'] },
  ];
  const tplResult = guessAnkiFields(
    spanishNotesWithTemplate,
    ['ID', 'Spanish', 'English'],
    [{ qfmt: '{{Spanish}}', afmt: '{{FrontSide}}<hr id=answer>{{hint:English}}' }],
    cleanAnkiHtml
  );
  assert.deepEqual(
    { frontIdx: tplResult.frontIdx, backIdx: tplResult.backIdx },
    { frontIdx: 1, backIdx: 2 }
  );

  // Case B: template-less (.anki21b) heuristic skips constant ID & media-only fields
  const spanishNoTemplate = [
    { fields: ['4338238145', 'el tiempo', 'the time', '[sound:a.mp3]'] },
    { fields: ['4338238145', 'el agua', 'the water', '[sound:b.mp3]'] },
    { fields: ['4338238145', 'la casa', 'the house', '[sound:c.mp3]'] },
  ];
  const heurResult = guessAnkiFields(
    spanishNoTemplate,
    ['Field 1', 'Field 2', 'Field 3', 'Field 4'],
    [],
    cleanAnkiHtml
  );
  assert.deepEqual(
    { frontIdx: heurResult.frontIdx, backIdx: heurResult.backIdx },
    { frontIdx: 1, backIdx: 2 }
  );

  // Case C: standard 2-field deck
  const basicNotes = [
    { fields: ['犬', 'dog'] },
    { fields: ['猫', 'cat'] },
  ];
  const basicResult = guessAnkiFields(basicNotes, ['Front', 'Back'], [], cleanAnkiHtml);
  assert.deepEqual(
    { frontIdx: basicResult.frontIdx, backIdx: basicResult.backIdx },
    { frontIdx: 0, backIdx: 1 }
  );
});

test('multi-field selection: guessAnkiFields collects all template fields and joinCardFields formats cleanly', () => {
  const fieldNames = [
    'ID',
    'Word to Translate',
    'Definition',
    'Part of Speech',
    'Source Sentence',
    'Target Sentence',
  ];
  const notes = [
    { fields: ['4338238145', 'el tiempo', 'time; weather', 'noun', 'No tengo tiempo.', 'I have no time.'] },
    { fields: ['4338238145', 'hablar', 'to speak', 'verb', '', 'To speak Spanish.'] },
    { fields: ['4338238145', 'la casa', 'the house', 'noun', 'Mi casa es tu casa.', 'My house is your house.'] },
  ];
  const auto = guessAnkiFields(
    notes,
    fieldNames,
    [
      {
        qfmt: '{{Word to Translate}}',
        afmt: '{{FrontSide}}<hr>{{Definition}}<br>{{Part of Speech}}<br>{{Source Sentence}}<br>{{Target Sentence}}',
      },
    ],
    cleanAnkiHtml
  );
  assert.deepEqual(auto.frontIndices, [1]);
  assert.deepEqual(auto.backIndices, [2, 3, 4, 5]);

  // Custom order, skips empty Source Sentence without doubling separator
  const joined = joinCardFields(notes[1].fields, [3, 2, 4, 5], {
    cleanFn: cleanAnkiHtml,
    separator: '\n\n',
    includeLabels: false,
    fieldNames,
  });
  assert.equal(joined, 'verb\n\nto speak\n\nTo speak Spanish.');

  // Optional labels
  const labeled = joinCardFields(notes[0].fields, [2, 3], {
    cleanFn: cleanAnkiHtml,
    separator: '\n\n',
    includeLabels: true,
    fieldNames,
  });
  assert.equal(labeled, 'Definition: time; weather\n\nPart of Speech: noun');
});

test('convertApkgBuffer combines multiple backIndices when specified', () => {
  const tmpDb = path.join(os.tmpdir(), `ankiclone-multifield-${process.pid}-${Date.now()}.sqlite`);
  const db = new DatabaseSync(tmpDb);
  db.exec(`
    CREATE TABLE col (decks TEXT, models TEXT);
    CREATE TABLE notes (id INTEGER PRIMARY KEY, flds TEXT);
    CREATE TABLE cards (id INTEGER PRIMARY KEY, nid INTEGER, ivl INTEGER, type INTEGER);
  `);
  db.prepare('INSERT INTO col (decks, models) VALUES (?, ?)').run(
    JSON.stringify({ '1': { name: 'Default' }, '9': { name: 'Spanish Multi' } }),
    JSON.stringify({
      '200': {
        name: 'SpanishDict',
        flds: [{ name: 'ID' }, { name: 'Word' }, { name: 'Definition' }, { name: 'Part of Speech' }],
        tmpls: [{ qfmt: '{{Word}}', afmt: '{{FrontSide}}<hr>{{Definition}}<br>{{Part of Speech}}' }],
      },
    })
  );
  db.prepare('INSERT INTO notes (id, flds) VALUES (?, ?)').run(1, '999\x1fhablar\x1fto speak\x1fverb');
  db.prepare('INSERT INTO cards (id, nid, ivl, type) VALUES (?, ?, ?, ?)').run(11, 1, 0, 0);
  db.close();

  const dbBytes = fs.readFileSync(tmpDb);
  fs.unlinkSync(tmpDb);

  const apkg = makeSimpleZip([{ name: 'collection.anki21', data: dbBytes }]);
  const res = convertApkgBuffer(apkg, {
    frontIndices: [1],
    backIndices: [2, 3],
    separator: '\n\n',
    includeLabels: true,
  });
  assert.equal(res.cards.length, 1);
  assert.equal(res.cards[0].front, 'Word: hablar');
  assert.equal(res.cards[0].back, 'Definition: to speak\n\nPart of Speech: verb');
});

test('convertApkgBuffer automatically skips numeric ID field 0 when front/back omitted', () => {
  const tmpDb = path.join(os.tmpdir(), `ankiclone-autodetect-${process.pid}-${Date.now()}.sqlite`);
  const db = new DatabaseSync(tmpDb);
  db.exec(`
    CREATE TABLE col (decks TEXT, models TEXT);
    CREATE TABLE notes (id INTEGER PRIMARY KEY, flds TEXT);
    CREATE TABLE cards (id INTEGER PRIMARY KEY, nid INTEGER, ivl INTEGER, type INTEGER);
  `);
  db.prepare('INSERT INTO col (decks, models) VALUES (?, ?)').run(
    JSON.stringify({ '1': { name: 'Default' }, '7': { name: 'SpanishDict 5000' } }),
    JSON.stringify({
      '100': {
        name: 'SpanishDict',
        flds: [{ name: 'ID' }, { name: 'Spanish' }, { name: 'English' }],
        tmpls: [{ qfmt: '{{Spanish}}', afmt: '{{FrontSide}}<hr>{{English}}' }],
      },
    })
  );
  db.prepare('INSERT INTO notes (id, flds) VALUES (?, ?)').run(1, '4338238145\x1fel tiempo\x1fthe time');
  db.prepare('INSERT INTO notes (id, flds) VALUES (?, ?)').run(2, '4338238145\x1fel agua\x1fthe water');
  db.prepare('INSERT INTO notes (id, flds) VALUES (?, ?)').run(3, '4338238145\x1fla casa\x1fthe house');
  db.prepare('INSERT INTO cards (id, nid, ivl, type) VALUES (?, ?, ?, ?)').run(11, 1, 0, 0);
  db.prepare('INSERT INTO cards (id, nid, ivl, type) VALUES (?, ?, ?, ?)').run(12, 2, 0, 0);
  db.prepare('INSERT INTO cards (id, nid, ivl, type) VALUES (?, ?, ?, ?)').run(13, 3, 0, 0);
  db.close();

  const dbBytes = fs.readFileSync(tmpDb);
  fs.unlinkSync(tmpDb);

  const apkg = makeSimpleZip([{ name: 'collection.anki21', data: dbBytes }]);
  const res = convertApkgBuffer(apkg);
  assert.equal(res.cards.length, 3);
  assert.equal(res.cards[0].front, 'el tiempo');
  assert.equal(res.cards[0].back, 'the time');
  assert.equal(res.cards[1].front, 'el agua');
  assert.equal(res.cards[1].back, 'the water');
});

// ─── 8. Auto-Updater Version Comparison ──────────────────────────────────────

test('isNewerBuildAvailable compares real commit hashes and ignores local/empty values', () => {
  assert.equal(isNewerBuildAvailable('abc1234', 'abc1234'), false);
  assert.equal(isNewerBuildAvailable('abc1234', 'def5678'), true);
  assert.equal(isNewerBuildAvailable('local', 'def5678'), false);
  assert.equal(isNewerBuildAvailable('abc1234', 'local'), false);
  assert.equal(isNewerBuildAvailable('', 'def5678'), false);
  assert.equal(isNewerBuildAvailable(null, 'def5678'), false);
  assert.equal(isNewerBuildAvailable('abc1234', undefined), false);
});

// ─── 9. Reviewed Today Counter & Reverse Mode Validation ─────────────────────

test('summarizeTodayReviews counts only today reviews across decks', () => {
  const now = new Date(2026, 11, 25, 18, 0, 0).getTime();
  const startToday = getStartOfLocalDayMs(now);
  const yesterday = startToday - 1000;

  const reviews = [
    { id: 'r1', deckId: 'd1', reviewedAt: yesterday },
    { id: 'r2', deckId: 'd1', reviewedAt: startToday + 60_000 },
    { id: 'r3', deckId: 'd1', reviewedAt: now },
    { id: 'r4', deckId: 'd2', reviewedAt: now - 30_000 },
  ];

  const stats = summarizeTodayReviews(reviews, now);
  assert.equal(stats.total, 3);
  assert.equal(stats.byDeck.get('d1'), 2);
  assert.equal(stats.byDeck.get('d2'), 1);
});

test('validateBackup validates optional reverseMode boolean on decks', () => {
  const base = buildBackupPayload({
    settings: { intervals: [...DEFAULT_INTERVALS_MS], dailyNewLimit: 20, theme: 'system' },
    decks: [{ id: 'd1', name: 'Spanish', reverseMode: true }],
    cards: [],
    reviews: [],
  });
  assert.equal(validateBackup(base).ok, true);
  assert.equal(validateBackup({ ...base, decks: [{ id: 'd1', name: 'Spanish', reverseMode: false }] }).ok, true);
  assert.equal(validateBackup({ ...base, decks: [{ id: 'd1', name: 'Spanish', reverseMode: 'yes' }] }).ok, false);
});

// ─── 10. Study Session Active Card Pinning Regression Tests ──────────────────

function makeStudyFixture(nowStart) {
  let now = nowStart;
  const recorded = [];
  const undone = [];
  const deck = {
    id: 'd1',
    name: 'Test Deck',
    dailyNewLimit: 5,
    newIntroducedDate: null,
    newIntroducedCount: 0,
    reverseMode: false,
  };
  const settings = {
    intervals: [...DEFAULT_INTERVALS_MS],
    dailyNewLimit: 5,
  };

  return {
    getNow: () => now,
    setNow: (t) => {
      now = t;
    },
    deck,
    settings,
    recorded,
    undone,
    makeSession(cards, overrides = {}) {
      return createStudySession({
        deck: { ...deck },
        cards: cards.map((c) => ({ ...c })),
        settings,
        nowFn: () => now,
        persistReview: async (updatedCard, reviewRecord, deckNewUpdate) => {
          recorded.push({ updatedCard, reviewRecord, deckNewUpdate });
          if (deckNewUpdate) {
            return {
              ...deck,
              newIntroducedDate: deckNewUpdate.newIntroducedDate,
              newIntroducedCount: deckNewUpdate.newIntroducedCount,
            };
          }
          return null;
        },
        persistUndo: async (prevCard, reviewId, prevDeckState) => {
          undone.push({ prevCard, reviewId, prevDeckState });
          if (prevDeckState) {
            return {
              ...deck,
              newIntroducedDate: prevDeckState.newIntroducedDate,
              newIntroducedCount: prevDeckState.newIntroducedCount,
            };
          }
          return null;
        },
        persistUpdateCard: async (cardId, patch) => {
          const found = cards.find((c) => c.id === cardId);
          return { ...found, ...patch };
        },
        persistDeleteCard: async () => {},
        persistUpdateDeck: async (_deckId, patch) => ({ ...deck, ...patch }),
        ...overrides,
      });
    },
  };
}

test('card becoming due between displaying question and revealing answer keeps active card pinned', () => {
  const t0 = 1_766_700_000_000;
  const fx = makeStudyFixture(t0);
  const cards = [
    { id: 'A', deckId: 'd1', front: 'alpha', back: '1', status: 'new', stage: 0, dueAt: null, createdAt: 1 },
    { id: 'B', deckId: 'd1', front: 'beta', back: '2', status: 'learning', stage: 0, dueAt: t0 + 5_000, createdAt: 2 },
  ];

  const session = fx.makeSession(cards);

  // Initially B is not due yet, so new card A is displayed
  const s1 = session.getState();
  assert.equal(s1.activeCard.id, 'A');
  assert.equal(s1.revealed, false);
  assert.equal(s1.q.dueCount, 0);

  // Advance clock so B becomes due while user is reading A's question
  fx.setNow(t0 + 10_000);
  assert.equal(session.reveal(), true);

  // Queue count updates to show B is due, but active card remains A
  const s2 = session.getState();
  assert.equal(s2.activeCard.id, 'A');
  assert.equal(s2.revealed, true);
  assert.equal(s2.q.dueCount, 1);
});

test('card becoming due between revealing answer and submitting rating records against original card and prioritizes due card next', async () => {
  const t0 = 1_766_700_000_000;
  const fx = makeStudyFixture(t0);
  const cards = [
    { id: 'A', deckId: 'd1', front: 'alpha', back: '1', status: 'new', stage: 0, dueAt: null, createdAt: 1 },
    { id: 'B', deckId: 'd1', front: 'beta', back: '2', status: 'learning', stage: 0, dueAt: t0 + 5_000, createdAt: 2 },
  ];

  const session = fx.makeSession(cards);
  assert.equal(session.getState().activeCard.id, 'A');
  assert.equal(session.reveal(), true);

  // Advance clock so B becomes due after reveal, before rating
  fx.setNow(t0 + 10_000);
  const res = await session.rate(1);

  assert.equal(res.reviewRecord.cardId, 'A');
  assert.equal(fx.recorded.length, 1);
  assert.equal(fx.recorded[0].reviewRecord.cardId, 'A');

  // Next card selected must prioritize newly due card B
  const sNext = session.getState();
  assert.equal(sNext.activeCard.id, 'B');
  assert.equal(sNext.revealed, false);
  assert.equal(sNext.sessionCount, 1);
});

test('repeated rating clicks while persisting only record once, and failed persist keeps active card pinned and revealed', async () => {
  const t0 = 1_766_700_000_000;
  const fx = makeStudyFixture(t0);
  const cards = [
    { id: 'A', deckId: 'd1', front: 'alpha', back: '1', status: 'learning', stage: 1, dueAt: t0 - 1_000, createdAt: 1 },
    { id: 'B', deckId: 'd1', front: 'beta', back: '2', status: 'learning', stage: 1, dueAt: t0 - 500, createdAt: 2 },
  ];

  let resolvePersist;
  const pendingPromise = new Promise((resolve) => {
    resolvePersist = resolve;
  });
  let persistCalls = 0;

  const session = fx.makeSession(cards, {
    persistReview: async () => {
      persistCalls++;
      await pendingPromise;
      return null;
    },
  });

  assert.equal(session.getState().activeCard.id, 'A');
  assert.equal(session.reveal(), true);

  const p1 = session.rate(1);
  const p2 = session.rate(2); // repeated click while in flight
  assert.equal(await p2, null);
  assert.equal(session.isBusy(), true);

  resolvePersist();
  const r1 = await p1;
  assert.equal(r1.reviewRecord.cardId, 'A');
  assert.equal(persistCalls, 1);
  assert.equal(session.isBusy(), false);
  assert.equal(session.getState().activeCard.id, 'B');

  // Failed persist keeps card pinned and revealed
  const failSession = fx.makeSession(cards, {
    persistReview: async () => {
      throw new Error('disk full');
    },
  });
  assert.equal(failSession.getState().activeCard.id, 'A');
  assert.equal(failSession.reveal(), true);
  await assert.rejects(() => failSession.rate(1), /disk full/);
  const afterFail = failSession.getState();
  assert.equal(afterFail.activeCard.id, 'A');
  assert.equal(afterFail.revealed, true);
  assert.equal(afterFail.sessionCount, 0);
});

test('undo, study early, edit, reverse mode, and delete handle pinned active card cleanly', async () => {
  const t0 = 1_766_700_000_000;
  const fx = makeStudyFixture(t0);
  const cards = [
    { id: 'A', deckId: 'd1', front: 'alpha', back: '1', status: 'learning', stage: 0, dueAt: t0 + 30_000, createdAt: 1 },
    { id: 'B', deckId: 'd1', front: 'beta', back: '2', status: 'learning', stage: 0, dueAt: t0 + 60_000, createdAt: 2 },
  ];

  const session = fx.makeSession(cards);

  // Neither card is due yet
  assert.equal(session.getState().activeCard, null);

  // Study early pins A
  assert.equal(session.studyEarly(), true);
  let state = session.getState();
  assert.equal(state.activeCard.id, 'A');
  assert.equal(state.isEarly, true);

  // B becomes due earlier than A? Even if we jump past B's dueAt, A stays pinned!
  fx.setNow(t0 + 65_000);
  assert.equal(session.reveal(), true);
  state = session.getState();
  assert.equal(state.activeCard.id, 'A');
  assert.equal(state.isEarly, true);

  // Edit and reverse mode preserve activeCardId
  await session.editCard('A', { front: 'alpha-edited', back: '1-edited' });
  state = session.getState();
  assert.equal(state.activeCard.id, 'A');
  assert.equal(state.activeCard.front, 'alpha-edited');
  assert.equal(state.revealed, true);

  await session.toggleReverseMode();
  state = session.getState();
  assert.equal(state.activeCard.id, 'A');
  assert.equal(state.deck.reverseMode, true);
  assert.equal(state.revealed, false);

  // Rate A, then undo pins A back as active (with early flag preserved)
  assert.equal(session.reveal(), true);
  const rated = await session.rate(1);
  assert.equal(rated.reviewRecord.cardId, 'A');
  assert.equal(session.getState().activeCard.id, 'B');

  await session.undo();
  state = session.getState();
  assert.equal(state.activeCard.id, 'A');
  assert.equal(state.isEarly, true);
  assert.equal(state.revealed, false);

  // Deleting active card A unpins and advances to due card B
  await session.deleteCard('A');
  state = session.getState();
  assert.equal(state.activeCard.id, 'B');
  assert.equal(state.isEarly, false);
});

// ─── 11. Deck Pace & Time Left Estimation ────────────────────────────────────

test('estimateDeckTimeSpentByDeck uses clamped durationMs and legacy gaps safely', () => {
  const reviews = [
    { deckId: 'd1', reviewedAt: 10_000, durationMs: 6_000 },
    { deckId: 'd1', reviewedAt: 20_000, durationMs: 999_999 }, // clamped to MAX_REVIEW_DURATION_MS
    { deckId: 'd2', reviewedAt: 1_000 },
    { deckId: 'd2', reviewedAt: 11_000 }, // legacy gap = 10s
    { deckId: 'd2', reviewedAt: 1_000_000 }, // >2m AFK gap ignored
    { deckId: 'd2', reviewedAt: 1_005_000 }, // legacy gap = 5s
  ];
  const map = estimateDeckTimeSpentByDeck(reviews);
  assert.equal(map.get('d1'), 6_000 + MAX_REVIEW_DURATION_MS);
  assert.equal(map.get('d2'), 15_000);
});

test('estimateDeckTimeLeftMs and formatTimeLeft compute accurate estimates', () => {
  // 10 seen in 100s => 10s/card; 360 remaining => 3600s = 1h
  const oneHour = estimateDeckTimeLeftMs({
    totalCards: 370,
    remainingNew: 360,
    dueCount: 0,
    totalTimeSpentMs: 100_000,
  });
  assert.equal(oneHour, 3_600_000);
  assert.equal(formatTimeLeft(oneHour), '1h');

  // Fallback when 0 cards seen
  assert.equal(
    estimateDeckTimeLeftMs({ totalCards: 100, remainingNew: 100, dueCount: 0, totalTimeSpentMs: 0 }),
    100 * DEFAULT_PACE_MS_PER_CARD
  );

  // 0 when completely finished
  assert.equal(
    estimateDeckTimeLeftMs({ totalCards: 50, remainingNew: 0, dueCount: 0, totalTimeSpentMs: 50_000 }),
    0
  );
  assert.equal(formatTimeLeft(0), '0m');
  assert.equal(formatTimeLeft(45 * 60_000), '45m');
  assert.equal(formatTimeLeft(59.9 * 60_000), '1h');
  assert.equal(formatTimeLeft(2.5 * 3_600_000), '2.5h');
  assert.equal(formatTimeLeft(2 * 3_600_000), '2h');
  assert.equal(formatTimeLeft(14.7 * 3_600_000), '15h');
});

test('createStudySession.rate records clamped durationMs on reviewRecord', async () => {
  const t0 = 1_766_700_000_000;
  const fx = makeStudyFixture(t0);
  const cards = [
    { id: 'A', deckId: 'd1', front: 'alpha', back: '1', status: 'new', stage: 0, dueAt: null, createdAt: 1 },
  ];
  const session = fx.makeSession(cards);
  assert.equal(session.getState().activeCard.id, 'A');
  fx.setNow(t0 + 12_500);
  assert.equal(session.reveal(), true);
  const res = await session.rate(1);
  assert.equal(res.reviewRecord.durationMs, 12_500);
});

// ─── 12. Audit Bug Regression Tests ──────────────────────────────────────────

test('addMoreNewCards always adds a full batch even after earlier batches today', () => {
  const t0 = 1_766_700_000_000;
  const today = getLocalDateKey(t0);
  const deck = {
    id: 'd1',
    name: 'Spanish',
    dailyNewLimit: 5,
    newIntroducedDate: today,
    newIntroducedCount: 10, // user already did 2 batches, then reopened Study
  };
  const cards = Array.from({ length: 20 }, (_, i) => ({
    id: `n_${i}`,
    deckId: 'd1',
    front: `w${i}`,
    back: `m${i}`,
    status: 'new',
    stage: 0,
    dueAt: null,
    createdAt: i,
  }));
  const session = createStudySession({
    deck,
    cards,
    settings: { intervals: [...DEFAULT_INTERVALS_MS], dailyNewLimit: 5 },
    nowFn: () => t0,
    persistReview: async () => null,
    persistUndo: async () => null,
    persistUpdateCard: async () => null,
    persistDeleteCard: async () => {},
    persistUpdateDeck: async () => null,
  });

  // Initially at batch complete screen
  assert.equal(session.getState().activeCard, null);
  assert.equal(session.getState().q.newRemainingToday, 0);

  // One tap MUST unlock a full batch of 5 immediately
  assert.equal(session.addMoreNewCards(), true);
  const after = session.getState();
  assert.equal(after.activeCard.id, 'n_0');
  assert.equal(after.q.newRemainingToday, 5);
});

test('decodeHtmlEntities safely handles out-of-range numeric entities without throwing', () => {
  assert.equal(decodeHtmlEntities('&#9999999; &amp; &#x110000; &#65;'), '&#9999999; & &#x110000; A');
});

test('pauseTimer and resumeTimer exclude backgrounded sleep time from review duration', async () => {
  const t0 = 1_766_700_000_000;
  const fx = makeStudyFixture(t0);
  const cards = [
    { id: 'A', deckId: 'd1', front: 'alpha', back: '1', status: 'new', stage: 0, dueAt: null, createdAt: 1 },
  ];
  const session = fx.makeSession(cards);
  assert.equal(session.getState().activeCard.id, 'A');

  // Study 3s, background phone for 10 minutes, return and finish in 2s
  fx.setNow(t0 + 3_000);
  session.pauseTimer();
  fx.setNow(t0 + 603_000);
  session.resumeTimer();
  fx.setNow(t0 + 605_000);
  assert.equal(session.reveal(), true);
  const res = await session.rate(1);
  assert.equal(res.reviewRecord.durationMs, 5_000);
});

test('estimateDeckPaceByDeck prevents pre-mapped Anki cards from skewing pace', () => {
  const reviews = [
    { deckId: 'd1', cardId: 'c1', reviewedAt: 10_000, durationMs: 10_000 },
  ];
  const pace = estimateDeckPaceByDeck(reviews).get('d1');
  assert.equal(pace.totalMs, 10_000);
  assert.equal(pace.reviewedCardCount, 1);

  // 500 cards pre-mapped as learning (only 1 actually timed) + 100 remaining
  const est = estimateDeckTimeLeftMs({
    totalCards: 600,
    remainingNew: 100,
    dueCount: 0,
    totalTimeSpentMs: pace.totalMs,
    timedCardCount: pace.reviewedCardCount,
  });
  assert.equal(est, 1_000_000); // 10s/card * 100 remaining = 1000s, NOT 20ms/card * 100
});

test('importer keeps non-Anki # rows, tolerates unquoted leading quotes in TSV, and updates intra-batch existing cards', () => {
  const csv = '#1,one\n#2,two';
  const csvRes = parseImportInput(csv, 'nums.csv');
  assert.equal(csvRes.ok, true);
  assert.equal(csvRes.rows.length, 2);
  assert.deepEqual(csvRes.rows[0], ['#1', 'one']);

  const tsv = '"hola" means hello\tgreeting\nadios\tbye';
  const tsvRes = parseImportInput(tsv, 'vocab.tsv');
  assert.equal(tsvRes.ok, true);
  assert.equal(tsvRes.rows.length, 2);
  assert.equal(tsvRes.rows[0][0], '"hola" means hello');

  const existing = [{ id: 'e1', deckId: 'd1', front: '犬', back: 'old', status: 'learning', stage: 2, dueAt: 1000 }];
  const plan = planCardImport(
    [
      { front: '犬', back: 'first' },
      { front: '犬', back: 'second' },
    ],
    existing,
    'update'
  );
  assert.equal(plan.toUpdate.length, 1);
  assert.equal(plan.toUpdate[0].back, 'second');
});

test('validateIntervals rejects duplicate steps and validateBackup checks learning dueAt and review refs', () => {
  assert.equal(validateIntervals([60_000, 60_000]).ok, false);

  const valid = buildBackupPayload({
    settings: { intervals: [...DEFAULT_INTERVALS_MS], dailyNewLimit: 20, theme: 'system' },
    decks: [{ id: 'd1', name: 'Deck 1' }],
    cards: [{ id: 'c1', deckId: 'd1', front: 'a', back: 'b', status: 'learning', stage: 0, dueAt: 1000 }],
    reviews: [{ id: 'r1', cardId: 'c1', deckId: 'd1', reviewedAt: 500 }],
  });
  assert.equal(validateBackup(valid).ok, true);

  assert.equal(
    validateBackup({
      ...valid,
      cards: [{ ...valid.cards[0], dueAt: null }],
    }).ok,
    false
  );
  assert.equal(
    validateBackup({
      ...valid,
      reviews: [{ ...valid.reviews[0], cardId: 'missing' }],
    }).ok,
    false
  );
  assert.equal(
    validateBackup({
      ...valid,
      reviews: [{ ...valid.reviews[0], deckId: 'missing' }],
    }).ok,
    false
  );
});

test('convertApkgBuffer maps negative Anki learning intervals and creates unique card IDs', () => {
  const tmpDb = path.join(os.tmpdir(), `ankiclone-negivl-${process.pid}-${Date.now()}.sqlite`);
  const db = new DatabaseSync(tmpDb);
  db.exec(`
    CREATE TABLE col (decks TEXT, models TEXT);
    CREATE TABLE notes (id INTEGER PRIMARY KEY, flds TEXT);
    CREATE TABLE cards (id INTEGER PRIMARY KEY, nid INTEGER, ivl INTEGER, type INTEGER);
  `);
  db.prepare('INSERT INTO col (decks, models) VALUES (?, ?)').run(
    JSON.stringify({ '1': { name: 'Default' }, '5': { name: 'Learning' } }),
    JSON.stringify({
      '1': { name: 'Basic', flds: [{ name: 'Front' }, { name: 'Back' }], tmpls: [{ qfmt: '{{Front}}', afmt: '{{Back}}' }] },
    })
  );
  db.prepare('INSERT INTO notes (id, flds) VALUES (?, ?)').run(1, 'hola\x1fhello');
  db.prepare('INSERT INTO cards (id, nid, ivl, type) VALUES (?, ?, ?, ?)').run(10, 1, -600, 1); // 10 min in seconds
  db.close();

  const dbBytes = fs.readFileSync(tmpDb);
  fs.unlinkSync(tmpDb);
  const apkg = makeSimpleZip([{ name: 'collection.anki21', data: dbBytes }]);

  const r1 = convertApkgBuffer(apkg, { mapIntervals: true, now: 1_700_000_000_000 });
  const r2 = convertApkgBuffer(apkg, { mapIntervals: true, now: 1_700_000_000_000 });
  assert.equal(r1.cards[0].status, 'learning');
  assert.equal(r1.cards[0].stage, 1); // 10m
  assert.notEqual(r1.cards[0].id, r2.cards[0].id);
});

test('editing a just-rated card preserves the edited text across undo', async () => {
  const t0 = 1_766_700_000_000;
  const fx = makeStudyFixture(t0);
  const cards = [
    { id: 'A', deckId: 'd1', front: 'gato', back: 'cat', status: 'learning', stage: 1, dueAt: t0 - 1_000, reps: 2, createdAt: 1 },
  ];
  const session = fx.makeSession(cards);

  assert.equal(session.getState().activeCard.id, 'A');
  assert.equal(session.reveal(), true);
  await session.rate(1);

  // Edit the card right after rating it (e.g. via Study Next Card Early)
  assert.equal(session.studyEarly(), true);
  await session.editCard('A', { front: 'el gato', back: 'the cat' });

  // Undo should restore prior scheduling state WITHOUT wiping the typo fix
  const restored = await session.undo();
  assert.equal(restored.stage, 1);
  assert.equal(restored.reps, 2);
  assert.equal(restored.front, 'el gato');
  assert.equal(restored.back, 'the cat');
  assert.equal(session.getState().activeCard.front, 'el gato');
  assert.equal(session.getState().activeCard.back, 'the cat');
});
