import { DEFAULT_INTERVALS_MS, mapDaysToStage, parseDuration, formatDuration, validateIntervals } from './scheduler.js';
import { buildBackupPayload, serializeTsv, deliverFile } from './backup.js';
import { cleanAnkiHtml } from './importer.js';
import { openDB, getSettings, createDeck, bulkPutCards, generateId } from './db.js';
import { guessAnkiFields, getFieldSamples, joinCardFields, FIELD_SEPARATORS } from './ankiFields.js';
import { esc, showToast, sanitizeFilename } from './ui/helpers.js';

const CDN = {
  fflate: 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/+esm',
  fzstd: 'https://cdn.jsdelivr.net/npm/fzstd@0.1.1/+esm',
  sqlJsScript: 'https://cdn.jsdelivr.net/npm/sql.js@1.12.0/dist/sql-wasm.js',
  sqlJsLocate: (file) => `https://cdn.jsdelivr.net/npm/sql.js@1.12.0/dist/${file}`,
};

let cachedLibs = null;
let loadedModel = null;

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) {
      resolve();
      return;
    }
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      s.remove();
      reject(new Error(`Failed to load ${src}`));
    };
    document.head.appendChild(s);
  });
}

async function ensureLibraries(setStatus) {
  if (cachedLibs) return cachedLibs;
  setStatus('Loading ZIP, Zstd, and SQLite libraries from CDN (first time only)…');
  try {
    const [fflate, fzstd] = await Promise.all([
      import(CDN.fflate),
      import(CDN.fzstd),
      loadScriptOnce(CDN.sqlJsScript),
    ]);
    if (typeof window.initSqlJs !== 'function') {
      throw new Error('sql.js did not initialize properly.');
    }
    const SQL = await window.initSqlJs({ locateFile: CDN.sqlJsLocate });
    cachedLibs = { fflate, fzstd, SQL };
    return cachedLibs;
  } catch (err) {
    throw new Error(
      `Could not load converter libraries (requires internet connection once). ${err.message}`
    );
  }
}

function parseAnki21ModelsAndDecks(db) {
  const models = new Map();
  const decks = new Map();

  // Classic Anki JSON blobs in col table
  try {
    const colRes = db.exec('SELECT models, decks FROM col LIMIT 1');
    if (colRes.length > 0 && colRes[0].values.length > 0) {
      const [modelsJson, decksJson] = colRes[0].values[0];
      if (modelsJson) {
        const parsedModels = JSON.parse(modelsJson);
        for (const [id, m] of Object.entries(parsedModels)) {
          models.set(String(id), {
            name: m.name || `Note Type ${id}`,
            fields: Array.isArray(m.flds) ? m.flds.map((f) => f.name) : [],
            tmpls: Array.isArray(m.tmpls) ? m.tmpls : [],
          });
        }
      }
      if (decksJson) {
        const parsedDecks = JSON.parse(decksJson);
        for (const [id, d] of Object.entries(parsedDecks)) {
          decks.set(String(id), d.name || `Deck ${id}`);
        }
      }
    }
  } catch {
    // Newer schema stores decks/notetypes in normalized tables
  }

  // Fallback for newer Anki schemas (decks / notetypes / fields tables)
  if (decks.size === 0) {
    try {
      const res = db.exec('SELECT id, name FROM decks');
      if (res.length > 0) {
        for (const [id, name] of res[0].values) {
          decks.set(String(id), String(name || `Deck ${id}`).replace(/\x1f/g, '::'));
        }
      }
    } catch {
      // ignore
    }
  }

  if (models.size === 0) {
    try {
      const ntRes = db.exec('SELECT id, name FROM notetypes');
      if (ntRes.length > 0) {
        for (const [id, name] of ntRes[0].values) {
          models.set(String(id), { name: String(name || `Note Type ${id}`), fields: [] });
        }
      }
      const fRes = db.exec('SELECT ntid, ord, name FROM fields ORDER BY ntid, ord');
      if (fRes.length > 0) {
        for (const [ntid, _ord, name] of fRes[0].values) {
          const entry = models.get(String(ntid));
          if (entry) entry.fields.push(String(name));
        }
      }
    } catch {
      // ignore
    }
  }

  return { models, decks };
}

