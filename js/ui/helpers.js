export function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function showToast(message, type = 'info', durationMs = 2800) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, durationMs);
}

let activeModalClose = null;
let activeBackdropHandler = null;

export function closeModal() {
  const root = document.getElementById('modal-root');
  if (!root) return;
  if (activeBackdropHandler) {
    root.removeEventListener('click', activeBackdropHandler);
    activeBackdropHandler = null;
  }
  root.classList.add('hidden');
  root.innerHTML = '';
  if (activeModalClose) {
    const fn = activeModalClose;
    activeModalClose = null;
    fn();
  }
}

export function openModal({ title, bodyHtml, onMount, onClose }) {
  closeModal();
  const root = document.getElementById('modal-root');
  if (!root) return;
  activeModalClose = onClose || null;
  root.innerHTML = `
    <div class="modal-box">
      <h2 class="modal-title">${esc(title)}</h2>
      <div class="modal-body">${bodyHtml}</div>
    </div>
  `;
  root.classList.remove('hidden');

  activeBackdropHandler = (e) => {
    if (e.target === root) {
      closeModal();
    }
  };
  root.addEventListener('click', activeBackdropHandler);

  if (typeof onMount === 'function') {
    onMount(root.querySelector('.modal-box'), closeModal);
  }
}

export function confirmDialog({ title, message, confirmText = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    let resolved = false;
    const finish = (val) => {
      if (resolved) return;
      resolved = true;
      closeModal();
      resolve(val);
    };
    openModal({
      title,
      bodyHtml: `
        <p style="margin:0 0 12px; white-space:pre-wrap;">${esc(message)}</p>
        <div class="modal-actions">
          <button type="button" class="btn" data-cancel>Cancel</button>
          <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-confirm>${esc(confirmText)}</button>
        </div>
      `,
      onMount(box) {
        box.querySelector('[data-cancel]').addEventListener('click', () => finish(false));
        box.querySelector('[data-confirm]').addEventListener('click', () => finish(true));
      },
      onClose() {
        if (!resolved) {
          resolved = true;
          resolve(false);
        }
      },
    });
  });
}

export function formatRelativeDate(ts) {
  if (!ts) return 'Never';
  const diff = Date.now() - ts;
  const days = Math.floor(diff / (24 * 60 * 60 * 1000));
  if (diff < 60 * 1000) return 'Just now';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)}h ago`;
  if (days === 1) return '1 day ago';
  if (days < 30) return `${days} days ago`;
  return new Date(ts).toLocaleDateString();
}

export function formatExactTimestamp(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

export function sanitizeFilename(name) {
  return String(name || 'deck')
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50) || 'deck';
}
