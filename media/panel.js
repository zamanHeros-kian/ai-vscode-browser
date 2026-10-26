const vscode = acquireVsCodeApi();

const stateText = {
  idle: 'Idle',
  connected: 'Waiting for you',
  browsing: 'AI is browsing…',
  paused: 'AI paused',
  controlled: 'You are in control',
  stopped: 'Stopped',
};
const stateColor = {
  idle: 'var(--vscode-statusBar-foreground, #888)',
  connected: 'var(--vscode-charts-green, #4ec9b0)',
  browsing: 'var(--vscode-charts-orange, #f5a623)',
  paused: 'var(--vscode-charts-yellow, #e5c07b)',
  controlled: 'var(--vscode-charts-blue, #4fc1ff)',
  stopped: 'var(--vscode-charts-red, #f44747)',
};

const $ = (id) => document.getElementById(id);
let logCount = 0;

// ---- interactive frame: forward click/scroll/keys into the live browser ----
const fb = document.querySelector('.framebox');
const img = $('frame');

function frac(e) {
  const r = img.getBoundingClientRect();
  return { fx: (e.clientX - r.left) / r.width, fy: (e.clientY - r.top) / r.height };
}

img.addEventListener('click', (e) => {
  if (img.dataset.live) {
    fb.focus();
    vscode.postMessage({ type: 'input', input: { kind: 'click', ...frac(e) } });
  }
});
img.addEventListener('dblclick', (e) => {
  if (img.dataset.live) {
    vscode.postMessage({ type: 'input', input: { kind: 'dblclick', ...frac(e) } });
  }
});
fb.addEventListener('wheel', (e) => {
  if (!img.dataset.live) return;
  e.preventDefault();
  vscode.postMessage({ type: 'input', input: { kind: 'wheel', dx: e.deltaX, dy: e.deltaY } });
}, { passive: false });
fb.addEventListener('keydown', (e) => {
  if (!img.dataset.live) return;
  e.preventDefault();
  if (e.key.length === 1) {
    vscode.postMessage({ type: 'input', input: { kind: 'text', text: e.key } });
  } else {
    const mods = [];
    if (e.ctrlKey) mods.push('Control');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    mods.push(e.key);
    vscode.postMessage({ type: 'input', input: { kind: 'key', key: mods.join('+') } });
  }
});

function setStatus(status) {
  $('stateText').textContent = stateText[status.state] || status.state;
  $('stateDot').style.background = stateColor[status.state] || '#888';
  $('modeBadge').textContent = status.mode ? (status.mode === 'attach' ? 'ATTACH' : 'SANDBOX') : '';
  $('detail').textContent = status.detail || '';
  if (status.url) {
    syncAddress(status.url);
  }

  const browsing = status.state === 'browsing';
  $('pause').disabled = !browsing;
  $('takeControl').disabled = !(browsing || status.state === 'paused');
  $('stop').disabled = !(browsing || status.state === 'paused');
  $('run').disabled = browsing;
}

/** Keep the address bar on the current URL unless the user is editing it. */
function syncAddress(url) {
  const a = $('address');
  if (url && document.activeElement !== a) {
    a.value = url;
  }
}

function addLog(entry) {
  const row = document.createElement('div');
  row.className = `logrow ${entry.kind}`;
  const t = new Date(entry.ts).toLocaleTimeString();
  const text = document.createElement('span');
  text.textContent = `[${t}] ${entry.text}`;
  row.appendChild(text);
  if (entry.detail) {
    const d = document.createElement('div');
    d.className = 'logdetail';
    d.textContent = entry.detail;
    row.appendChild(d);
  }
  const log = $('log');
  log.appendChild(row);
  logCount++;
  if (logCount > 300) {
    log.removeChild(log.firstChild);
    logCount--;
  }
  log.scrollTop = log.scrollHeight;
}

window.addEventListener('message', (event) => {
  const msg = event.data;
  switch (msg.type) {
    case 'status':
      setStatus(msg.status);
      break;
    case 'frame': {
      img.src = `data:image/jpeg;base64,${msg.jpeg}`;
      $('frameEmpty').style.display = 'none';
      $('pageMeta').textContent = [msg.title, msg.url].filter(Boolean).join(' — ');
      if (msg.url) {
        syncAddress(msg.url);
      }
      img.dataset.live = '1';
      $('frameHint').classList.remove('hidden');
      break;
    }
    case 'log':
      addLog(msg.entry);
      break;
  }
});

$('run').addEventListener('click', () => {
  const task = $('task').value.trim();
  if (task) {
    vscode.postMessage({ type: 'runTask', task });
    $('task').value = '';
  }
});
$('task').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    $('run').click();
  }
});
$('pause').addEventListener('click', () => vscode.postMessage({ type: 'pause' }));
$('takeControl').addEventListener('click', () => vscode.postMessage({ type: 'takeControl' }));
$('stop').addEventListener('click', () => vscode.postMessage({ type: 'stop' }));

function go() {
  const v = $('address').value.trim();
  if (v) {
    vscode.postMessage({ type: 'navigate', url: v });
    $('address').value = '';
  }
}
$('go').addEventListener('click', go);
$('address').addEventListener('keydown', (e) => { if (e.key === 'Enter') { go(); } });
$('settings').addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));

// ---- direct browser controls (no AI involved) ----
$('openBrowser').addEventListener('click', () => vscode.postMessage({ type: 'openBrowser' }));
$('back').addEventListener('click', () => vscode.postMessage({ type: 'back' }));
$('forward').addEventListener('click', () => vscode.postMessage({ type: 'forward' }));
$('reload').addEventListener('click', () => vscode.postMessage({ type: 'reload' }));
$('newTab').addEventListener('click', () => vscode.postMessage({ type: 'newTab' }));
$('extensions').addEventListener('click', () => vscode.postMessage({ type: 'installExtension' }));
