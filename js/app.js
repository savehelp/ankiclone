import { openDB, getSettings } from './db.js';
import { renderDecksView } from './ui/decks.js';
import { renderStudyView } from './ui/study.js';
import { renderCardsView } from './ui/cards.js';
import { renderImportView } from './ui/importView.js';
import { renderSettingsView } from './ui/settings.js';
import { showToast } from './ui/helpers.js';

const mainEl = document.getElementById('app-main');
const navTabs = document.querySelectorAll('.nav-tab');
let cleanupCurrentView = null;

function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === 'light' || theme === 'dark') {
    root.dataset.theme = theme;
  } else {
    delete root.dataset.theme;
  }
}

async function navigate(view, params = {}) {
  if (typeof cleanupCurrentView === 'function') {
    cleanupCurrentView();
    cleanupCurrentView = null;
  }

  const activeTab = view === 'study' || view === 'cards' ? 'decks' : view;
  navTabs.forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.view === activeTab);
  });

  mainEl.classList.toggle('study-mode', view === 'study');

  const ctx = { navigate, applyTheme };

  try {
    if (view === 'decks') {
      await renderDecksView(mainEl, ctx);
    } else if (view === 'study') {
      cleanupCurrentView = await renderStudyView(mainEl, ctx, params.deckId);
    } else if (view === 'cards') {
      await renderCardsView(mainEl, ctx, params.deckId);
    } else if (view === 'import') {
      await renderImportView(mainEl, ctx);
    } else if (view === 'settings') {
      await renderSettingsView(mainEl, ctx);
    } else {
      await renderDecksView(mainEl, ctx);
    }
  } catch (err) {
    console.error(err);
    showToast(`Error: ${err.message}`, 'error');
    mainEl.innerHTML = `<div class="banner banner-danger">Unexpected error: ${err.message}</div>`;
  }
}

async function init() {
  try {
    await openDB();
    const settings = await getSettings();
    applyTheme(settings.theme);

    // Ask browser for persistent storage where supported
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      navigator.storage.persist().catch(() => {});
    }

    // Register service worker for offline use (relative path for subpath hosting)
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((err) => {
        console.warn('Service worker registration failed:', err);
      });
    }

    navTabs.forEach((tab) => {
      tab.addEventListener('click', () => navigate(tab.dataset.view));
    });

    document.getElementById('brand-link')?.addEventListener('click', (e) => {
      e.preventDefault();
      navigate('decks');
    });

    await navigate('decks');
  } catch (err) {
    console.error('Initialization failed:', err);
    mainEl.innerHTML = `
      <div class="banner banner-danger">
        Failed to initialize local IndexedDB database: ${err.message}.
        Make sure private browsing storage restrictions aren't blocking IndexedDB.
      </div>
    `;
  }
}

init();