function readAnkiDatabase(db, fallbackDeckName) {
  const { models, decks } = parseAnki21ModelsAndDecks(db);

  // Map note id -> best card scheduling record (highest interval / type)
  const cardByNote = new Map();
  try {
    const cRes = db.exec('SELECT nid, did, type, ivl FROM cards');
    if (cRes.length > 0) {
      for (const [nid, did, type, ivl] of cRes[0].values) {
        const key = String(nid);
        const existing = cardByNote.get(key);
        const candidate = { did: String(did), type: Number(type) || 0, ivl: Number(ivl) || 0 };
        if (!existing || candidate.ivl > existing.ivl) {
          cardByNote.set(key, candidate);
        }
      }
    }
  } catch {
    // ignore if missing
  }

  const notesRes = db.exec('SELECT id, mid, flds FROM notes');
  const notes = [];
  let maxFields = 0;

  if (notesRes.length > 0) {
    for (const [id, mid, flds] of notesRes[0].values) {
      const fields = String(flds ?? '').split('\x1f');
      if (fields.length > maxFields) maxFields = fields.length;
      const cardInfo = cardByNote.get(String(id)) || { did: null, type: 0, ivl: 0 };
      const deckName =
        (cardInfo.did && decks.get(cardInfo.did)) ||
        [...decks.values()].find((n) => n !== 'Default') ||
        fallbackDeckName;
      notes.push({
        id: String(id),
        mid: String(mid),
        fields,
        deckName,
        type: cardInfo.type,
        ivl: cardInfo.ivl,
      });
    }
  }

  // Group notes by note type (mid) so multi-note-type .apkg decks never misalign fields
  const grouped = new Map();
  for (const n of notes) {
    if (!grouped.has(n.mid)) grouped.set(n.mid, []);
    grouped.get(n.mid).push(n);
  }

  const noteTypes = [...grouped.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([mid, groupNotes]) => {
      const model = models.get(mid);
      const groupMaxFields = groupNotes.reduce((m, n) => Math.max(m, n.fields.length), 2);
      const groupFieldNames = Array.from({ length: Math.max(2, groupMaxFields) }, (_, i) => {
        return model?.fields?.[i] || `Field ${i + 1}`;
      });
      const groupDeckNames = [...new Set(groupNotes.map((n) => n.deckName))].filter(Boolean);
      return {
        mid,
        modelName: model?.name || `Note Type ${mid}`,
        notes: groupNotes,
        fieldNames: groupFieldNames,
        templates: model?.tmpls || [],
        deckNames: groupDeckNames.length > 0 ? groupDeckNames : [fallbackDeckName],
      };
    });

  const primary = noteTypes[0] || {
    mid: 'default',
    modelName: 'Anki Note',
    notes,
    fieldNames: Array.from({ length: Math.max(2, maxFields) }, (_, i) => `Field ${i + 1}`),
    templates: [],
    deckNames: [fallbackDeckName],
  };

  return {
    notes: primary.notes,
    fieldNames: primary.fieldNames,
    deckNames: primary.deckNames,
    modelName: primary.modelName,
    templates: primary.templates,
    noteTypes,
  };
}

