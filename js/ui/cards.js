import {
  getDeck,
  getSettings,
  listCardsByDeck,
  createCard,
  updateCard,
  deleteCard,
} from '../db.js';
import { clampStage, formatDuration, formatCountdown } from '../scheduler.js';
import { esc, openModal, confirmDialog, showToast, formatExactTimestamp } from './helpers.js';

const PAGE_SIZE = 50;

export async function renderCardsView(container, ctx, deckId) {
  const deck = await getDeck(deckId);
  if (ctx.isStale?.()) return;
  if (!deck) {
    showToast('Deck not found.', 'error');
    ctx.navigate('decks');
    return;
  }

  const settings = await getSettings();
  if (ctx.isStale?.()) return;
  let allCards = await listCardsByDeck(deckId);
  if (ctx.isStale?.()) return;
  let searchQuery = '';
  let statusFilter = 'all';
  let visibleCount = PAGE_SIZE;

  function filterCards() {
    const now = Date.now();
    const q = searchQuery.trim().toLowerCase();
    return allCards
      .filter((c) => {
        if (statusFilter === 'new' && c.status !== 'new' && c.dueAt != null) return false;
        if (statusFilter === 'due' && !(c.status !== 'new' && c.dueAt != null && c.dueAt <= now)) return false;
        if (statusFilter === 'learning' && !(c.status !== 'new' && c.dueAt != null)) return false;
        if (q) {
          return c.front.toLowerCase().includes(q) || c.back.toLowerCase().includes(q);
        }
        return true;
      })
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  }

  function renderList() {
    const now = Date.now();
    const filtered = filterCards();
    const slice = filtered.slice(0, visibleCount);
    const listEl = container.querySelector('#cards-list');
    const countEl = container.querySelector('#cards-count');
    const moreBtn = container.querySelector('#load-more-btn');

    countEl.textContent = `${filtered.length.toLocaleString()} of ${allCards.length.toLocaleString()} card${allCards.length === 1 ? '' : 's'}`;

    if (slice.length === 0) {
      listEl.innerHTML = `<div class="empty-state" style="padding:24px;"><p style="margin:0;">No matching cards.</p></div>`;
      moreBtn.classList.add('hidden');
      return;
    }

    listEl.innerHTML = slice
      .map((c) => {
        let meta = 'New';
        if (c.status !== 'new' && c.dueAt != null) {
          const stage = clampStage(c.stage ?? 0, settings.intervals);
          const stageLbl = formatDuration(settings.intervals[stage]);
          const dueLbl = c.dueAt <= now ? 'Due' : formatCountdown(c.dueAt - now);
          meta = `S${stage + 1} (${stageLbl}) · ${dueLbl}`;
        }
        return `
          <div class="card-row" data-card-id="${esc(c.id)}">
            <div class="card-row-text">
              <div class="card-row-front">${esc(c.front)}</div>
              <div class="card-row-back">${esc(c.back)}</div>
            </div>
            <div class="card-row-meta">${esc(meta)}</div>
          </div>
        `;
      })
      .join('');

    listEl.querySelectorAll('.card-row').forEach((row) => {
      row.addEventListener('click', () => {
        const card = allCards.find((c) => c.id === row.dataset.cardId);
        if (card) openCardModal(card);
      });
    });

    if (filtered.length > visibleCount) {
      moreBtn.classList.remove('hidden');
      moreBtn.textContent = `Load more (${(filtered.length - visibleCount).toLocaleString()} remaining)`;
    } else {
      moreBtn.classList.add('hidden');
    }
  }

  function openCardModal(existingCard) {
    const isEdit = Boolean(existingCard);
    openModal({
      title: isEdit ? 'Edit Card' : `Add Card to ${deck.name}`,
      bodyHtml: `
        <form id="card-editor-form">
          <div class="field">
            <label for="card-front">Front</label>
            <textarea id="card-front" class="textarea" required placeholder="Word or phrase…">${esc(existingCard?.front ?? '')}</textarea>
          </div>
          <div class="field">
            <label for="card-back">Back</label>
            <textarea id="card-back" class="textarea" required placeholder="Meaning / translation…">${esc(existingCard?.back ?? '')}</textarea>
          </div>
          ${
            isEdit
              ? `<div class="small muted" style="margin-bottom:10px;">
                  Status: ${esc(existingCard.status)} · Stage ${clampStage(existingCard.stage ?? 0, settings.intervals) + 1}/${settings.intervals.length} · Reps: ${existingCard.reps ?? 0}<br>
                  Next due: ${esc(formatExactTimestamp(existingCard.dueAt))}
                </div>`
              : ''
          }
          <div class="modal-actions" style="justify-content:space-between;">
            <div class="btn-row">
              ${
                isEdit
                  ? `<button type="button" class="btn btn-danger btn-sm" id="card-delete-btn">Delete</button>
                     ${existingCard.status !== 'new' ? `<button type="button" class="btn btn-sm" id="card-reset-btn">Reset to New</button>` : ''}`
                  : ''
              }
            </div>
            <div class="btn-row">
              <button type="button" class="btn" data-cancel>Cancel</button>
              <button type="submit" class="btn btn-primary">${isEdit ? 'Save' : 'Add Card'}</button>
            </div>
          </div>
        </form>
      `,
      onMount(box, close) {
        box.querySelector('#card-front').focus();
        box.querySelector('[data-cancel]').addEventListener('click', close);

        box.querySelector('#card-delete-btn')?.addEventListener('click', async () => {
          const ok = await confirmDialog({
            title: 'Delete card?',
            message: 'This permanently removes the card and its review history.',
            confirmText: 'Delete',
            danger: true,
          });
          if (!ok) return;
          await deleteCard(existingCard.id);
          allCards = allCards.filter((c) => c.id !== existingCard.id);
          close();
          showToast('Card deleted.');
          renderList();
        });

        box.querySelector('#card-reset-btn')?.addEventListener('click', async () => {
          const updated = await updateCard(existingCard.id, {
            status: 'new',
            stage: 0,
            dueAt: null,
          });
          const idx = allCards.findIndex((c) => c.id === existingCard.id);
          if (idx !== -1) allCards[idx] = updated;
          close();
          showToast('Card reset to New.');
          renderList();
        });

        box.querySelector('#card-editor-form').addEventListener('submit', async (e) => {
          e.preventDefault();
          const front = box.querySelector('#card-front').value.trim();
          const back = box.querySelector('#card-back').value.trim();
          if (!front || !back) return;
          if (isEdit) {
            const updated = await updateCard(existingCard.id, { front, back });
            const idx = allCards.findIndex((c) => c.id === existingCard.id);
            if (idx !== -1) allCards[idx] = updated;
            showToast('Card updated.', 'success');
          } else {
            const created = await createCard({ deckId, front, back });
            allCards.push(created);
            showToast('Card added.', 'success');
          }
          close();
          renderList();
        });
      },
    });
  }

  container.innerHTML = `
    <div class="section-heading">
      <div class="btn-row">
        <button type="button" class="btn btn-sm btn-ghost" id="cards-back-btn">← Decks</button>
        <h1 style="font-size:1.2rem;">${esc(deck.name)}</h1>
      </div>
      <div class="btn-row">
        <button type="button" class="btn btn-sm" id="cards-study-btn">Study</button>
        <button type="button" class="btn btn-primary btn-sm" id="cards-add-btn">+ Add Card</button>
      </div>
    </div>

    <div class="search-bar">
      <input id="cards-search" class="input" type="search" placeholder="Search front or back text…">
    </div>

    <div class="filter-pills" id="cards-filters">
      <button type="button" class="pill-btn active" data-filter="all">All</button>
      <button type="button" class="pill-btn" data-filter="due">Due</button>
      <button type="button" class="pill-btn" data-filter="new">New</button>
      <button type="button" class="pill-btn" data-filter="learning">Learning</button>
    </div>

    <div class="small muted" id="cards-count" style="margin-bottom:8px;"></div>
    <div class="card-list" id="cards-list"></div>
    <button type="button" class="btn btn-lg hidden" id="load-more-btn" style="margin-top:12px;">Load more</button>
  `;

  container.querySelector('#cards-back-btn').addEventListener('click', () => ctx.navigate('decks'));
  container.querySelector('#cards-study-btn').addEventListener('click', () => ctx.navigate('study', { deckId }));
  container.querySelector('#cards-add-btn').addEventListener('click', () => openCardModal(null));

  container.querySelector('#cards-search').addEventListener('input', (e) => {
    searchQuery = e.target.value;
    visibleCount = PAGE_SIZE;
    renderList();
  });

  container.querySelectorAll('#cards-filters .pill-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      container.querySelectorAll('#cards-filters .pill-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      statusFilter = btn.dataset.filter;
      visibleCount = PAGE_SIZE;
      renderList();
    });
  });

  container.querySelector('#load-more-btn').addEventListener('click', () => {
    visibleCount += PAGE_SIZE;
    renderList();
  });

  renderList();
}
