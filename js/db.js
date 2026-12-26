import { SCHEMA_VERSION, defaultSettings } from './backup.js';
import { getStartOfLocalDayMs, summarizeTodayReviews } from './scheduler.js';

const DB_NAME = 'ankiclone_db';
const DB_VERSION = 1;

let dbPromise = null;

export function generateId(prefix = '') {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return prefix ? `${prefix}_${globalThis.crypto.randomUUID()}` : globalThis.crypto.randomUUID();
  }
  const rnd = Math.random().toString(36).slice(2, 10);
  const ts = Date.now().toString(36);
  return prefix ? `${prefix}_${ts}_${rnd}` : `${ts}_${rnd}`;
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains('decks')) {
        db.createObjectStore('decks', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('cards')) {
        const cards = db.createObjectStore('cards', { keyPath: 'id' });
        cards.createIndex('by_deck', 'deckId', { unique: false });
        cards.createIndex('by_deck_status', ['deckId', 'status'], { unique: false });
        cards.createIndex('by_deck_due', ['deckId', 'dueAt'], { unique: false });
      }
      if (!db.objectStoreNames.contains('reviews')) {
        const reviews = db.createObjectStore('reviews', { keyPath: 'id' });
        reviews.createIndex('by_card', 'cardId', { unique: false });
        reviews.createIndex('by_deck', 'deckId', { unique: false });
        reviews.createIndex('by_reviewedAt', 'reviewedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };
    req.onsuccess = async () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      try {
        await ensureInitialMeta(db);
        resolve(db);
      } catch (err) {
        reject(err);
      }
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('Failed to open IndexedDB'));
    };
  });
  return dbPromise;
}

async function ensureInitialMeta(db) {
  const tx = db.transaction('meta', 'readwrite');
  const store = tx.objectStore('meta');
  const existingSchema = await reqToPromise(store.get('schemaVersion'));
  if (!existingSchema) {
    store.put({ key: 'schemaVersion', value: SCHEMA_VERSION });
  }
  const existingSettings = await reqToPromise(store.get('settings'));
  if (!existingSettings) {
    store.put({ key: 'settings', value: defaultSettings() });
  }
  await txDone(tx);
}

// ─── Settings ────────────────────────────────────────────────────────────────

export async function getSettings() {
  const db = await openDB();
  const tx = db.transaction('meta', 'readonly');
  const row = await reqToPromise(tx.objectStore('meta').get('settings'));
  await txDone(tx);
  return { ...defaultSettings(), ...(row?.value ?? {}) };
}

export async function saveSettings(settings) {
  const db = await openDB();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put({ key: 'settings', value: { ...defaultSettings(), ...settings } });
  await txDone(tx);
  return settings;
}

// ─── Decks ───────────────────────────────────────────────────────────────────

export async function listDecks() {
  const db = await openDB();
  const tx = db.transaction('decks', 'readonly');
  const decks = await reqToPromise(tx.objectStore('decks').getAll());
  await txDone(tx);
  return decks.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

export async function getDeck(deckId) {
  const db = await openDB();
  const tx = db.transaction('decks', 'readonly');
  const deck = await reqToPromise(tx.objectStore('decks').get(deckId));
  await txDone(tx);
  return deck || null;
}

function sanitizeDailyNewLimit(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.trunc(num));
}

