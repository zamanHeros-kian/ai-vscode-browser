/* Popup UI: connection status, site access, streaming toggle, kill switch. */
const $ = (id) => document.getElementById(id);

const STATE_TEXT = {
  connected: 'Connected to VS Code bridge',
  connecting: 'Connecting to bridge…',
  disconnected: 'Bridge not connected',
  'not-paired': 'Not paired — paste token in settings',
  rejected: 'Pairing token rejected',
  killed: 'KILLED — AI is disconnected',
};

async function refresh() {
  const o = await chrome.storage.local.get(['wsState', 'lastError', 'killed', 'streaming']);
  const state = o.killed ? 'killed' : o.wsState || 'disconnected';
  $('dot').className = `dot ${state}`;
  $('state').textContent = STATE_TEXT[state] || state;
  $('detail').textContent = o.lastError || '';
  $('kill').classList.toggle('hidden', !!o.killed);
  $('unkill').classList.toggle('hidden', !o.killed);
  $('streaming').checked = o.streaming !== false;

  const granted = await chrome.permissions.contains({ origins: ['<all_urls>'] });
  $('grantAll').disabled = granted;
  $('grantAll').textContent = granted ? '✓ All-sites access granted' : '🌐 Allow access to all sites';
}

$('kill').addEventListener('click', async () => {
  await chrome.storage.local.set({ killed: true });
  refresh();
});

$('unkill').addEventListener('click', async () => {
  await chrome.storage.local.set({ killed: false });
  chrome.runtime.sendMessage({ op: 'reconnect' }).catch(() => {});
  refresh();
});

$('grantAll').addEventListener('click', async () => {
  // Requires a user gesture — this click is it.
  const ok = await chrome.permissions.request({ origins: ['<all_urls>'] });
  if (ok) {
    await chrome.storage.local.set({ lastError: '' });
  }
  refresh();
});

$('streaming').addEventListener('change', (e) => {
  chrome.storage.local.set({ streaming: e.target.checked });
});

refresh();
setInterval(refresh, 1500);
