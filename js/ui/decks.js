import {
  listDecks,
  listAllCards,
  createDeck,
  updateDeck,
  deleteDeck,
  getSettings,
  exportAllData,
  saveSettings,
  listAllReviews,
} from '../db.js';
import {
  getDeckStats,
  summarizeTodayReviews,
  estimateDeckPaceByDeck,
  estimateDeckTimeLeftMs,
  formatTimeLeft,
} from '../scheduler.js';
import { buildBackupPayload, deliverFile, formatBackupFilename } from '../backup.js';
import { esc, openModal, confirmDialog, showToast, formatRelativeDate } from './helpers.js';

export async function renderDecksView(container, ctx) {
  let destroyed = false;

  async function refresh() {
    if (destroyed || ctx.isStale?.()) return;
    const now = Date.now();
    const [settings, decks, allCards, allReviews] = await Promise.all([
      getSettings(),
      listDecks(),
      listAllCards(),
      listAllReviews(),
    ]);
    if (destroyed || ctx.isStale?.()) return;
    const todayStats = summarizeTodayReviews(allReviews, now);
    const paceByDeck = estimateDeckPaceByDeck(allReviews);
    const cardsByDeck = new Map();
    for (const d of decks) cardsByDeck.set(d.id, []);
    for (const c of allCards) {
      if (!cardsByDeck.has(c.deckId)) cardsByDeck.set(c.deckId, []);
      cardsByDeck.get(c.deckId).push(c);
    }

    // Backup freshness banner
    let bannerHtml = '';
    const totalCards = allCards.length;
    const reminderMs = (settings.backupReminderDays ?? 14) * 24 * 60 * 60 * 1000;
    if (totalCards > 0 && reminderMs > 0) {
      const last = settings.lastBackupAt;
      if (!last || now - last > reminderMs) {
        const msg = last
          ? `Last backup was ${formatRelativeDate(last)}. Save a fresh copy to stay safe.`
          : `You have ${totalCards.toLocaleString()} card${totalCards === 1 ? '' : 's'} with no backup saved yet.`;
        bannerHtml = `
          <div class="banner banner-warning">
            <span>${esc(msg)}</span>
            <button type="button" class="btn btn-sm" id="quick-backup-btn">Back up now</button>
          </div>
        `;
      }
    }

    let bodyHtml = '';
    if (decks.length === 0) {
      bodyHtml = `
        <div class="empty-state">
          <h2>No decks yet</h2>
          <p>Create your first vocabulary deck or import a CSV / TSV / Anki text file.</p>
          <div class="btn-row" style="justify-content:center;">
            <button type="button" class="btn btn-primary" id="empty-new-deck">+ New Deck</button>
            <button type="button" class="btn" id="empty-import-btn">Import Deck</button>
          </div>
        </div>
      `;
    } else {
      const cardsHtml = decks
        .map((deck) => {
          const deckCards = cardsByDeck.get(deck.id) || [];
          const stats = getDeckStats(deckCards, deck, settings.dailyNewLimit, now);
          const readyCount = stats.due + stats.newAvailable;
          const reviewedCount = stats.learning;
          const paceInfo = paceByDeck.get(deck.id);
          const timeLeftMs = estimateDeckTimeLeftMs({
            totalCards: stats.total,
            remainingNew: stats.newTotal,
            dueCount: stats.due,
            totalTimeSpentMs: paceInfo?.totalMs || 0,
            timedCardCount: paceInfo?.reviewedCardCount || 0,
          });
          const timeLeftLabel = formatTimeLeft(timeLeftMs);

          return `
            <div class="deck-card" data-deck-id="${esc(deck.id)}">
              <div class="deck-top">
                <div style="min-width:0; flex:1;">
                  <h2 class="deck-name">${esc(deck.name)}</h2>
                  ${deck.description ? `<p class="deck-desc">${esc(deck.description)}</p>` : ''}
                </div>
                <span class="deck-card-count">${deck.reverseMode ? '⇄ · ' : ''}${stats.total.toLocaleString()} card${stats.total === 1 ? '' : 's'}</span>
              </div>
              <div class="deck-stats">
                <span class="badge ${stats.due > 0 ? 'badge-due' : ''}">${stats.due.toLocaleString()} due</span>
                <span class="badge ${stats.newTotal > 0 ? 'badge-new' : ''}">${stats.newTotal.toLocaleString()} remaining</span>
                <span class="badge ${reviewedCount > 0 ? 'badge-ok' : ''}">${reviewedCount.toLocaleString()} reviewed</span>
                <span class="badge">${esc(timeLeftLabel)} left</span>
              </div>
              <div class="deck-actions">
                <button type="button" class="btn ${readyCount > 0 ? 'btn-primary' : ''} btn-study" data-action="study">Study</button>
                <button type="button" class="btn" data-action="cards">Cards</button>
                <button type="button" class="btn btn-ghost btn-sm" data-action="edit">Edit</button>
                <button type="button" class="btn btn-ghost btn-sm" data-action="delete" style="color:var(--danger);">Delete</button>
              </div>
            </div>
          `;
        })
        .join('');

      bodyHtml = `<div class="deck-list">${cardsHtml}</div>`;
    }

    container.innerHTML = `
      <div class="section-heading">
        <div class="btn-row">
          <h1>Decks</h1>
          <span class="badge ${todayStats.total > 0 ? 'badge-ok' : ''}">${todayStats.total.toLocaleString()} reviewed today</span>
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="new-deck-btn">+ New Deck</button>
      </div>
      ${bannerHtml}
      ${bodyHtml}
    `;

    const quickBackup = container.querySelector('#quick-backup-btn');
    if (quickBackup) {
      quickBackup.addEventListener('click', async () => {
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
            await saveSettings(data.settings);
            showToast('Backup saved.', 'success');
            refresh();
          }
        } catch (err) {
          showToast(`Backup failed: ${err.message}`, 'error');
        }
      });
    }

    const openCreateModal = () => openDeckModal(null, settings, refresh);
    container.querySelector('#new-deck-btn')?.addEventListener('click', openCreateModal);
    container.querySelector('#empty-new-deck')?.addEventListener('click', openCreateModal);
    container.querySelector('#empty-import-btn')?.addEventListener('click', () => ctx.navigate('import'));

    container.querySelectorAll('.deck-card').forEach((cardEl) => {
      const deckId = cardEl.dataset.deckId;
      const deck = decks.find((d) => d.id === deckId);
      if (!deck) return;

      cardEl.querySelector('[data-action="study"]').addEventListener('click', () => {
        ctx.navigate('study', { deckId });
      });
      cardEl.querySelector('[data-action="cards"]').addEventListener('click', () => {
        ctx.navigate('cards', { deckId });
      });
      cardEl.querySelector('[data-action="edit"]').addEventListener('click', () => {
        openDeckModal(deck, settings, refresh);
      });
      cardEl.querySelector('[data-action="delete"]').addEventListener('click', async () => {
        const count = (cardsByDeck.get(deckId) || []).length;
        const ok = await confirmDialog({
          title: `Delete "${deck.name}"?`,
          message: `This will permanently remove the deck, all ${count.toLocaleString()} card${count === 1 ? '' : 's'}, and their review history from this device.`,
          confirmText: 'Delete Deck',
          danger: true,
        });
        if (!ok) return;
        await deleteDeck(deckId);
        showToast(`Deleted "${deck.name}".`);
        refresh();
      });
    });
  }

  function onVisibilityChange() {
    if (destroyed || ctx.isStale?.()) return;
    if (document.visibilityState !== 'visible') return;
    const modalOpen = !document.getElementById('modal-root')?.classList.contains('hidden');
    if (modalOpen) return;
    refresh();
  }

  document.addEventListener('visibilitychange', onVisibilityChange);
  await refresh();

  return () => {
    destroyed = true;
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}

