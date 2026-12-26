import {
  listDecks,
  createDeck,
  listCardsByDeck,
  listAllCards,
  bulkPutCards,
  makeNewCard,
  importNativeDeckData,
} from '../db.js';
import { parseImportInput, cleanAnkiHtml, planCardImport, unescapeTsvField } from '../importer.js';
import { serializeCsv, serializeTsv, deliverFile } from '../backup.js';
import { esc, showToast, sanitizeFilename } from './helpers.js';

export async function renderImportView(container, ctx) {
  let decks = await listDecks();
  if (ctx.isStale?.()) return;
  let parsed = null;
  let loadedFilename = '';
  let rawText = '';

  container.innerHTML = `
    <div class="section-heading">
      <h1>Import &amp; Export</h1>
    </div>

    <div class="banner banner-info">
      <span>Have an Anki <strong>.apkg</strong> file? Convert it to JSON or TSV with the standalone converter.</span>
      <a href="./converter.html" class="btn btn-sm">Open Converter</a>
    </div>

    <div class="panel">
      <div class="panel-header">
        <h2 class="panel-title">Import Cards</h2>
        <span class="small muted">CSV, TSV, Anki .txt, or JSON</span>
      </div>

      <div class="field">
        <input id="import-file" type="file" class="file-input-hidden">
        <div class="btn-row">
          <button type="button" class="btn" id="pick-import-file">Choose File…</button>
          <span class="small muted" id="import-filename">No file selected</span>
        </div>
      </div>

      <div class="field">
        <label for="import-paste">Or paste UTF-8 CSV / TSV / Anki text / JSON</label>
        <textarea id="import-paste" class="textarea" placeholder="こんにちは\tHello&#10;ありがとう\tThank you"></textarea>
      </div>

      <button type="button" class="btn btn-primary" id="parse-import-btn">Preview Import</button>
    </div>

    <div id="import-preview-panel" class="panel hidden"></div>

    <div class="panel">
      <div class="panel-header">
        <h2 class="panel-title">Export Vocabulary (Plain Text)</h2>
      </div>
      <p class="muted small" style="margin-top:0;">
        Exports front/back text only (no scheduling or review history). For full lossless backups, use <strong>Settings → Full Backup</strong>.
      </p>
      <div class="field">
        <label for="export-deck-select">Deck to export</label>
        <select id="export-deck-select" class="select">
          <option value="__all__">All decks combined</option>
          ${decks.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('')}
        </select>
      </div>
      <div class="btn-row">
        <button type="button" class="btn" id="export-csv-btn">Export UTF-8 CSV</button>
        <button type="button" class="btn" id="export-tsv-btn">Export UTF-8 TSV</button>
      </div>
    </div>
  `;

  const fileInput = container.querySelector('#import-file');
  const pasteArea = container.querySelector('#import-paste');
  const filenameSpan = container.querySelector('#import-filename');
  const previewPanel = container.querySelector('#import-preview-panel');

  container.querySelector('#pick-import-file').addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    if (file.name.toLowerCase().endsWith('.apkg')) {
      loadedFilename = file.name;
      filenameSpan.textContent = file.name;
      previewPanel.classList.remove('hidden');
      previewPanel.innerHTML = `
        <div class="banner banner-info" style="margin:0;">
          <span><strong>.apkg</strong> packages are handled by the standalone converter (which runs locally in your browser and can import directly into this app).</span>
          <a href="./converter.html" class="btn btn-primary btn-sm">Open .apkg Converter</a>
        </div>
      `;
      parsed = null;
      return;
    }
    try {
      loadedFilename = file.name;
      rawText = await file.text();
      filenameSpan.textContent = file.name;
      pasteArea.value = rawText.length > 50000 ? '' : rawText;
      if (rawText.length > 50000) {
        pasteArea.placeholder = `Loaded large file "${file.name}" (${(file.size / 1024).toFixed(1)} KB). Click Preview Import.`;
      }
      runPreview();
    } catch (err) {
      showToast(`Failed to read file: ${err.message}`, 'error');
    }
  });

  container.querySelector('#parse-import-btn').addEventListener('click', () => {
    if (pasteArea.value.trim()) {
      rawText = pasteArea.value;
      if (!loadedFilename || !fileInput.files?.length) loadedFilename = 'pasted.txt';
    }
    runPreview();
  });

  function runPreview(forcedDelimiter = null) {
    const res = parseImportInput(rawText, loadedFilename, forcedDelimiter);
    if (!res.ok) {
      previewPanel.classList.remove('hidden');
      previewPanel.innerHTML = `<div class="banner banner-danger" style="margin:0;">${esc(res.error)}</div>`;
      parsed = null;
      return;
    }
    parsed = res;
    renderPreviewUI();
  }

  function renderPreviewUI() {
    if (!parsed) return;
    const isNative = parsed.format === 'ankiclone-json';
    const formatLabel = {
      'ankiclone-json': 'AnkiClone Native JSON',
      'json-cards': 'JSON Card List',
      'anki-txt': 'Anki Plain-Text Export',
      tsv: 'TSV (Tab-separated)',
      csv: 'CSV (Comma-separated)',
    }[parsed.format] || parsed.format;

    const deckOptions = [
      `<option value="__new__">+ Create new deck…</option>`,
      ...decks.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`),
    ].join('');

    const defaultNewDeckName =
      isNative && parsed.nativeData.decks.length === 1
        ? parsed.nativeData.decks[0].name
        : loadedFilename && loadedFilename !== 'pasted.txt'
          ? loadedFilename.replace(/\.[^.]+$/, '')
          : 'Imported Deck';

    const colOptions = (parsed.headers || ['Column 1', 'Column 2'])
      .map((h, idx) => `<option value="${idx}">${esc(h)}</option>`)
      .join('');

    const sampleRows = parsed.rows.slice(0, 6);

    previewPanel.classList.remove('hidden');
    previewPanel.innerHTML = `
      <div class="panel-header">
        <h2 class="panel-title">Preview (${esc(formatLabel)})</h2>
        <span class="badge">${parsed.rows.length.toLocaleString()} row${parsed.rows.length === 1 ? '' : 's'}</span>
      </div>

      ${
        isNative
          ? `<div class="banner banner-info">
              <span>Contains <strong>${parsed.nativeData.decks.length}</strong> deck(s), <strong>${parsed.nativeData.cards.length.toLocaleString()}</strong> card(s), and <strong>${parsed.nativeData.reviews.length.toLocaleString()}</strong> review record(s).</span>
            </div>
            <label class="checkbox-row">
              <input type="checkbox" id="opt-preserve-sched" checked>
              <span>Preserve learning stages, due dates, and review history</span>
            </label>
            <div class="field">
              <label for="opt-target-deck">Destination deck</label>
              <select id="opt-target-deck" class="select">${deckOptions}</select>
            </div>
            <div class="field" id="new-deck-name-wrap">
              <label for="opt-new-deck-name">New deck name</label>
              <input id="opt-new-deck-name" class="input" type="text" value="${esc(defaultNewDeckName)}">
            </div>`
          : `<div class="grid-2">
              <div class="field">
                <label for="opt-target-deck">Destination deck</label>
                <select id="opt-target-deck" class="select">${deckOptions}</select>
              </div>
              <div class="field" id="new-deck-name-wrap">
                <label for="opt-new-deck-name">New deck name</label>
                <input id="opt-new-deck-name" class="input" type="text" value="${esc(defaultNewDeckName)}">
              </div>
            </div>

            <div class="grid-2">
              <div class="field">
                <label for="opt-front-col">Front column</label>
                <select id="opt-front-col" class="select">${colOptions}</select>
              </div>
              <div class="field">
                <label for="opt-back-col">Back column</label>
                <select id="opt-back-col" class="select">${colOptions}</select>
              </div>
            </div>

            <div class="grid-2">
              <div class="field">
                <label for="opt-dup-mode">Duplicates (matching Front)</label>
                <select id="opt-dup-mode" class="select">
                  <option value="skip">Skip duplicates</option>
                  <option value="update">Update back text (keep progress)</option>
                  <option value="keep">Keep all duplicates</option>
                </select>
              </div>
              <div class="field" style="display:flex; flex-direction:column; justify-content:center;">
                <label class="checkbox-row" style="margin-top:8px;">
                  <input type="checkbox" id="opt-has-header" ${parsed.hasHeaderGuess ? 'checked' : ''}>
                  <span>First row is a header</span>
                </label>
                <label class="checkbox-row">
                  <input type="checkbox" id="opt-clean-html" ${parsed.htmlModeGuess ? 'checked' : ''}>
                  <span>Clean HTML &amp; [sound:…] tags</span>
                </label>
                ${
                  parsed.format === 'tsv'
                    ? `<label class="checkbox-row">
                        <input type="checkbox" id="opt-unescape-tsv" checked>
                        <span>Unescape \\n and \\t sequences</span>
                      </label>`
                    : ''
                }
              </div>
            </div>`
      }

      <div class="table-wrap">
        <table class="preview-table">
          <thead>
            <tr><th>Front</th><th>Back</th></tr>
          </thead>
          <tbody id="preview-tbody"></tbody>
        </table>
      </div>

      <div class="btn-row" style="justify-content:space-between; margin-top:12px;">
        <span class="small muted" id="import-summary-hint"></span>
        <button type="button" class="btn btn-primary" id="commit-import-btn">Import Cards</button>
      </div>
    `;

    const targetSel = previewPanel.querySelector('#opt-target-deck');
    const newNameWrap = previewPanel.querySelector('#new-deck-name-wrap');
    if (decks.length > 0 && !isNative) targetSel.value = decks[0].id;
    const toggleNewName = () => {
      newNameWrap.classList.toggle('hidden', targetSel.value !== '__new__');
    };
    targetSel.addEventListener('change', toggleNewName);
    toggleNewName();

    const frontSel = previewPanel.querySelector('#opt-front-col');
    const backSel = previewPanel.querySelector('#opt-back-col');
    if (frontSel && backSel) {
      frontSel.value = '0';
      backSel.value = parsed.maxCols >= 2 ? '1' : '0';
    }

    const updateTable = () => {
      const tbody = previewPanel.querySelector('#preview-tbody');
      if (isNative) {
        tbody.innerHTML = sampleRows
          .map((r) => `<tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td></tr>`)
          .join('');
        previewPanel.querySelector('#import-summary-hint').textContent =
          `Ready to import ${parsed.nativeData.cards.length.toLocaleString()} cards.`;
        return;
      }

      const fIdx = Number(frontSel.value);
      const bIdx = Number(backSel.value);
      const hasHeader = previewPanel.querySelector('#opt-has-header').checked;
      const cleanHtml = previewPanel.querySelector('#opt-clean-html').checked;
      const unesc = previewPanel.querySelector('#opt-unescape-tsv')?.checked ?? false;

      const dataRows = hasHeader ? parsed.rows.slice(1) : parsed.rows;
      const transform = (val) => {
        let s = String(val ?? '');
        if (unesc) s = unescapeTsvField(s);
        if (cleanHtml) s = cleanAnkiHtml(s);
        return s.trim();
      };

      tbody.innerHTML = dataRows
        .slice(0, 6)
        .map((r) => `<tr><td>${esc(transform(r[fIdx]))}</td><td>${esc(transform(r[bIdx]))}</td></tr>`)
        .join('');
      previewPanel.querySelector('#import-summary-hint').textContent =
        `Showing first ${Math.min(6, dataRows.length)} of ${dataRows.length.toLocaleString()} rows.`;
    };

    if (!isNative) {
      frontSel.addEventListener('change', updateTable);
      backSel.addEventListener('change', updateTable);
      previewPanel.querySelector('#opt-has-header').addEventListener('change', updateTable);
      previewPanel.querySelector('#opt-clean-html').addEventListener('change', updateTable);
      previewPanel.querySelector('#opt-unescape-tsv')?.addEventListener('change', updateTable);
    }
    updateTable();

    previewPanel.querySelector('#commit-import-btn').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = 'Importing…';
      try {
        let targetDeck;
        if (targetSel.value === '__new__') {
          const newName = previewPanel.querySelector('#opt-new-deck-name').value.trim();
          if (!newName) throw new Error('Please enter a name for the new deck.');
          targetDeck = await createDeck({ name: newName });
          decks.push(targetDeck);
        } else {
          targetDeck = decks.find((d) => d.id === targetSel.value);
          if (!targetDeck) throw new Error('Selected deck not found.');
        }

        if (isNative) {
          const preserve = previewPanel.querySelector('#opt-preserve-sched').checked;
          await importNativeDeckData({
            targetDeck,
            cards: parsed.nativeData.cards,
            reviews: parsed.nativeData.reviews,
            preserveScheduling: preserve,
          });
          showToast(
            `Imported ${parsed.nativeData.cards.length.toLocaleString()} cards into "${targetDeck.name}".`,
            'success'
          );
          ctx.navigate('decks');
          return;
        }

        const fIdx = Number(frontSel.value);
        const bIdx = Number(backSel.value);
        const hasHeader = previewPanel.querySelector('#opt-has-header').checked;
        const cleanHtml = previewPanel.querySelector('#opt-clean-html').checked;
        const unesc = previewPanel.querySelector('#opt-unescape-tsv')?.checked ?? false;
        const dupMode = previewPanel.querySelector('#opt-dup-mode').value;

        const dataRows = hasHeader ? parsed.rows.slice(1) : parsed.rows;
        const transform = (val) => {
          let s = String(val ?? '');
          if (unesc) s = unescapeTsvField(s);
          if (cleanHtml) s = cleanAnkiHtml(s);
          return s.trim();
        };

        const extracted = dataRows.map((r) => ({
          front: transform(r[fIdx]),
          back: transform(r[bIdx]),
        }));

        const existing = await listCardsByDeck(targetDeck.id);
        const plan = planCardImport(extracted, existing, dupMode);

        const now = Date.now();
        const toPut = [
          ...plan.toInsert.map((c, idx) =>
            makeNewCard({
              deckId: targetDeck.id,
              front: c.front,
              back: c.back,
              createdAt: now + idx,
            })
          ),
          ...plan.toUpdate.map((c) => ({ ...c, updatedAt: now })),
        ];

        await bulkPutCards(toPut);

        const parts = [];
        if (plan.toInsert.length > 0) parts.push(`${plan.toInsert.length.toLocaleString()} added`);
        if (plan.toUpdate.length > 0) parts.push(`${plan.toUpdate.length.toLocaleString()} updated`);
        if (plan.skipped > 0) parts.push(`${plan.skipped.toLocaleString()} skipped`);
        showToast(`"${targetDeck.name}": ${parts.join(', ') || 'nothing imported'}.`, 'success', 3600);
        ctx.navigate('decks');
      } catch (err) {
        showToast(`Import failed: ${err.message}`, 'error');
        btn.disabled = false;
        btn.textContent = 'Import Cards';
      }
    });
  }

  // Plain-text export handlers
  async function handleTextExport(kind) {
    const selVal = container.querySelector('#export-deck-select').value;
    let cards;
    let namePart;
    if (selVal === '__all__') {
      cards = await listAllCards();
      namePart = 'all-decks';
    } else {
      const deck = decks.find((d) => d.id === selVal);
      cards = await listCardsByDeck(selVal);
      namePart = sanitizeFilename(deck?.name || 'deck');
    }

    if (cards.length === 0) {
      showToast('No cards to export.', 'error');
      return;
    }

    const content = kind === 'csv' ? serializeCsv(cards) : serializeTsv(cards);
    const mime = kind === 'csv' ? 'text/csv;charset=utf-8' : 'text/tab-separated-values;charset=utf-8';
    const filename = `ankiclone-${namePart}.${kind}`;
    const result = await deliverFile(content, filename, mime);
    if (!result.cancelled) {
      showToast(`Exported ${cards.length.toLocaleString()} cards as ${kind.toUpperCase()}.`, 'success');
    }
  }

  container.querySelector('#export-csv-btn').addEventListener('click', () => handleTextExport('csv'));
  container.querySelector('#export-tsv-btn').addEventListener('click', () => handleTextExport('tsv'));
}
