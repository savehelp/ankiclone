import {
  getDeck,
  getSettings,
  listCardsByDeck,
  recordReview,
  undoReview,
  updateCard,
  deleteCard,
  updateDeck,
} from '../db.js';
import {
  selectNextCard,
  getButtonPreviews,
  computeReview,
  getLocalDateKey,
  getNewIntroducedToday,
  formatDuration,
  formatCountdown,
  clampStage,
} from '../scheduler.js';
import { esc, openModal, confirmDialog, showToast, formatExactTimestamp } from './helpers.js';

export function renderCardSideHtml(text, isQuestion = false) {
  const str = String(text ?? '');
  if (!str.includes('\n\n') && !str.includes('\n---\n')) {
    const cls = isQuestion ? 'flashcard-front' : 'flashcard-back';
    return `<div class="${cls}">${esc(str)}</div>`;
  }
  const blocks = str
    .split(/\n\n+/)
    .map((b) => b.trim())
    .filter(Boolean);
  if (blocks.length <= 1) {
    const lines = str.split('\n');
    const parts = [];
    for (const line of lines) {
      if (line.trim() === '---') {
        parts.push('<hr class="flashcard-back-hr">');
      } else {
        parts.push(`<div>${esc(line)}</div>`);
      }
    }
    return `<div class="flashcard-back multiline">${parts.join('')}</div>`;
  }
  const htmlParts = blocks.map((block, i) => {
    if (block === '---') return '<hr class="flashcard-back-hr">';
    const cls = i === 0 ? 'flashcard-back-primary' : 'flashcard-back-extra';
    return `<div class="${cls}">${esc(block)}</div>`;
  });
  return `<div class="flashcard-back multiline">${htmlParts.join('')}</div>`;
}

