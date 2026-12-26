import { BUILD_INFO } from './buildInfo.js';

export const REPO_URL = 'https://github.com/savehelp/ankiclone';
const RELOAD_GUARD_KEY = 'ankiclone_reloaded_commit';
const CHECK_DEBOUNCE_MS = 15_000;

let swReg = null;
let reloading = false;
let lastCheckAt = 0;
let initialized = false;
let notifiedUpdating = false;
let onUpdatingCallback = null;
let updateStatus = {
  state: 'idle',
  message: 'Checks automatically when opened',
  remoteCommit: null,
};

/**
 * Pure helper: returns true only when both commits are real (non-'local') hashes and differ.
 */
export function isNewerBuildAvailable(currentCommit, remoteCommit) {
  if (typeof currentCommit !== 'string' || typeof remoteCommit !== 'string') return false;
  const cur = currentCommit.trim();
  const rem = remoteCommit.trim();
  if (!cur || !rem || cur === 'local' || rem === 'local') return false;
  return cur !== rem;
}

export function getBuildInfo() {
  const full = BUILD_INFO.fullCommit || '';
  return {
    commit: BUILD_INFO.commit || 'local',
    fullCommit: full,
    builtAt: BUILD_INFO.builtAt || null,
    commitUrl: full ? `${REPO_URL}/commit/${full}` : null,
  };
}

export function getUpdateStatus() {
  return { ...updateStatus };
}

function notifyUpdatingOnce(commit) {
  if (notifiedUpdating || typeof onUpdatingCallback !== 'function') return;
  notifiedUpdating = true;
  onUpdatingCallback(commit || 'latest');
}

function triggerReloadOnce(targetCommit = null) {
  if (reloading || typeof window === 'undefined') return;
  if (targetCommit) {
    try {
      if (window.sessionStorage?.getItem(RELOAD_GUARD_KEY) === targetCommit) {
        return;
      }
      window.sessionStorage?.setItem(RELOAD_GUARD_KEY, targetCommit);
    } catch {
      // sessionStorage may be unavailable; proceed with reloading flag
    }
  }
  reloading = true;
  notifyUpdatingOnce(targetCommit || 'latest');
  setTimeout(() => {
    window.location.reload();
  }, 150);
}

function promptWorkerSkipWaiting(worker) {
  if (!worker) return;
  try {
    worker.postMessage({ type: 'SKIP_WAITING' });
  } catch {
    // ignore
  }
}

function watchInstallingWorker(worker) {
  if (!worker) return;
  if (worker.state === 'installed' && navigator.serviceWorker?.controller) {
    promptWorkerSkipWaiting(worker);
    return;
  }
  worker.addEventListener('statechange', () => {
    if (worker.state === 'installed' && navigator.serviceWorker?.controller) {
      promptWorkerSkipWaiting(worker);
    }
  });
}

export async function checkForAppUpdate({ force = false, silent = false } = {}) {
  if (typeof navigator === 'undefined' || typeof fetch === 'undefined') {
    return { status: 'idle', message: 'Updates unavailable in this environment', remoteCommit: null };
  }

  if (!navigator.onLine) {
    updateStatus = { state: 'offline', message: 'Offline — using cached version', remoteCommit: null };
    return { status: 'offline', message: updateStatus.message, remoteCommit: null };
  }

  const now = Date.now();
  if (!force && now - lastCheckAt < CHECK_DEBOUNCE_MS) {
    return { status: updateStatus.state, message: updateStatus.message, remoteCommit: updateStatus.remoteCommit };
  }
  lastCheckAt = now;

  // Always ask the service worker to check sw.js for byte changes when online
  const swUpdatePromise = swReg?.update ? swReg.update().catch(() => {}) : Promise.resolve();

  let remote = null;
  try {
    const res = await fetch(`./version.json?t=${now}`, { cache: 'no-store' });
    if (res.ok) {
      remote = await res.json();
    }
  } catch {
    // Network blip / offline
    if (!silent) {
      updateStatus = { state: 'error', message: 'Could not reach server to check for updates', remoteCommit: null };
      return { status: 'error', message: updateStatus.message, remoteCommit: null };
    }
    return { status: 'offline', message: 'Offline — using cached version', remoteCommit: null };
  }

  const remoteCommit = typeof remote?.commit === 'string' ? remote.commit.trim() : '';
  const hasNewer = isNewerBuildAvailable(BUILD_INFO.commit, remoteCommit);

  if (hasNewer) {
    updateStatus = {
      state: 'updating',
      message: `Updating to ${remoteCommit}…`,
      remoteCommit,
    };

    notifyUpdatingOnce(remoteCommit);

    if (swReg?.waiting) {
      promptWorkerSkipWaiting(swReg.waiting);
    } else {
      await swUpdatePromise;
      if (swReg?.waiting) {
        promptWorkerSkipWaiting(swReg.waiting);
      } else if (swReg?.installing) {
        watchInstallingWorker(swReg.installing);
      }
    }

    // Fallback: if no SW controllerchange fires within 4s, reload once (guarded by sessionStorage)
    setTimeout(() => {
      if (!reloading) {
        triggerReloadOnce(remoteCommit);
      }
    }, 4000);

    return { status: 'updating', message: updateStatus.message, remoteCommit };
  }

  // Ensure SW also picks up any silent cache refresh even on matching commit
  await swUpdatePromise;
  if (swReg?.waiting && navigator.serviceWorker?.controller) {
    promptWorkerSkipWaiting(swReg.waiting);
  }

  updateStatus = {
    state: 'up-to-date',
    message: remoteCommit && remoteCommit !== 'local'
      ? `Up to date (${BUILD_INFO.commit})`
      : 'Up to date (local build)',
    remoteCommit: remoteCommit || BUILD_INFO.commit,
  };
  return { status: 'up-to-date', message: updateStatus.message, remoteCommit: updateStatus.remoteCommit };
}

export async function initAutoUpdater({ onUpdating } = {}) {
  if (initialized || typeof window === 'undefined' || typeof navigator === 'undefined') return;
  initialized = true;
  onUpdatingCallback = onUpdating || null;

  if ('serviceWorker' in navigator) {
    let hasController = Boolean(navigator.serviceWorker.controller);

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hasController) {
        hasController = true;
        return;
      }
      triggerReloadOnce();
    });

    try {
      swReg = await navigator.serviceWorker.register('./sw.js', {
        scope: './',
        updateViaCache: 'none',
      });

      if (swReg.waiting && hasController) {
        promptWorkerSkipWaiting(swReg.waiting);
      }
      if (swReg.installing) {
        watchInstallingWorker(swReg.installing);
      }
      swReg.addEventListener('updatefound', () => {
        if (swReg?.installing) {
          watchInstallingWorker(swReg.installing);
        }
      });
    } catch (err) {
      console.warn('Service worker registration failed:', err);
    }
  }

  // Immediately check when the app opens
  checkForAppUpdate({ silent: true });

  // Re-check whenever the app returns from background or regains connectivity
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      checkForAppUpdate({ silent: true });
    }
  });
  window.addEventListener('online', () => {
    checkForAppUpdate({ silent: true });
  });
}