export async function createDeck({ name, description = '', dailyNewLimit = null, reverseMode = false }) {
  const now = Date.now();
  const deck = {
    id: generateId('deck'),
    name: String(name).trim(),
    description: String(description ?? '').trim(),
    dailyNewLimit: sanitizeDailyNewLimit(dailyNewLimit),
    reverseMode: Boolean(reverseMode),
    newIntroducedDate: null,
    newIntroducedCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  const db = await openDB();
  const tx = db.transaction('decks', 'readwrite');
  tx.objectStore('decks').put(deck);
  await txDone(tx);
  return deck;
}

export async function updateDeck(deckId, patch) {
  const db = await openDB();
  const tx = db.transaction('decks', 'readwrite');
  const store = tx.objectStore('decks');
  const existing = await reqToPromise(store.get(deckId));
  if (!existing) throw new Error('Deck not found');
  const sanitizedPatch = { ...patch };
  if ('dailyNewLimit' in sanitizedPatch) {
    sanitizedPatch.dailyNewLimit = sanitizeDailyNewLimit(sanitizedPatch.dailyNewLimit);
  }
  const updated = {
    ...existing,
    ...sanitizedPatch,
    id: existing.id,
    updatedAt: Date.now(),
  };
  store.put(updated);
  await txDone(tx);
  return updated;
}

export async function deleteDeck(deckId) {
  const db = await openDB();
  const tx = db.transaction(['decks', 'cards', 'reviews'], 'readwrite');
  const decksStore = tx.objectStore('decks');
  const cardsStore = tx.objectStore('cards');
  const reviewsStore = tx.objectStore('reviews');

  decksStore.delete(deckId);

  const cardKeys = await reqToPromise(cardsStore.index('by_deck').getAllKeys(deckId));
  for (const k of cardKeys) cardsStore.delete(k);

  const revKeys = await reqToPromise(reviewsStore.index('by_deck').getAllKeys(deckId));
  for (const k of revKeys) reviewsStore.delete(k);

  await txDone(tx);
}

// ─── Cards ───────────────────────────────────────────────────────────────────

export async function listCardsByDeck(deckId) {
  const db = await openDB();
  const tx = db.transaction('cards', 'readonly');
  const cards = await reqToPromise(tx.objectStore('cards').index('by_deck').getAll(deckId));
  await txDone(tx);
  return cards;
}

export async function listAllCards() {
  const db = await openDB();
  const tx = db.transaction('cards', 'readonly');
  const cards = await reqToPromise(tx.objectStore('cards').getAll());
  await txDone(tx);
  return cards;
}

export async function getCard(cardId) {
  const db = await openDB();
  const tx = db.transaction('cards', 'readonly');
  const card = await reqToPromise(tx.objectStore('cards').get(cardId));
  await txDone(tx);
  return card || null;
}

export function makeNewCard({ deckId, front, back, createdAt = Date.now(), id = null }) {
  return {
    id: id || generateId('card'),
    deckId,
    front: String(front ?? ''),
    back: String(back ?? ''),
    status: 'new',
    stage: 0,
    dueAt: null,
    reps: 0,
    lapses: 0,
    lastReviewedAt: null,
    createdAt,
    updatedAt: createdAt,
  };
}

export async function createCard({ deckId, front, back }) {
  const card = makeNewCard({ deckId, front, back });
  const db = await openDB();
  const tx = db.transaction('cards', 'readwrite');
  tx.objectStore('cards').put(card);
  await txDone(tx);
  return card;
}

export async function bulkPutCards(cards) {
  if (!cards || cards.length === 0) return 0;
  const db = await openDB();
  const tx = db.transaction('cards', 'readwrite');
  const store = tx.objectStore('cards');
  for (const c of cards) {
    store.put(c);
  }
  await txDone(tx);
  return cards.length;
}

export async function updateCard(cardId, patch) {
  const db = await openDB();
  const tx = db.transaction('cards', 'readwrite');
  const store = tx.objectStore('cards');
  const existing = await reqToPromise(store.get(cardId));
  if (!existing) throw new Error('Card not found');
  const updated = {
    ...existing,
    ...patch,
    id: existing.id,
    updatedAt: Date.now(),
  };
  store.put(updated);
  await txDone(tx);
  return updated;
}

export async function deleteCard(cardId) {
  const db = await openDB();
  const tx = db.transaction(['cards', 'reviews'], 'readwrite');
  tx.objectStore('cards').delete(cardId);
  const revKeys = await reqToPromise(tx.objectStore('reviews').index('by_card').getAllKeys(cardId));
  const revStore = tx.objectStore('reviews');
  for (const k of revKeys) revStore.delete(k);
  await txDone(tx);
}

// ─── Reviews (atomic persistence + 1-step undo) ──────────────────────────────

export async function recordReview(updatedCard, reviewRecord, deckNewUpdate = null) {
  const db = await openDB();
  const tx = db.transaction(['cards', 'reviews', 'decks'], 'readwrite');
  tx.objectStore('cards').put(updatedCard);
  tx.objectStore('reviews').put(reviewRecord);

  let updatedDeck = null;
  if (deckNewUpdate && deckNewUpdate.deckId) {
    const decksStore = tx.objectStore('decks');
    const deck = await reqToPromise(decksStore.get(deckNewUpdate.deckId));
    if (deck) {
      updatedDeck = {
        ...deck,
        newIntroducedDate: deckNewUpdate.newIntroducedDate,
        newIntroducedCount: deckNewUpdate.newIntroducedCount,
        updatedAt: reviewRecord.reviewedAt,
      };
      decksStore.put(updatedDeck);
    }
  }
  await txDone(tx);
  return updatedDeck;
}

export async function undoReview(previousCard, reviewId, previousDeckNewState = null) {
  const db = await openDB();
  const tx = db.transaction(['cards', 'reviews', 'decks'], 'readwrite');
  tx.objectStore('cards').put(previousCard);
  tx.objectStore('reviews').delete(reviewId);

  let restoredDeck = null;
  if (previousDeckNewState && previousDeckNewState.deckId) {
    const decksStore = tx.objectStore('decks');
    const deck = await reqToPromise(decksStore.get(previousDeckNewState.deckId));
    if (deck) {
      restoredDeck = {
        ...deck,
        newIntroducedDate: previousDeckNewState.newIntroducedDate,
        newIntroducedCount: previousDeckNewState.newIntroducedCount,
        updatedAt: Date.now(),
      };
      decksStore.put(restoredDeck);
    }
  }
  await txDone(tx);
  return restoredDeck;
}

// ─── Full Export / Atomic Restore ────────────────────────────────────────────

export async function exportAllData() {
  const db = await openDB();
  const tx = db.transaction(['meta', 'decks', 'cards', 'reviews'], 'readonly');
  const [settingsRow, decks, cards, reviews] = await Promise.all([
    reqToPromise(tx.objectStore('meta').get('settings')),
    reqToPromise(tx.objectStore('decks').getAll()),
    reqToPromise(tx.objectStore('cards').getAll()),
    reqToPromise(tx.objectStore('reviews').getAll()),
  ]);
  await txDone(tx);
  return {
    settings: { ...defaultSettings(), ...(settingsRow?.value ?? {}) },
    decks: decks.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)),
    cards,
    reviews,
  };
}