export async function renderStudyView(container, ctx, deckId) {
  let deck = await getDeck(deckId);
  if (!deck) {
    showToast('Deck not found.', 'error');
    ctx.navigate('decks');
    return () => {};
  }

  const settings = await getSettings();
  let cards = await listCardsByDeck(deckId);
  let extraNewAllowed = 0;
  let forceStudyEarlyCardId = null;
  let revealed = false;
  let lastAction = null;
  let sessionCount = 0;
  let countdownTimer = null;
  let destroyed = false;

  const clearTimer = () => {
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  };

  function getActiveCardAndQueue(now) {
    const q = selectNextCard(cards, deck, settings.dailyNewLimit, now, extraNewAllowed);
    if (q.card) {
      forceStudyEarlyCardId = null;
      return { q, activeCard: q.card, isEarly: false };
    }
    if (forceStudyEarlyCardId) {
      const early = cards.find((c) => c.id === forceStudyEarlyCardId) || null;
      if (early) {
        return { q, activeCard: early, isEarly: true };
      }
      forceStudyEarlyCardId = null;
    }
    return { q, activeCard: null, isEarly: false };
  }

  async function applyRating(delta) {
    const now = Date.now();
    const { activeCard } = getActiveCardAndQueue(now);
    if (!activeCard || !revealed) return;

    const prevCard = { ...activeCard };
    const prevDeckState = {
      deckId: deck.id,
      newIntroducedDate: deck.newIntroducedDate ?? null,
      newIntroducedCount: deck.newIntroducedCount ?? 0,
    };

    const { updatedCard, reviewRecord } = computeReview(activeCard, delta, settings.intervals, now);

    let deckNewUpdate = null;
    if (prevCard.status === 'new' || prevCard.dueAt == null) {
      const today = getLocalDateKey(now);
      const countToday = getNewIntroducedToday(deck, now);
      deckNewUpdate = {
        deckId: deck.id,
        newIntroducedDate: today,
        newIntroducedCount: countToday + 1,
      };
    }

    const updatedDeck = await recordReview(updatedCard, reviewRecord, deckNewUpdate);
    if (updatedDeck) deck = updatedDeck;

    const idx = cards.findIndex((c) => c.id === updatedCard.id);
    if (idx !== -1) cards[idx] = updatedCard;

    lastAction = {
      previousCard: prevCard,
      reviewId: reviewRecord.id,
      previousDeckNewState: deckNewUpdate ? prevDeckState : null,
      newCardId: updatedCard.id,
    };
    sessionCount++;
    forceStudyEarlyCardId = null;
    revealed = false;
    draw();
  }

  async function performUndo() {
    if (!lastAction) return;
    const action = lastAction;
    lastAction = null;
    const restoredDeck = await undoReview(action.previousCard, action.reviewId, action.previousDeckNewState);
    if (restoredDeck) deck = restoredDeck;
    const idx = cards.findIndex((c) => c.id === action.previousCard.id);
    if (idx !== -1) cards[idx] = action.previousCard;
    if (sessionCount > 0) sessionCount--;
    revealed = false;
    showToast('Undid last review.');
    draw();
  }

  function openEditCurrentModal(card) {
    openModal({
      title: 'Edit Card',
      bodyHtml: `
        <form id="edit-study-card-form">
          <div class="field">
            <label for="sc-front">Front</label>
            <textarea id="sc-front" class="textarea" required>${esc(card.front)}</textarea>
          </div>
          <div class="field">
            <label for="sc-back">Back</label>
            <textarea id="sc-back" class="textarea" required>${esc(card.back)}</textarea>
          </div>
          <div class="small muted" style="margin-bottom:8px;">
            Status: ${esc(card.status)} · Stage ${clampStage(card.stage, settings.intervals) + 1}/${settings.intervals.length} · Next due: ${esc(formatExactTimestamp(card.dueAt))}
          </div>
          <div class="modal-actions" style="justify-content:space-between;">
            <button type="button" class="btn btn-danger btn-sm" id="sc-delete">Delete</button>
            <div class="btn-row">
              <button type="button" class="btn" data-cancel>Cancel</button>
              <button type="submit" class="btn btn-primary">Save</button>
            </div>
          </div>
        </form>
      `,
      onMount(box, close) {
        box.querySelector('[data-cancel]').addEventListener('click', close);
        box.querySelector('#sc-delete').addEventListener('click', async () => {
          const ok = await confirmDialog({
            title: 'Delete card?',
            message: 'This will permanently delete this card and its review history.',
            confirmText: 'Delete',
            danger: true,
          });
          if (!ok) return;
          await deleteCard(card.id);
          cards = cards.filter((c) => c.id !== card.id);
          if (lastAction && lastAction.newCardId === card.id) lastAction = null;
          revealed = false;
          close();
          showToast('Card deleted.');
          draw();
        });
        box.querySelector('#edit-study-card-form').addEventListener('submit', async (e) => {
          e.preventDefault();
          const front = box.querySelector('#sc-front').value.trim();
          const back = box.querySelector('#sc-back').value.trim();
          if (!front || !back) return;
          const updated = await updateCard(card.id, { front, back });
          const idx = cards.findIndex((c) => c.id === card.id);
          if (idx !== -1) cards[idx] = updated;
          close();
          showToast('Card updated.', 'success');
          draw();
        });
      },
    });
  }

  function onKeyDown(e) {
    if (destroyed) return;
    const modalOpen = !document.getElementById('modal-root')?.classList.contains('hidden');
    if (modalOpen) return;
    if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;

    const { activeCard } = getActiveCardAndQueue(Date.now());
    if (!activeCard) {
      if ((e.key === 'z' || e.key === 'Z') && lastAction) {
        e.preventDefault();
        performUndo();
      }
      return;
    }

    if (!revealed && (e.code === 'Space' || e.key === 'Enter')) {
      e.preventDefault();
      revealed = true;
      draw();
      return;
    }

    if (revealed) {
      const map = { '1': -2, '2': -1, '3': 0, '4': 1, '5': 2 };
      if (Object.prototype.hasOwnProperty.call(map, e.key)) {
        e.preventDefault();
        applyRating(map[e.key]);
        return;
      }
    }

    if (e.key === 'z' || e.key === 'Z') {
      e.preventDefault();
      performUndo();
    }
  }

  document.addEventListener('keydown', onKeyDown);

  async function toggleReverseMode() {
    const next = !deck.reverseMode;
    deck = await updateDeck(deck.id, { reverseMode: next });
    revealed = false;
    showToast(next ? 'Reverse mode ON (Back → Front)' : 'Reverse mode OFF (Front → Back)');
    draw();
  }

  function draw() {
    if (destroyed) return;
    clearTimer();

    const now = Date.now();
    const { q, activeCard, isEarly } = getActiveCardAndQueue(now);
    const isReversed = Boolean(deck.reverseMode);

    const topbar = `
      <div class="study-topbar">
        <button type="button" class="btn btn-sm btn-ghost" id="study-back">← Decks</button>
        <div class="study-meta">
          <div class="study-deck-name">${esc(deck.name)}</div>
          <div class="study-counts">
            <strong class="due">${q.dueCount}</strong> due · <strong class="new">${q.newRemainingToday}</strong> new
            ${sessionCount > 0 ? ` · ${sessionCount} done` : ''}
          </div>
        </div>
        <div class="btn-row" style="gap:4px;">
          <button type="button" class="btn btn-sm ${isReversed ? 'btn-primary' : 'btn-ghost'}" id="study-reverse" title="Toggle Front ↔ Back">⇄</button>
          <button type="button" class="btn btn-sm btn-ghost" id="study-undo" ${lastAction ? '' : 'disabled'} title="Undo (Z)">Undo</button>
          ${activeCard ? `<button type="button" class="btn btn-sm btn-ghost" id="study-edit" title="Edit card">Edit</button>` : ''}
        </div>
      </div>
    `;

    if (!activeCard) {
      let body = '';
      if (cards.length === 0) {
        body = `
          <div class="study-done">
            <h2>This deck is empty</h2>
            <p class="muted">Add some cards or import a file to start studying.</p>
            <div class="btn-row" style="justify-content:center; margin-top:14px;">
              <button type="button" class="btn btn-primary" id="done-cards-btn">Add / Manage Cards</button>
              <button type="button" class="btn" id="done-decks-btn">Back to Decks</button>
            </div>
          </div>
        `;
      } else {
        const hasNextDue = q.nextDueAt !== null;
        const countdownHtml = hasNextDue
          ? `<div class="muted small">Next card due in</div><div class="countdown" id="due-countdown">${esc(formatCountdown(q.nextDueAt - now))}</div>`
          : '';
        const newLimitReached = q.totalNew > 0 && q.newRemainingToday === 0;

        body = `
          <div class="study-done">
            <h2>${newLimitReached ? 'Daily new limit reached' : 'All caught up!'}</h2>
            <p class="muted">
              ${sessionCount > 0 ? `You completed ${sessionCount} review${sessionCount === 1 ? '' : 's'} this session. ` : ''}
              ${newLimitReached ? `${q.totalNew.toLocaleString()} new card${q.totalNew === 1 ? '' : 's'} still waiting.` : 'No cards are currently due.'}
            </p>
            ${countdownHtml}
            <div class="btn-row" style="justify-content:center; margin-top:16px;">
              ${newLimitReached ? `<button type="button" class="btn btn-primary" id="study-more-new">Study +10 New Cards</button>` : ''}
              ${hasNextDue ? `<button type="button" class="btn ${newLimitReached ? '' : 'btn-primary'}" id="study-early-btn">Study Next Card Early</button>` : ''}
              <button type="button" class="btn" id="done-decks-btn">Back to Decks</button>
            </div>
          </div>
        `;
      }

      container.innerHTML = topbar + body;
      container.querySelector('#study-back').addEventListener('click', () => ctx.navigate('decks'));
      container.querySelector('#study-reverse').addEventListener('click', toggleReverseMode);
      container.querySelector('#study-undo').addEventListener('click', performUndo);
      container.querySelector('#done-decks-btn')?.addEventListener('click', () => ctx.navigate('decks'));
      container.querySelector('#done-cards-btn')?.addEventListener('click', () => ctx.navigate('cards', { deckId }));
      container.querySelector('#study-more-new')?.addEventListener('click', () => {
        extraNewAllowed += 10;
        draw();
      });
      container.querySelector('#study-early-btn')?.addEventListener('click', () => {
        if (q.nextUpcomingCard) {
          forceStudyEarlyCardId = q.nextUpcomingCard.id;
          revealed = false;
          draw();
        }
      });

      if (q.nextDueAt !== null) {
        countdownTimer = setInterval(() => {
          const remaining = q.nextDueAt - Date.now();
          if (remaining <= 0) {
            clearTimer();
            draw();
            return;
          }
          const el = container.querySelector('#due-countdown');
          if (el) el.textContent = formatCountdown(remaining);
        }, 1000);
      }
      return;
    }

    const stageIdx = clampStage(activeCard.stage ?? 0, settings.intervals);
    const basePill =
      activeCard.status === 'new' || activeCard.dueAt == null
        ? 'New'
        : `${isEarly ? 'Early · ' : ''}Stage ${stageIdx + 1}/${settings.intervals.length} · ${formatDuration(settings.intervals[stageIdx])}`;
    const pillText = isReversed ? `⇄ · ${basePill}` : basePill;

    const questionText = isReversed ? activeCard.back : activeCard.front;
    const answerText = isReversed ? activeCard.front : activeCard.back;

    const previews = getButtonPreviews(activeCard, settings.intervals);

    const footerHtml = !revealed
      ? `<button type="button" class="btn btn-primary btn-lg" id="show-answer-btn">Show Answer</button>
         <div class="keyboard-hint">Space or Enter to reveal</div>`
      : `<div class="rating-grid">
          ${previews
            .map(
              (p) => `
              <button type="button" class="rate-btn ${p.cls}" data-delta="${p.delta}" title="${esc(p.title)} (Key ${p.key})">
                <span class="rate-label">${esc(p.label)}</span>
                <span class="rate-interval">${esc(p.intervalLabel)}</span>
              </button>
            `
            )
            .join('')}
        </div>
        <div class="keyboard-hint">Keys: 1 (−2) · 2 (−1) · 3 (Stay) · 4 (+1) · 5 (+2) · Z (Undo)</div>`;

    container.innerHTML = `
      ${topbar}
      <div class="flashcard-stage">
        <div class="flashcard ${!revealed ? 'tappable' : ''}" id="flashcard-surface">
          <div class="flashcard-pill">${esc(pillText)}</div>
          ${renderCardSideHtml(questionText, true)}
          ${
            revealed
              ? `<div class="flashcard-divider"></div>${renderCardSideHtml(answerText, false)}`
              : `<div class="flashcard-hint">Tap card to reveal answer</div>`
          }
        </div>
      </div>
      <div class="study-footer">${footerHtml}</div>
    `;

    container.querySelector('#study-back').addEventListener('click', () => ctx.navigate('decks'));
    container.querySelector('#study-reverse').addEventListener('click', toggleReverseMode);
    container.querySelector('#study-undo').addEventListener('click', performUndo);
    container.querySelector('#study-edit')?.addEventListener('click', () => openEditCurrentModal(activeCard));

    if (!revealed) {
      const reveal = () => {
        revealed = true;
        draw();
      };
      container.querySelector('#show-answer-btn').addEventListener('click', reveal);
      container.querySelector('#flashcard-surface').addEventListener('click', () => {
        // Don't hijack text selection
        const sel = window.getSelection();
        if (sel && sel.toString().length > 0) return;
        reveal();
      });
    } else {
      container.querySelectorAll('.rate-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          applyRating(Number(btn.dataset.delta));
        });
      });
    }
  }

  draw();

  return () => {
    destroyed = true;
    clearTimer();
    document.removeEventListener('keydown', onKeyDown);
  };
}