function openDeckModal(existingDeck, settings, onSaved) {
  const isEdit = Boolean(existingDeck);
  openModal({
    title: isEdit ? 'Edit Deck' : 'New Deck',
    bodyHtml: `
      <form id="deck-form">
        <div class="field">
          <label for="deck-name-input">Deck Name</label>
          <input id="deck-name-input" class="input" type="text" required placeholder="e.g. Japanese Core 2k" value="${esc(existingDeck?.name ?? '')}">
        </div>
        <div class="field">
          <label for="deck-desc-input">Description (optional)</label>
          <input id="deck-desc-input" class="input" type="text" placeholder="Optional note" value="${esc(existingDeck?.description ?? '')}">
        </div>
        <div class="field">
          <label for="deck-limit-input">New Cards per Batch (leave blank for global: ${settings.dailyNewLimit})</label>
          <input id="deck-limit-input" class="input" type="number" min="0" step="1" placeholder="Global default (${settings.dailyNewLimit})" value="${existingDeck?.dailyNewLimit ?? ''}">
        </div>
        <label class="checkbox-row">
          <input id="deck-reverse-input" type="checkbox" ${existingDeck?.reverseMode ? 'checked' : ''}>
          <span>Reverse mode (show Back first, then Front)</span>
        </label>
        <div class="modal-actions">
          <button type="button" class="btn" data-cancel>Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Save Changes' : 'Create Deck'}</button>
        </div>
      </form>
    `,
    onMount(box, close) {
      const form = box.querySelector('#deck-form');
      const nameInput = box.querySelector('#deck-name-input');
      nameInput.focus();
      box.querySelector('[data-cancel]').addEventListener('click', close);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = nameInput.value.trim();
        if (!name) return;
        const description = box.querySelector('#deck-desc-input').value.trim();
        const rawLimit = box.querySelector('#deck-limit-input').value.trim();
        const parsedNum = Number(rawLimit);
        const dailyNewLimit =
          rawLimit === '' || !Number.isFinite(parsedNum) ? null : Math.max(0, Math.trunc(parsedNum));
        const reverseMode = box.querySelector('#deck-reverse-input').checked;

        if (isEdit) {
          await updateDeck(existingDeck.id, { name, description, dailyNewLimit, reverseMode });
          showToast('Deck updated.', 'success');
        } else {
          await createDeck({ name, description, dailyNewLimit, reverseMode });
          showToast(`Created "${name}".`, 'success');
        }
        close();
        onSaved();
      });
    },
  });
}