export async function replaceAllData(payload) {
  const db = await openDB();
  const tx = db.transaction(['meta', 'decks', 'cards', 'reviews'], 'readwrite');

  const metaStore = tx.objectStore('meta');
  const decksStore = tx.objectStore('decks');
  const cardsStore = tx.objectStore('cards');
  const reviewsStore = tx.objectStore('reviews');

  metaStore.clear();
  decksStore.clear();
  cardsStore.clear();
  reviewsStore.clear();

  metaStore.put({ key: 'schemaVersion', value: SCHEMA_VERSION });
  metaStore.put({ key: 'settings', value: { ...defaultSettings(), ...payload.settings } });

  for (const d of payload.decks) decksStore.put(d);
  for (const c of payload.cards) cardsStore.put(c);
  for (const r of payload.reviews) reviewsStore.put(r);

  await txDone(tx);
}

/**
 * Import native AnkiClone JSON cards/reviews into targetDeck with fresh unique IDs
 * so importing the same deck twice never overwrites or moves cards from another deck.
 */
export async function importNativeDeckData({ targetDeck, cards, reviews = [], preserveScheduling = true }) {
  const db = await openDB();
  const tx = db.transaction(['cards', 'reviews'], 'readwrite');
  const cardsStore = tx.objectStore('cards');
  const reviewsStore = tx.objectStore('reviews');
  const now = Date.now();
  const idMap = new Map();

  for (const c of cards) {
    const newId = generateId('card');
    idMap.set(c.id, newId);
    const cardRecord = preserveScheduling
      ? { ...c, id: newId, deckId: targetDeck.id }
      : makeNewCard({
          id: newId,
          deckId: targetDeck.id,
          front: c.front,
          back: c.back,
          createdAt: c.createdAt ?? now,
        });
    cardsStore.put(cardRecord);
  }

  if (preserveScheduling && reviews.length > 0) {
    for (const r of reviews) {
      const mappedCardId = idMap.get(r.cardId);
      if (!mappedCardId) continue;
      reviewsStore.put({
        ...r,
        id: generateId('rev'),
        cardId: mappedCardId,
        deckId: targetDeck.id,
      });
    }
  }

  await txDone(tx);
}

export async function getDatabaseCounts() {
  const db = await openDB();
  const tx = db.transaction(['decks', 'cards', 'reviews'], 'readonly');
  const [deckCount, cardCount, reviewCount] = await Promise.all([
    reqToPromise(tx.objectStore('decks').count()),
    reqToPromise(tx.objectStore('cards').count()),
    reqToPromise(tx.objectStore('reviews').count()),
  ]);
  await txDone(tx);
  return { deckCount, cardCount, reviewCount };
}

export async function listAllReviews() {
  const db = await openDB();
  const tx = db.transaction('reviews', 'readonly');
  const reviews = await reqToPromise(tx.objectStore('reviews').getAll());
  await txDone(tx);
  return reviews;
}

export async function getTodayReviewStats(now = Date.now()) {
  const db = await openDB();
  const startMs = getStartOfLocalDayMs(now);
  const tx = db.transaction('reviews', 'readonly');
  const rows = await reqToPromise(
    tx.objectStore('reviews').index('by_reviewedAt').getAll(IDBKeyRange.lowerBound(startMs))
  );
  await txDone(tx);
  return summarizeTodayReviews(rows, now);
}