function buildConvertedDeck({
  notes,
  frontIndices,
  backIndices,
  fieldNames = [],
  separator = '\n\n',
  includeLabels = false,
  cleanHtml,
  mapIntervals,
  intervals,
  deckName,
}) {
  const now = Date.now();
  const deckId = `deck_anki_${now.toString(36)}`;
  const deck = {
    id: deckId,
    name: deckName,
    description: 'Converted from Anki .apkg',
    dailyNewLimit: null,
    newIntroducedDate: null,
    newIntroducedCount: 0,
    createdAt: now,
    updatedAt: now,
  };

  const cleanFn = cleanHtml ? cleanAnkiHtml : null;
  const joinOpts = { cleanFn, separator, includeLabels, fieldNames };

  const cards = [];
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const front = joinCardFields(n.fields, frontIndices, joinOpts);
    const back = joinCardFields(n.fields, backIndices, joinOpts);
    if (!front && !back) continue;

    let status = 'new';
    let stage = 0;
    let dueAt = null;
    if (mapIntervals && n.ivl !== 0) {
      stage = mapDaysToStage(n.ivl, intervals);
      status = 'learning';
      dueAt = now + intervals[stage];
    }

    cards.push({
      id: generateId('card'),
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

  return { deck, cards };
}

function initUI() {
  const fileInput = document.getElementById('apkg-file-input');
  const filenameEl = document.getElementById('apkg-filename');
  const statusEl = document.getElementById('converter-status');
  const optionsPanel = document.getElementById('converter-options');
  const previewPanel = document.getElementById('converter-preview');

  const setStatus = (msg, isError = false) => {
    statusEl.textContent = msg;
    statusEl.style.color = isError ? 'var(--danger)' : 'var(--text-muted)';
  };

  document.getElementById('pick-apkg-btn').addEventListener('click', () => fileInput.click());

  let userIntervals = [...DEFAULT_INTERVALS_MS];
  getSettings()
    .then((s) => {
      if (Array.isArray(s?.intervals) && s.intervals.length > 0) {
        userIntervals = [...s.intervals];
      }
      if (s?.theme === 'light' || s?.theme === 'dark') {
        document.documentElement.dataset.theme = s.theme;
      } else {
        delete document.documentElement.dataset.theme;
      }
    })
    .catch(() => {});

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    filenameEl.textContent = file.name;
    optionsPanel.classList.add('hidden');
    previewPanel.classList.add('hidden');

    try {
      setStatus('Reading archive…');
      const buf = new Uint8Array(await file.arrayBuffer());
      if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
        throw new Error('This file does not appear to be a valid .apkg (ZIP) archive. Make sure it finished downloading.');
      }

      const { fflate, fzstd, SQL } = await ensureLibraries(setStatus);
      setStatus('Extracting collection database (skipping media)…');
      const entries = fflate.unzipSync(buf, {
        filter: (f) => /(?:^|\/)collection\.anki2(?:1b?)?$/i.test(f.name),
      });

      const entryNames = Object.keys(entries);
      const findEntry = (re) => entryNames.find((n) => re.test(n)) || null;

      let dbBytes = null;
      let dbEntryName = null;
      const bName = findEntry(/(?:^|\/)collection\.anki21b$/i);
      const n21Name = findEntry(/(?:^|\/)collection\.anki21$/i);
      const n2Name = findEntry(/(?:^|\/)collection\.anki2$/i);

      if (bName) {
        setStatus(`Decompressing ${bName} (Zstd)…`);
        dbBytes = fzstd.decompress(entries[bName]);
        dbEntryName = bName;
      } else if (n21Name) {
        dbBytes = entries[n21Name];
        dbEntryName = n21Name;
      } else if (n2Name) {
        dbBytes = entries[n2Name];
        dbEntryName = n2Name;
      } else {
        throw new Error('No Anki collection database found inside .apkg (expected collection.anki21b, .anki21, or .anki2).');
      }

      setStatus(`Parsing ${dbEntryName}…`);
      const db = new SQL.Database(dbBytes);
      const fallbackDeckName = file.name.replace(/\.apkg$/i, '') || 'Imported Anki Deck';
      loadedModel = {
        ...readAnkiDatabase(db, fallbackDeckName),
        dbEntryName,
        fallbackDeckName,
      };
      db.close();

      if (loadedModel.notes.length === 0) {
        throw new Error('No notes found in this .apkg file.');
      }

      setStatus(`Loaded ${loadedModel.notes.length.toLocaleString()} note(s) from ${dbEntryName}.`);
      renderOptions(0);
    } catch (err) {
      setStatus(err.message, true);
      showToast(err.message, 'error', 4000);
    }
  });

  function renderOptions(activeNoteTypeIdx = 0) {
    const m = loadedModel;
    const nt = m.noteTypes?.[activeNoteTypeIdx] || m;
    const activeNotes = nt.notes;
    const activeFieldNames = nt.fieldNames;
    const activeTemplates = nt.templates;
    const activeDeckNames = nt.deckNames;

    const auto = guessAnkiFields(activeNotes, activeFieldNames, activeTemplates, cleanAnkiHtml);
    const samples = getFieldSamples(activeNotes, activeFieldNames.length, cleanAnkiHtml);

    const buildSideState = (selectedIndices) => {
      const selected = selectedIndices.filter((idx) => idx >= 0 && idx < activeFieldNames.length);
      const selectedSet = new Set(selected);
      const rows = selected.map((idx) => ({ idx, checked: true }));
      for (let i = 0; i < activeFieldNames.length; i++) {
        if (!selectedSet.has(i)) rows.push({ idx: i, checked: false });
      }
      return rows;
    };

    const frontState = buildSideState(auto.frontIndices);
    const backState = buildSideState(auto.backIndices);

    const sepOptionsHtml = Object.entries(FIELD_SEPARATORS)
      .map(([key, info]) => `<option value="${esc(key)}" ${key === 'blank' ? 'selected' : ''}>${esc(info.label)}</option>`)
      .join('');

    const noteTypeSelectorHtml =
      m.noteTypes && m.noteTypes.length > 1
        ? `<div class="field">
            <label for="conv-notetype">Note type (${m.noteTypes.length} found)</label>
            <select id="conv-notetype" class="select">
              ${m.noteTypes
                .map(
                  (entry, i) =>
                    `<option value="${i}" ${i === activeNoteTypeIdx ? 'selected' : ''}>${esc(entry.modelName)} (${entry.notes.length.toLocaleString()} notes)</option>`
                )
                .join('')}
            </select>
          </div>`
        : '';

    const defaultDeckName =
      activeDeckNames.length === 1 ? activeDeckNames[0] : m.fallbackDeckName;

    optionsPanel.classList.remove('hidden');
    optionsPanel.innerHTML = `
      <div class="panel-header">
        <h2 class="panel-title">2. Configure Conversion</h2>
        <span class="badge">${activeNotes.length.toLocaleString()} notes</span>
      </div>
      ${noteTypeSelectorHtml}
      <div class="field">
        <label for="conv-deck-name">Output deck name</label>
        <input id="conv-deck-name" class="input" type="text" value="${esc(defaultDeckName)}">
      </div>
      <div class="grid-2" style="gap:14px; margin-bottom:12px;">
        <div>
          <label class="field-picker-heading">Front fields</label>
          <div class="field-picker-list" id="front-fields-list"></div>
        </div>
        <div>
          <label class="field-picker-heading">Back fields</label>
          <div class="field-picker-list" id="back-fields-list"></div>
        </div>
      </div>
      <div class="grid-2">
        <div class="field">
          <label for="conv-separator">Field separator</label>
          <select id="conv-separator" class="select">${sepOptionsHtml}</select>
        </div>
        <div class="field" style="display:flex; align-items:flex-end;">
          <label class="checkbox-row" style="margin-bottom:9px;">
            <input type="checkbox" id="conv-include-labels">
            <span>Include field names</span>
          </label>
        </div>
      </div>
      <label class="checkbox-row">
        <input type="checkbox" id="conv-clean-html" checked>
        <span>Clean HTML tags &amp; remove <code>[sound:…]</code> markers</span>
      </label>
      <label class="checkbox-row">
        <input type="checkbox" id="conv-map-ivl">
        <span>Map existing Anki review intervals onto ladder stages</span>
      </label>
      <div class="field" id="conv-ladder-wrap">
        <label for="conv-ladder-str">Target interval ladder (comma-separated, used if mapping intervals)</label>
        <input id="conv-ladder-str" class="input" type="text" value="${userIntervals.map(formatDuration).join(', ')}">
      </div>
      <div id="inline-preview-wrap" style="margin-top:14px;"></div>
      <div class="btn-row" style="margin-top:14px;">
        <button type="button" class="btn btn-primary" id="direct-import-btn">Add Deck to AnkiClone</button>
        <button type="button" class="btn" id="download-json-btn">Save Portable Deck (.json)</button>
        <button type="button" class="btn" id="download-tsv-btn">Save Vocabulary Only (.tsv)</button>
      </div>
      <div id="direct-import-status" style="margin-top:10px;"></div>
    `;

    optionsPanel.querySelector('#conv-notetype')?.addEventListener('change', (e) => {
      renderOptions(Number(e.target.value));
    });

    const renderFieldPicker = (listEl, state) => {
      listEl.innerHTML = state
        .map((item, pos) => {
          const name = activeFieldNames[item.idx] || `Field ${item.idx + 1}`;
          const sample = samples[item.idx];
          const sampleText = sample ? `"${sample}"` : '(empty/media)';
          return `
            <div class="field-picker-row ${item.checked ? 'checked' : ''}">
              <label class="field-picker-main">
                <input type="checkbox" data-pos="${pos}" ${item.checked ? 'checked' : ''}>
                <span class="field-picker-text">
                  <span class="field-picker-name">${esc(name)}</span>
                  <span class="field-picker-sample">${esc(sampleText)}</span>
                </span>
              </label>
              <div class="field-move-btns">
                <button type="button" class="btn btn-sm btn-ghost" data-move="-1" data-pos="${pos}" ${pos === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
                <button type="button" class="btn btn-sm btn-ghost" data-move="1" data-pos="${pos}" ${pos === state.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button>
              </div>
            </div>
          `;
        })
        .join('');

      listEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const pos = Number(cb.dataset.pos);
          state[pos].checked = cb.checked;
          cb.closest('.field-picker-row')?.classList.toggle('checked', cb.checked);
          updatePreview();
        });
      });

      listEl.querySelectorAll('button[data-move]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const pos = Number(btn.dataset.pos);
          const dir = Number(btn.dataset.move);
          const target = pos + dir;
          if (target < 0 || target >= state.length) return;
          const tmp = state[pos];
          state[pos] = state[target];
          state[target] = tmp;
          renderFieldPicker(listEl, state);
          updatePreview();
        });
      });
    };

    const frontListEl = optionsPanel.querySelector('#front-fields-list');
    const backListEl = optionsPanel.querySelector('#back-fields-list');
    renderFieldPicker(frontListEl, frontState);
    renderFieldPicker(backListEl, backState);

    const getParams = () => {
      const ladderStr = optionsPanel.querySelector('#conv-ladder-str').value;
      const rawMs = ladderStr
        .split(',')
        .map((s) => parseDuration(s.trim()))
        .filter((v) => v !== null);
      const ivCheck = validateIntervals(rawMs.length > 0 ? rawMs : [...DEFAULT_INTERVALS_MS]);
      const intervals = ivCheck.ok ? ivCheck.intervals : [...DEFAULT_INTERVALS_MS];
      const sepKey = optionsPanel.querySelector('#conv-separator').value;
      const separator = FIELD_SEPARATORS[sepKey]?.value ?? '\n\n';

      return {
        deckName: optionsPanel.querySelector('#conv-deck-name').value.trim() || m.fallbackDeckName,
        frontIndices: frontState.filter((r) => r.checked).map((r) => r.idx),
        backIndices: backState.filter((r) => r.checked).map((r) => r.idx),
        fieldNames: activeFieldNames,
        separator,
        includeLabels: optionsPanel.querySelector('#conv-include-labels').checked,
        cleanHtml: optionsPanel.querySelector('#conv-clean-html').checked,
        mapIntervals: optionsPanel.querySelector('#conv-map-ivl').checked,
        intervals,
      };
    };

    const ensureSelectionValid = (p) => {
      if (p.frontIndices.length === 0 || p.backIndices.length === 0) {
        throw new Error('Select at least one Front field and one Back field.');
      }
    };

    const updatePreview = () => {
      const p = getParams();
      const previewWrap = optionsPanel.querySelector('#inline-preview-wrap');
      previewPanel.classList.add('hidden');
      if (p.frontIndices.length === 0 || p.backIndices.length === 0) {
        previewWrap.innerHTML = `<div class="banner banner-warning" style="margin:0;">Select at least one Front field and one Back field to preview cards.</div>`;
        return;
      }
      // Only convert a small slice for instant preview on 5k-10k note decks
      const { cards } = buildConvertedDeck({ notes: activeNotes.slice(0, 50), ...p });
      const sample = cards.slice(0, 10);
      previewWrap.innerHTML = `
        <div class="panel-header" style="margin-bottom:6px;">
          <h3 class="panel-title" style="font-size:0.95rem;">3. Preview Cards</h3>
          <span class="small muted">First ${sample.length} of ${activeNotes.length.toLocaleString()} notes</span>
        </div>
        <div class="table-wrap">
          <table class="preview-table">
            <thead><tr><th>Front</th><th>Back</th><th>Status</th></tr></thead>
            <tbody>
              ${sample
                .map(
                  (c) => `
                  <tr>
                    <td>${esc(c.front)}</td>
                    <td>${esc(c.back)}</td>
                    <td>${c.status === 'new' ? 'New' : `Stage ${c.stage + 1} (${formatDuration(p.intervals[c.stage])})`}</td>
                  </tr>
                `
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `;
    };

    ['#conv-separator', '#conv-include-labels', '#conv-clean-html', '#conv-map-ivl', '#conv-ladder-str'].forEach(
      (sel) => optionsPanel.querySelector(sel).addEventListener('input', updatePreview)
    );
    optionsPanel.querySelectorAll('#conv-separator, #conv-include-labels, #conv-clean-html, #conv-map-ivl').forEach((el) =>
      el.addEventListener('change', updatePreview)
    );

    optionsPanel.querySelector('#direct-import-btn').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const statusBox = optionsPanel.querySelector('#direct-import-status');
      btn.disabled = true;
      btn.textContent = 'Adding…';
      statusBox.innerHTML = '';
      try {
        const p = getParams();
        ensureSelectionValid(p);
        const { cards } = buildConvertedDeck({ notes: activeNotes, ...p });
        if (cards.length === 0) throw new Error('No non-empty cards to import.');
        await openDB();
        const createdDeck = await createDeck({
          name: p.deckName,
          description: 'Imported from Anki .apkg',
        });
        const readyCards = cards.map((c) => ({ ...c, deckId: createdDeck.id }));
        await bulkPutCards(readyCards);
        showToast(`Imported ${readyCards.length.toLocaleString()} cards into "${createdDeck.name}".`, 'success', 3500);
        statusBox.innerHTML = `
          <div class="banner banner-success" style="margin:0;">
            <span>Added <strong>${readyCards.length.toLocaleString()}</strong> cards to <strong>${esc(createdDeck.name)}</strong>!</span>
            <a href="./index.html" class="btn btn-primary btn-sm">Open App</a>
          </div>
        `;
      } catch (err) {
        statusBox.innerHTML = `<div class="banner banner-danger" style="margin:0;">Import failed: ${esc(err.message)}</div>`;
        showToast(`Import failed: ${err.message}`, 'error', 4000);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Add Deck to AnkiClone';
      }
    });

    optionsPanel.querySelector('#download-json-btn').addEventListener('click', async () => {
      try {
        const p = getParams();
        ensureSelectionValid(p);
        const { deck, cards } = buildConvertedDeck({ notes: activeNotes, ...p });
        const payload = buildBackupPayload({
          settings: {
            intervals: p.intervals,
            dailyNewLimit: 20,
            theme: 'system',
            lastBackupAt: null,
            backupReminderDays: 14,
          },
          decks: [deck],
          cards,
          reviews: [],
        });
        const filename = `${sanitizeFilename(p.deckName)}.ankiclone.json`;
        await deliverFile(JSON.stringify(payload, null, 2), filename, 'application/json');
        showToast(`Exported ${cards.length.toLocaleString()} cards to JSON.`, 'success');
      } catch (err) {
        showToast(err.message, 'error', 3500);
      }
    });

    optionsPanel.querySelector('#download-tsv-btn').addEventListener('click', async () => {
      try {
        const p = getParams();
        ensureSelectionValid(p);
        const { cards } = buildConvertedDeck({ notes: activeNotes, ...p });
        const tsv = serializeTsv(cards);
        const filename = `${sanitizeFilename(p.deckName)}.tsv`;
        await deliverFile(tsv, filename, 'text/tab-separated-values;charset=utf-8');
        showToast(`Exported ${cards.length.toLocaleString()} cards to TSV.`, 'success');
      } catch (err) {
        showToast(err.message, 'error', 3500);
      }
    });

    updatePreview();
  }
}

initUI();
