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
  MAX_REVIEW_DURATION_MS,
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

/**
 * Pure study session state controller that pins the active card ID for the
 * duration of each review so newly due cards cannot hijack reveal/rating.
 */
export function createStudySession({
  deck: initialDeck,
  cards: initialCards,
  settings,
  nowFn = () => Date.now(),
  persistReview,
  persistUndo,
  persistUpdateCard,
  persistDeleteCard,
  persistUpdateDeck,
}) {
  let deck = initialDeck;
  let cards = initialCards;
  let activeCardId = null;
  let activeCardIsEarly = false;
  let elapsedActiveMs = 0;
  let activeTimerStart = null;
  let revealed = false;
  let isSubmitting = false;
  let extraNewAllowed = 0;
  let lastAction = null;
  let sessionCount = 0;

  function startCardTimer(now = nowFn()) {
    elapsedActiveMs = 0;
    activeTimerStart = now;
  }

  function pauseTimer() {
    if (activeTimerStart === null) return;
    elapsedActiveMs += Math.max(0, nowFn() - activeTimerStart);
    activeTimerStart = null;
  }

  function resumeTimer() {
    if (activeCardId === null || activeTimerStart !== null) return;
    activeTimerStart = nowFn();
  }

  function getActiveDurationMs(now = nowFn()) {
    if (activeCardId === null) return null;
    const running = activeTimerStart !== null ? Math.max(0, now - activeTimerStart) : 0;
    return Math.max(500, Math.min(elapsedActiveMs + running, MAX_REVIEW_DURATION_MS));
  }

  function findCardById(cardId) {
    if (cardId === null || cardId === undefined) return null;
    return cards.find((c) => c.id === cardId) || null;
  }

  function clearActiveCard() {
    activeCardId = null;
    activeCardIsEarly = false;
    elapsedActiveMs = 0;
    activeTimerStart = null;
    revealed = false;
  }

  function getActiveCard() {
    const card = findCardById(activeCardId);
    if (!card && activeCardId !== null) {
      clearActiveCard();
    }
    return card;
  }

  function getQueue(now = nowFn()) {
    return selectNextCard(cards, deck, settings.dailyNewLimit, now, extraNewAllowed);
  }

  function getState() {
    const now = nowFn();
    const q = getQueue(now);

    let activeCard = findCardById(activeCardId);
    if (activeCardId !== null && !activeCard) {
      clearActiveCard();
    }

    if (activeCardId === null && q.card) {
      activeCardId = q.card.id;
      activeCardIsEarly = false;
      startCardTimer(now);
      revealed = false;
      activeCard = q.card;
    }

    return {
      now,
      q,
      activeCard,
      isEarly: activeCardIsEarly,
      revealed,
      isSubmitting,
      lastAction,
      sessionCount,
      deck,
      cards,
    };
  }

  function reveal() {
    if (isSubmitting || revealed || !getActiveCard()) return false;
    revealed = true;
    return true;
  }

  async function rate(delta) {
    if (isSubmitting || !revealed) return null;
    const activeCard = getActiveCard();
    if (!activeCard) return null;

    const now = nowFn();
    const prevCard = { ...activeCard };
    const prevWasEarly = activeCardIsEarly;
    const prevDeckState = {
      deckId: deck.id,
      newIntroducedDate: deck.newIntroducedDate ?? null,
      newIntroducedCount: deck.newIntroducedCount ?? 0,
    };

    const { updatedCard, reviewRecord } = computeReview(activeCard, delta, settings.intervals, now);
    const activeDuration = getActiveDurationMs(now);
    if (activeDuration !== null) {
      reviewRecord.durationMs = activeDuration;
    }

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

    isSubmitting = true;
    try {
      const updatedDeck = await persistReview(updatedCard, reviewRecord, deckNewUpdate);
      if (updatedDeck) deck = updatedDeck;

      const idx = cards.findIndex((c) => c.id === updatedCard.id);
      if (idx !== -1) cards[idx] = updatedCard;

      lastAction = {
        previousCard: prevCard,
        previousWasEarly: prevWasEarly,
        reviewId: reviewRecord.id,
        previousDeckNewState: deckNewUpdate ? prevDeckState : null,
        newCardId: updatedCard.id,
      };
      sessionCount++;
      clearActiveCard();
      return { updatedCard, reviewRecord };
    } finally {
      isSubmitting = false;
    }
  }

  async function undo() {
    if (isSubmitting || !lastAction) return null;
    const action = lastAction;

    isSubmitting = true;
    try {
      const restoredDeck = await persistUndo(
        action.previousCard,
        action.reviewId,
        action.previousDeckNewState
      );
      lastAction = null;
      if (restoredDeck) deck = restoredDeck;
      const idx = cards.findIndex((c) => c.id === action.previousCard.id);
      if (idx !== -1) cards[idx] = action.previousCard;
      if (sessionCount > 0) sessionCount--;
      activeCardId = action.previousCard.id;
      activeCardIsEarly = Boolean(action.previousWasEarly);
      startCardTimer(nowFn());
      revealed = false;
      return action.previousCard;
    } finally {
      isSubmitting = false;
    }
  }

  function studyEarly() {
    if (isSubmitting || getActiveCard()) return false;
    const now = nowFn();
    const q = getQueue(now);
    if (q.card) {
      activeCardId = q.card.id;
      activeCardIsEarly = false;
      startCardTimer(now);
      revealed = false;
      return true;
    }
    if (q.nextUpcomingCard) {
      activeCardId = q.nextUpcomingCard.id;
      activeCardIsEarly = true;
      startCardTimer(now);
      revealed = false;
      return true;
    }
    return false;
  }

  function addMoreNewCards() {
    if (isSubmitting) return false;
    const q = getQueue(nowFn());
    const batchStep = q.dailyLimit > 0 ? q.dailyLimit : 5;
    const deficit = Math.max(0, q.introducedToday - (q.dailyLimit + extraNewAllowed));
    extraNewAllowed += deficit + batchStep;
    return true;
  }

  async function editCard(cardId, { front, back }) {
    if (isSubmitting) return null;
    isSubmitting = true;
    try {
      const updated = await persistUpdateCard(cardId, { front, back });
      const idx = cards.findIndex((c) => c.id === cardId);
      if (idx !== -1) cards[idx] = updated;
      if (lastAction && lastAction.newCardId === cardId) {
        lastAction.previousCard = {
          ...lastAction.previousCard,
          front: updated.front,
          back: updated.back,
        };
      }
      return updated;
    } finally {
      isSubmitting = false;
    }
  }

  async function removeCard(cardId) {
    if (isSubmitting) return false;
    isSubmitting = true;
    try {
      await persistDeleteCard(cardId);
      cards = cards.filter((c) => c.id !== cardId);
      if (lastAction && lastAction.newCardId === cardId) lastAction = null;
      if (activeCardId === cardId) {
        clearActiveCard();
      }
      return true;
    } finally {
      isSubmitting = false;
    }
  }

  async function toggleReverseMode() {
    if (isSubmitting) return null;
    isSubmitting = true;
    try {
      const next = !deck.reverseMode;
      const updatedDeck = await persistUpdateDeck(deck.id, { reverseMode: next });
      deck = updatedDeck || { ...deck, reverseMode: next };
      if (activeCardId !== null) startCardTimer(nowFn());
      revealed = false;
      return Boolean(deck.reverseMode);
    } finally {
      isSubmitting = false;
    }
  }

  return {
    getState,
    getActiveCard,
    reveal,
    rate,
    undo,
    studyEarly,
    addMoreNewCards,
    editCard,
    deleteCard: removeCard,
    toggleReverseMode,
    pauseTimer,
    resumeTimer,
    isBusy: () => isSubmitting,
    isRevealed: () => revealed,
    canUndo: () => Boolean(lastAction),
    getDeck: () => deck,
  };
}

