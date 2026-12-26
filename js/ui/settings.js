import {
  getSettings,
  saveSettings,
  exportAllData,
  replaceAllData,
  getDatabaseCounts,
  listAllCards,
} from '../db.js';
import {
  DEFAULT_INTERVALS_MS,
  parseDuration,
  formatDuration,
  validateIntervals,
} from '../scheduler.js';
import {
  buildBackupPayload,
  validateBackup,
  deliverFile,
  formatBackupFilename,
} from '../backup.js';
import { esc, confirmDialog, showToast, formatRelativeDate, formatExactTimestamp } from './helpers.js';
import { getBuildInfo, checkForAppUpdate } from '../updater.js';

export async function renderSettingsView(container, ctx) {
  let settings = await getSettings();
  if (ctx.isStale?.()) return;
  let counts = await getDatabaseCounts();
  if (ctx.isStale?.()) return;
  let draftLabels = settings.intervals.map(formatDuration);

  function draw() {
    if (ctx.isStale?.()) return;
    const lastBackupText = settings.lastBackupAt
      ? `${formatRelativeDate(settings.lastBackupAt)} (${formatExactTimestamp(settings.lastBackupAt)})`
      : 'Never';

    container.innerHTML = `
      <div class="section-heading">
        <h1>Settings</h1>
      </div>

      <div class="panel">
        <div class="panel-header">
          <h2 class="panel-title">Learning Interval Ladder</h2>
          <button type="button" class="btn btn-sm btn-ghost" id="reset-ladder-btn">Reset Defaults</button>
        </div>
        <p class="small muted" style="margin-top:0;">
          Use units like <code>30s</code>, <code>10m</code>, <code>1h</code>, <code>1d</code>, <code>7d</code>, <code>30d</code>, <code>1y</code>.
          All intervals use strict timestamps (<code>1d</code> = exact 24 hours).
          Review buttons shift <strong>−2</strong>, <strong>−1</strong>, <strong>Stay</strong>, <strong>+1</strong>, or <strong>+2</strong> steps along this ladder.
        </p>
        <div class="ladder-list" id="ladder-list"></div>
        <div id="ladder-error" class="small" style="color:var(--danger); margin-bottom:8px;"></div>
        <div class="btn-row">
          <button type="button" class="btn btn-sm" id="add-step-btn">+ Add Step</button>
          <button type="button" class="btn btn-primary btn-sm" id="save-ladder-btn">Save Ladder</button>
        </div>
      </div>

      <div class="panel">
        <div class="panel-header">
          <h2 class="panel-title">Study &amp; Appearance</h2>
        </div>
        <div class="grid-2">
          <div class="field">
            <label for="setting-new-limit">New Cards per Batch (Global)</label>
            <input id="setting-new-limit" class="input" type="number" min="0" step="1" value="${esc(settings.dailyNewLimit)}">
          </div>
          <div class="field">
            <label for="setting-reminder-days">Backup Reminder (days, 0 = off)</label>
            <input id="setting-reminder-days" class="input" type="number" min="0" step="1" value="${esc(settings.backupReminderDays ?? 14)}">
          </div>
        </div>
        <div class="field">
          <label for="setting-theme">Theme</label>
          <select id="setting-theme" class="select">
            <option value="system" ${settings.theme === 'system' ? 'selected' : ''}>System default</option>
            <option value="light" ${settings.theme === 'light' ? 'selected' : ''}>Light</option>
            <option value="dark" ${settings.theme === 'dark' ? 'selected' : ''}>Dark</option>
          </select>
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="save-prefs-btn">Save Preferences</button>
      </div>

      <div class="panel">
        <div class="panel-header">
          <h2 class="panel-title">Full Backup &amp; Restore</h2>
          <span class="badge">JSON v1</span>
        </div>
        <div class="stats-grid">
          <div class="stat-box">
            <div class="stat-val">${counts.deckCount.toLocaleString()}</div>
            <div class="stat-lbl">Decks</div>
          </div>
          <div class="stat-box">
            <div class="stat-val">${counts.cardCount.toLocaleString()}</div>
            <div class="stat-lbl">Cards</div>
          </div>
          <div class="stat-box">
            <div class="stat-val">${counts.reviewCount.toLocaleString()}</div>
            <div class="stat-lbl">Reviews</div>
          </div>
        </div>
        <p class="small muted" style="margin-top:0;">
          Last backup: <strong>${esc(lastBackupText)}</strong><br>
          Browser storage is not guaranteed permanent on iOS. Save full JSON backups to iCloud Drive or your computer regularly.
        </p>
        <input id="restore-file-input" type="file" class="file-input-hidden">
        <div class="btn-row">
          <button type="button" class="btn btn-primary" id="export-backup-btn">Export Full Backup (.json)</button>
          <button type="button" class="btn" id="restore-backup-btn">Restore From Backup…</button>
        </div>
        <div id="restore-status" style="margin-top:10px;"></div>
      </div>

      ${renderVersionPanel()}
    `;

    drawLadderRows();

    // Backup export
    container.querySelector('#export-backup-btn').addEventListener('click', async () => {
      try {
        const data = await exportAllData();
        const nowTs = Date.now();
        data.settings.lastBackupAt = nowTs;
        const payload = buildBackupPayload(data, nowTs);
        const result = await deliverFile(
          JSON.stringify(payload, null, 2),
          formatBackupFilename(new Date(nowTs)),
          'application/json'
        );
        if (!result.cancelled) {
          syncDraftFromInputs();
          await saveSettings(data.settings);
          settings = data.settings;
          showToast('Full backup saved.', 'success');
          draw();
        }
      } catch (err) {
        showToast(`Backup failed: ${err.message}`, 'error');
      }
    });

    // Backup restore
    const restoreInput = container.querySelector('#restore-file-input');
    const restoreStatus = container.querySelector('#restore-status');
    container.querySelector('#restore-backup-btn').addEventListener('click', () => restoreInput.click());

    restoreInput.addEventListener('change', async () => {
      const file = restoreInput.files?.[0];
      restoreInput.value = '';
      if (!file) return;
      restoreStatus.innerHTML = '';

      let parsed;
      try {
        const text = await file.text();
        parsed = JSON.parse(text);
      } catch (err) {
        restoreStatus.innerHTML = `<div class="banner banner-danger" style="margin:0;">Could not parse JSON: ${esc(err.message)}. Existing data was not changed.</div>`;
        return;
      }

      const check = validateBackup(parsed);
      if (!check.ok) {
        restoreStatus.innerHTML = `<div class="banner banner-danger" style="margin:0; display:block;">
          <strong>Invalid backup file (existing data untouched):</strong>
          <ul style="margin:6px 0 0; padding-left:18px;">
            ${check.errors.map((e) => `<li>${esc(e)}</li>`).join('')}
          </ul>
        </div>`;
        return;
      }

      const s = check.summary;
      const ok = await confirmDialog({
        title: 'Replace all local data?',
        message:
          `Validated backup (schema v${s.schemaVersion}):\n` +
          `• ${s.deckCount.toLocaleString()} deck(s)\n` +
          `• ${s.cardCount.toLocaleString()} card(s)\n` +
          `• ${s.reviewCount.toLocaleString()} review record(s)\n` +
          `• Exported: ${formatExactTimestamp(s.exportedAt)}\n\n` +
          `This will replace your current database on this device.`,
        confirmText: 'Restore Backup',
        danger: true,
      });

      if (!ok) return;

      try {
        await replaceAllData(parsed);
        settings = await getSettings();
        counts = await getDatabaseCounts();
        draftLabels = settings.intervals.map(formatDuration);
        ctx.applyTheme(settings.theme);
        showToast('Backup restored successfully!', 'success');
        draw();
      } catch (err) {
        restoreStatus.innerHTML = `<div class="banner banner-danger" style="margin:0;">Restore failed: ${esc(err.message)}</div>`;
      }
    });

    // Ladder controls
    container.querySelector('#add-step-btn').addEventListener('click', () => {
      syncDraftFromInputs();
      const lastLabel = draftLabels[draftLabels.length - 1];
      const lastMs = parseDuration(lastLabel) ?? settings.intervals[settings.intervals.length - 1] ?? 60000;
      draftLabels.push(formatDuration(lastMs * 2));
      drawLadderRows();
    });

    container.querySelector('#reset-ladder-btn').addEventListener('click', () => {
      draftLabels = DEFAULT_INTERVALS_MS.map(formatDuration);
      container.querySelector('#ladder-error').textContent = '';
      drawLadderRows();
    });

    container.querySelector('#save-ladder-btn').addEventListener('click', async () => {
      const errEl = container.querySelector('#ladder-error');
      errEl.textContent = '';

      const inputs = [...container.querySelectorAll('.ladder-step-input')];
      const parsedMs = [];
      for (let i = 0; i < inputs.length; i++) {
        const ms = parseDuration(inputs[i].value);
        if (ms === null) {
          errEl.textContent = `Invalid duration at step ${i + 1}: "${inputs[i].value}". Use formats like 10m, 1h, 3d, 1y.`;
          return;
        }
        parsedMs.push(ms);
      }

      const check = validateIntervals(parsedMs);
      if (!check.ok) {
        errEl.textContent = check.error;
        return;
      }

      // Warn if shortening ladder clamps existing cards
      if (check.intervals.length < settings.intervals.length) {
        const allCards = await listAllCards();
        const maxNew = check.intervals.length - 1;
        const clamped = allCards.filter((c) => (c.stage ?? 0) > maxNew).length;
        if (clamped > 0) {
          const proceed = await confirmDialog({
            title: 'Shorten interval ladder?',
            message: `${clamped.toLocaleString()} card(s) are currently above stage ${maxNew + 1} and will be treated as the new final stage (${formatDuration(check.intervals[maxNew])}).`,
            confirmText: 'Save Ladder',
          });
          if (!proceed) return;
        }
      }

      settings = { ...settings, intervals: check.intervals };
      await saveSettings(settings);
      draftLabels = settings.intervals.map(formatDuration);
      drawLadderRows();
      showToast('Interval ladder saved.', 'success');
    });

    // Preferences save
    container.querySelector('#save-prefs-btn').addEventListener('click', async () => {
      const rawNewLimit = Number(container.querySelector('#setting-new-limit').value);
      const dailyNewLimit = Number.isFinite(rawNewLimit) ? Math.max(0, Math.trunc(rawNewLimit)) : 20;
      const rawReminder = Number(container.querySelector('#setting-reminder-days').value);
      const backupReminderDays = Number.isFinite(rawReminder) ? Math.max(0, Math.trunc(rawReminder)) : 14;
      const theme = container.querySelector('#setting-theme').value;
      settings = { ...settings, dailyNewLimit, backupReminderDays, theme };
      await saveSettings(settings);
      ctx.applyTheme(theme);
      showToast('Preferences saved.', 'success');
    });

    // Manual update check
    const checkBtn = container.querySelector('#check-update-btn');
    const updateStatusEl = container.querySelector('#update-status-text');
    if (checkBtn && updateStatusEl) {
      checkBtn.addEventListener('click', async () => {
        checkBtn.disabled = true;
        updateStatusEl.textContent = 'Checking for updates…';
        try {
          const res = await checkForAppUpdate({ force: true, silent: false });
          updateStatusEl.textContent = res.message;
        } catch (err) {
          updateStatusEl.textContent = `Check failed: ${err.message}`;
        } finally {
          checkBtn.disabled = false;
        }
      });
    }
  }

  function renderVersionPanel() {
    const info = getBuildInfo();
    const commitBadge = info.commitUrl
      ? `<a href="${esc(info.commitUrl)}" target="_blank" rel="noopener" class="badge" style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace; text-decoration:none;"><code>${esc(info.commit)}</code></a>`
      : `<span class="badge" style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;"><code>${esc(info.commit)}</code></span>`;
    const builtLine = info.builtAt ? ` · Built ${esc(formatExactTimestamp(info.builtAt))}` : '';
    return `
      <div class="panel">
        <div class="panel-header">
          <h2 class="panel-title">App Version &amp; Updates</h2>
          ${commitBadge}
        </div>
        <p class="small muted" style="margin-top:0;">
          Running commit <code>${esc(info.commit)}</code>${builtLine}.<br>
          Automatically checks for new updates whenever you open or return to the app. Updates never touch your local decks or progress.
        </p>
        <div class="btn-row">
          <button type="button" class="btn btn-sm" id="check-update-btn">Check for Update</button>
          <span class="small muted" id="update-status-text"></span>
        </div>
      </div>
    `;
  }

  function syncDraftFromInputs() {
    const inputs = [...container.querySelectorAll('.ladder-step-input')];
    draftLabels = inputs.map((inp) => inp.value);
  }

  function drawLadderRows() {
    const listEl = container.querySelector('#ladder-list');
    listEl.innerHTML = draftLabels
      .map(
        (label, idx) => `
        <div class="ladder-row">
          <span class="ladder-index">Stage ${idx + 1}</span>
          <input type="text" class="input ladder-step-input" value="${esc(label)}" aria-label="Stage ${idx + 1} interval">
          <button type="button" class="btn btn-sm btn-ghost" data-remove="${idx}" ${draftLabels.length <= 1 ? 'disabled' : ''} title="Remove stage">✕</button>
        </div>
      `
      )
      .join('');

    listEl.querySelectorAll('[data-remove]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncDraftFromInputs();
        const idx = Number(btn.dataset.remove);
        if (draftLabels.length > 1) {
          draftLabels.splice(idx, 1);
          drawLadderRows();
        }
      });
    });
  }

  draw();
}
