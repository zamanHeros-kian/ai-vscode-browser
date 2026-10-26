const $ = (id) => document.getElementById(id);

async function load() {
  const o = await chrome.storage.local.get(['token', 'bridgePort', 'fps']);
  $('token').value = o.token || '';
  $('port').value = String(o.bridgePort ?? 8765);
  $('fps').value = String(o.fps ?? 2);
  refreshStatus();
}

function refreshStatus() {
  chrome.storage.local.get(['wsState', 'lastError']).then((o) => {
    const map = {
      connected: ['Connected to the bridge.', 'ok'],
      connecting: ['Connecting…', ''],
      'not-paired': ['Not paired — save a token first.', 'bad'],
      rejected: ['Token rejected. Copy it again from VS Code.', 'bad'],
      disconnected: ['Not connected. Is VS Code running with the bridge on?', 'bad'],
      killed: ['Kill switch is ON — AI is disconnected.', 'bad'],
    };
    const [text, cls] = map[o.wsState] || ['Unknown', ''];
    $('status').innerHTML = `<span class="${cls}">${text}</span>` + (o.lastError ? ` <span class="hint">${escapeHtml(o.lastError)}</span>` : '');
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

$('save').addEventListener('click', async () => {
  await chrome.storage.local.set({
    token: $('token').value.trim(),
    bridgePort: Number($('port').value) || 8765,
    fps: Number($('fps').value) || 0,
  });
  await chrome.storage.local.set({ lastError: '' });
  chrome.runtime.sendMessage({ op: 'reconnect' }).catch(() => {});
  setTimeout(refreshStatus, 800);
});

$('test').addEventListener('click', () => {
  chrome.runtime.sendMessage({ op: 'reconnect' }).catch(() => {});
  refreshStatus();
  setTimeout(refreshStatus, 1200);
});

$('grantAll').addEventListener('click', async () => {
  const ok = await chrome.permissions.request({ origins: ['<all_urls>'] });
  updateGrant();
  if (!ok) {
    $('grantState').textContent = 'Not granted.';
  }
});

async function updateGrant() {
  const granted = await chrome.permissions.contains({ origins: ['<all_urls>'] });
  $('grantState').textContent = granted ? '✓ granted' : '';
  $('grantAll').disabled = granted;
}

load();
updateGrant();
setInterval(refreshStatus, 1500);