export async function renderStudyView(container, ctx, deckId) {
  const initialDeck = await getDeck(deckId);
  if (ctx.isStale?.()) return () => {};
  if (!initialDeck) {
    showToast('Deck not found.', 'error');
    ctx.navigate('decks');
    return () => {};
  }

  const settings = await getSettings();
  if (ctx.isStale?.()) return () => {};
  const initialCards = await listCardsByDeck(deckId);
  if (ctx.isStale?.()) return () => {};
  const session = createStudySession({
    deck: initialDeck,
    cards: initialCards,
    settings,
    persistReview: recordReview,
    persistUndo: undoReview,
    persistUpdateCard: updateCard,
    persistDeleteCard: deleteCard,
    persistUpdateDeck: updateDeck,
  });

  let countdownTimer = null;
  let destroyed = false;

  const clearTimer = () => {
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  };

  async function applyRating(delta) {
    if (destroyed || session.isBusy() || !session.isRevealed() || !session.getActiveCard()) return;

    container.querySelectorAll('.rate-btn').forEach((btn) => {
      btn.disabled = true;
    });

    try {
      const res = await session.rate(delta);
      if (destroyed || !res) return;
      draw();
    } catch (err) {
      if (destroyed) return;
      showToast(`Failed to save review: ${err.message}`, 'error');
      draw();
    }
  }

  async function performUndo() {
    if (destroyed || session.isBusy() || !session.canUndo()) return;
    try {
      const restored = await session.undo();
      if (destroyed || !restored) return;
      showToast('Undid last review.');
      draw();
    } catch (err) {
      if (destroyed) return;
      showToast(`Undo failed: ${err.message}`, 'error');
      draw();
    }
  }

  function openEditCurrentModal(card) {
    session.pauseTimer();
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
      onClose() {
        if (!destroyed) session.resumeTimer();
      },
      onMount(box, close) {
        box.querySelector('[data-cancel]').addEventListener('click', close);
        box.querySelector('#sc-delete').addEventListener('click', async () => {
          const ok = await confirmDialog({
            title: 'Delete card?',
            message: 'This will permanently delete this card and its review history.',
            confirmText: 'Delete',
            danger: true,
          });
          if (!ok || destroyed) return;
          try {
            const removed = await session.deleteCard(card.id);
            if (!removed || destroyed) return;
            close();
            showToast('Card deleted.');
            draw();
          } catch (err) {
            if (!destroyed) showToast(`Delete failed: ${err.message}`, 'error');
          }
        });
        box.querySelector('#edit-study-card-form').addEventListener('submit', async (e) => {
          e.preventDefault();
          const front = box.querySelector('#sc-front').value.trim();
          const back = box.querySelector('#sc-back').value.trim();
          if (!front || !back || destroyed) return;
          try {
            const updated = await session.editCard(card.id, { front, back });
            if (!updated || destroyed) return;
            close();
            showToast('Card updated.', 'success');
            draw();
          } catch (err) {
            if (!destroyed) showToast(`Update failed: ${err.message}`, 'error');
          }
        });
      },
    });
  }

  function onKeyDown(e) {
    if (destroyed || session.isBusy()) return;
    const modalOpen = !document.getElementById('modal-root')?.classList.contains('hidden');
    if (modalOpen) return;
    if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;

    const activeCard = session.getActiveCard();
    if (!activeCard) {
      if ((e.key === 'z' || e.key === 'Z') && session.canUndo()) {
        e.preventDefault();
        performUndo();
      }
      return;
    }

    if (!session.isRevealed() && (e.code === 'Space' || e.key === 'Enter')) {
      e.preventDefault();
      if (session.reveal()) draw();
      return;
    }

    if (session.isRevealed()) {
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

  function onVisibilityChange() {
    if (destroyed) return;
    if (document.visibilityState === 'hidden') {
      session.pauseTimer();
    } else if (document.visibilityState === 'visible') {
      session.resumeTimer();
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange);

  async function toggleReverseMode() {
    if (destroyed || session.isBusy()) return;
    try {
      const next = await session.toggleReverseMode();
      if (destroyed || next === null) return;
      showToast(next ? 'Reverse mode ON (Back → Front)' : 'Reverse mode OFF (Front → Back)');
      draw();
    } catch (err) {
      if (!destroyed) showToast(`Failed to toggle reverse mode: ${err.message}`, 'error');
    }
  }

  function draw() {
    if (destroyed) return;
    clearTimer();

    const { now, q, activeCard, isEarly, revealed, isSubmitting, lastAction, sessionCount, deck, cards } =
      session.getState();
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
        const batchStep = q.dailyLimit > 0 ? q.dailyLimit : 5;
        const addCount = Math.min(batchStep, q.totalNew);

        body = `
          <div class="study-done">
            <h2>${newLimitReached ? 'Batch complete' : 'All caught up!'}</h2>
            <p class="muted">
              ${sessionCount > 0 ? `You completed ${sessionCount} review${sessionCount === 1 ? '' : 's'} this session. ` : ''}
              ${newLimitReached ? `${q.totalNew.toLocaleString()} new card${q.totalNew === 1 ? '' : 's'} still waiting.` : 'No cards are currently due.'}
            </p>
            ${countdownHtml}
            <div class="btn-row" style="justify-content:center; margin-top:16px;">
              ${newLimitReached ? `<button type="button" class="btn btn-primary" id="study-more-new">Study +${addCount} New Card${addCount === 1 ? '' : 's'}</button>` : ''}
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
        if (session.addMoreNewCards()) draw();
      });
      container.querySelector('#study-early-btn')?.addEventListener('click', () => {
        if (session.studyEarly()) draw();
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
      ? ''
      : `<div class="rating-grid">
          ${previews
            .map(
              (p) => `
              <button type="button" class="rate-btn ${p.cls}" data-delta="${p.delta}" ${isSubmitting ? 'disabled' : ''} title="${esc(p.title)} (Key ${p.key})">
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
              : ''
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
      container.querySelector('#flashcard-surface').addEventListener('click', () => {
        const sel = window.getSelection();
        if (sel && sel.toString().length > 0) return;
        if (session.reveal()) draw();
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
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
