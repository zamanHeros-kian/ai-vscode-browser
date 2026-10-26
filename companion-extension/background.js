/*
 * AI Browser Control Companion — MV3 service worker.
 *
 * Holds a WebSocket to the local VS Code bridge (127.0.0.1 only), performs the
 * pairing handshake, executes tool commands against the user's real tabs, and
 * streams screenshot frames. Reconnects with backoff. The "killed" flag is the
 * hard kill switch: while set, the socket stays closed no matter what.
 */

const DEFAULTS = {
  bridgeHost: '127.0.0.1',
  bridgePort: 8765,
  token: '',
  streaming: true,
  fps: 2,
  quality: 60,
  killed: false,
  wsState: 'disconnected',
};

let ws = null;
let reconnectTimer = null;
let backoffMs = 1000;
let pingTimer = null;
let frameTimer = null;
let captureBusy = false;
/** command ids the bridge told us to cancel */
const cancelled = new Set();
/** reqId -> tabId for in-flight content-script ops so cancel can be pushed */
const contentOps = new Map();
/** tabId -> {network:[], console:[]} while chrome.debugger is attached */
const debuggerSessions = new Map();
/**
 * The bridge tries the configured port first and moves up if it's busy, so the
 * companion rotates through port..port+3 until a handshake succeeds, then
 * sticks with the one that worked.
 */
let portOffset = 0;
let openedThisAttempt = false;

// ---------------------------------------------------------------- storage

async function opts() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) };
}

async function setOpt(key, value) {
  await chrome.storage.local.set({ [key]: value });
}

function reportState(wsState, lastError) {
  const patch = { wsState };
  if (lastError !== undefined) {
    patch.lastError = lastError;
  }
  chrome.storage.local.set(patch);
}

// ---------------------------------------------------------------- websocket

function wsUrl(o) {
  return `ws://${o.bridgeHost}:${Number(o.bridgePort) + portOffset}`;
}

async function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const o = await opts();
  if (o.killed) {
    reportState('killed', 'Kill switch is on. Turn it off in the popup to reconnect.');
    return;
  }
  if (!o.token) {
    reportState('not-paired', 'Paste the pairing token in the companion options page.');
    return;
  }
  reportState('connecting');
  let sock;
  try {
    sock = new WebSocket(wsUrl(o));
  } catch (e) {
    reportState('disconnected', String(e));
    scheduleReconnect();
    return;
  }
  ws = sock;
  openedThisAttempt = false;
  sock.onopen = () => {
    if (ws !== sock) {
      return; // a newer connection replaced this one
    }
    // First message must be the handshake.
    sock.send(JSON.stringify({ event: 'hello', payload: { role: 'companion', token: o.token, version: 1 } }));
    openedThisAttempt = true;
    backoffMs = 1000;
    startPing();
    startFrames();
    reportState('connected');
    sendStatus().catch(() => {});
  };
  sock.onmessage = (ev) => {
    let msg = null;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleBridgeMessage(msg).catch((e) => console.warn('command failed', e));
  };
  sock.onclose = (ev) => {
    if (ws !== sock) {
      return; // stale close from a replaced socket — ignore
    }
    ws = null;
    stopPing();
    stopFrames();
    // Never-opened transport failure: the bridge may have moved up a port
    // (busy → +N). Rotate; a successful open locks the working offset.
    if (!openedThisAttempt && ev.code !== 4401 && ev.code !== 1000) {
      portOffset = (portOffset + 1) % 4;
    }
    reportState(ev.code === 4401 ? 'rejected' : 'disconnected', ev.code === 4401 ? 'Pairing token rejected — check the token in options.' : undefined);
    scheduleReconnect();
  };
  sock.onerror = () => {
    /* onclose follows */
  };
}

function scheduleReconnect() {
  if (reconnectTimer) {
    return;
  }
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    const o = await opts();
    if (!o.killed) {
      connect();
    }
  }, backoffMs);
  backoffMs = Math.min(backoffMs * 2, 15000);
}

function startPing() {
  stopPing();
  pingTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ event: 'ping' }));
    }
  }, 20000);
}

function stopPing() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

async function handleBridgeMessage(msg) {
  if (msg.event === 'cancel') {
    const ids = (msg.payload && msg.payload.ids) || [];
    for (const id of ids) {
      cancelled.add(id);
      const tabId = contentOps.get(id);
      if (tabId !== undefined) {
        safeMessage(tabId, { op: 'cancel', reqId: id });
      }
    }
    return;
  }
  if (msg.event === 'ping' || msg.event === 'pong' || msg.event === 'ready') {
    return;
  }
  if (msg.id && msg.type) {
    const req = msg;
    const started = Date.now();
    try {
      const result = await executeCommand(req.type, req.payload || {}, req.id);
      send({ id: req.id, ok: true, result });
      console.info(`[aic] ${req.type} ok in ${Date.now() - started}ms`);
    } catch (e) {
      send({ id: req.id, ok: false, error: e && e.message ? e.message : String(e) });
      console.warn(`[aic] ${req.type} failed:`, e);
    } finally {
      contentOps.delete(req.id);
      cancelled.delete(req.id); // don't grow the set forever
    }
  }
}

async function safeMessage(tabId, message) {
  try {
    await chrome.tabs.sendMessage(tabId, message);
  } catch {
    /* tab may be gone */
  }
}

// ---------------------------------------------------------------- tabs

async function getCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab) {
    return tab;
  }
  const [any] = await chrome.tabs.query({ active: true, currentWindow: true });
  return any;
}

function assertActionable(tab) {
  if (!tab || tab.id === undefined || tab.id === chrome.tabs.TAB_ID_NONE) {
    throw new Error('No active tab found.');
  }
  const url = tab.url || '';
  if (url.startsWith('chrome://') || url.startsWith('chrome-extension://') || url.startsWith('edge://') || url.startsWith('about:') || url.startsWith('https://chrome.google.com/webstore')) {
    throw new Error(`Chrome does not allow automation on ${url.split('/').slice(0, 3).join('/')} pages. Switch to a normal http(s) page.`);
  }
  return tab.id;
}

async function ensureContentScripts(tabId) {
  try {
    // Idempotent: content.js guards against double-injection.
    await chrome.scripting.executeScript({ target: { tabId }, files: ['extract.js', 'content.js'] });
  } catch (e) {
    throw new Error(`Could not inject the content script into this tab (${e.message}). The site may block extensions or lack host permission — grant site access from the companion popup.`);
  }
}

async function contentCall(tabId, reqId, message, timeoutMs = 15000) {
  contentOps.set(reqId, tabId);
  try {
    const res = await Promise.race([
      chrome.tabs.sendMessage(tabId, { ...message, reqId }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('content script timeout after ' + timeoutMs + 'ms')), timeoutMs)),
    ]);
    if (!res) {
      throw new Error('No response from content script (page may have navigated).');
    }
    if (res.__error) {
      throw new Error(res.__error);
    }
    return res;
  } finally {
    contentOps.delete(reqId);
  }
}

async function waitForTabLoad(tabId, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 15000);
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(r);
    };
    const listener = (updatedId, info) => {
      if (updatedId === tabId && info.status === 'complete') {
        finish({ timedOut: false });
      }
    };
    const timer = setTimeout(() => finish({ timedOut: true }), Math.max(1000, deadline - Date.now()));
    chrome.tabs.onUpdated.addListener(listener);
    // The initial-completeness check must wait a beat: right after
    // tabs.update() the tab still reports the OLD page's 'complete' state.
    setTimeout(() => {
      chrome.tabs
        .get(tabId)
        .then((tab) => {
          if (!done && tab.status === 'complete') {
            finish({ timedOut: false });
          }
        })
        .catch(() => finish({ timedOut: false }));
    }, 300);
  });
}

// ---------------------------------------------------------------- debugger

async function ensureDebugger(tabId) {
  if (debuggerSessions.has(tabId)) {
    return debuggerSessions.get(tabId);
  }
  const existing = await chrome.debugger.getTargets();
  if (existing.some((t) => t.tabId === tabId && t.attached && !t.extensionId)) {
    throw new Error('A debugger (DevTools) is already attached to this tab. Close DevTools and retry.');
  }
  const selfAttached = existing.some((t) => t.tabId === tabId && t.attached && t.extensionId === chrome.runtime.id);
  if (!selfAttached) {
    await chrome.debugger.attach({ tabId }, '1.3');
  }
  // If the service worker restarted while the debugger stayed attached, the
  // session buffers are gone — rebuild them instead of failing.
  const session = { network: [], console: [] };
  debuggerSessions.set(tabId, session);
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Network.enable', { maxTotalBufferSize: 5_000_000, maxResourceBufferSize: 2_000_000 });
    await chrome.debugger.sendCommand({ tabId }, 'Log.enable', {});
  } catch (e) {
    // Domain enable failures are non-fatal; input still works.
    console.warn('debugger domain enable failed', e);
  }
  return session;
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source && source.tabId;
  if (tabId === undefined) {
    return;
  }
  const session = debuggerSessions.get(tabId);
  if (!session) {
    return;
  }
  if (method === 'Log.entryAdded') {
    session.console.push({ text: params.entry.text, level: params.entry.level, ts: Date.now() });
    if (session.console.length > 200) {
      session.console.shift();
    }
  } else if (method === 'Network.requestWillBeSent') {
    session.network.push({ url: params.request.url, method: params.request.method, requestId: params.requestId, status: null, ts: Date.now() });
    if (session.network.length > 500) {
      session.network.shift();
    }
  } else if (method === 'Network.responseReceived') {
    const entry = [...session.network].reverse().find((n) => n.requestId === params.requestId);
    if (entry) {
      entry.status = params.response.status;
    }
  }
});

chrome.debugger.onDetach.addListener((source) => {
  const tabId = source && source.tabId;
  if (tabId !== undefined) {
    debuggerSessions.delete(tabId);
  }
});

// ---------------------------------------------------------------- key events

const NAMED_KEYS = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  ' ': { key: ' ', code: 'Space', keyCode: 32 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
};

const MODIFIER_BITS = { control: 2, ctrl: 2, alt: 1, shift: 8, meta: 4, command: 4, cmd: 4 };

function canonicalNamedKey(name) {
  if (Object.prototype.hasOwnProperty.call(NAMED_KEYS, name)) {
    return name;
  }
  const lower = name.toLowerCase();
  return Object.keys(NAMED_KEYS).find((k) => k.toLowerCase() === lower);
}

function keyEventArgs(ch) {
  const named = NAMED_KEYS[ch];
  if (named) {
    return { ...named, text: named.text !== undefined ? named.text : ch === ' ' ? ' ' : ch === 'Enter' ? '\r' : undefined };
  }
  if (/^[0-9]$/.test(ch)) {
    return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch };
  }
  const upper = ch.toUpperCase();
  return {
    key: ch,
    code: `Key${upper}`,
    keyCode: upper.charCodeAt(0),
    text: ch,
  };
}

async function dispatchKey(tabId, ch, type, modifiers = 0) {
  const args = keyEventArgs(ch);
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
    type,
    key: args.key,
    code: args.code,
    windowsVirtualKeyCode: args.keyCode,
    nativeVirtualKeyCode: args.keyCode,
    modifiers,
    text: type === 'char' ? args.text : undefined,
    unmodifiedText: type === 'char' ? args.text : undefined,
  });
}

async function pressKey(tabId, keyName, reqId) {
  let name = String(keyName).trim();
  if (name === '') {
    name = String(keyName) === ' ' ? ' ' : 'Enter';
  }

  // Modifier combo, e.g. Control+A or Control+Shift+Z.
  if (name.includes('+')) {
    const parts = name.split('+').map((s) => s.trim()).filter((s) => s !== '');
    let modifiers = 0;
    for (let i = 0; i < parts.length - 1; i++) {
      const bit = MODIFIER_BITS[parts[i].toLowerCase()];
      if (bit === undefined) {
        throw new Error(`Unknown modifier in key combo: ${parts[i]}`);
      }
      modifiers |= bit;
    }
    let finalKey = canonicalNamedKey(parts[parts.length - 1]) || parts[parts.length - 1];
    // A combo's final letter is the character actually produced: 'a' unless Shift is held.
    if (finalKey.length === 1 && /[A-Z]/.test(finalKey) && !(modifiers & 8)) {
      finalKey = finalKey.toLowerCase();
    }
    checkCancelled(reqId);
    await dispatchKey(tabId, finalKey, 'rawKeyDown', modifiers);
    // Char events with Ctrl/Meta held inject stray characters into some
    // editors — real combos only need keyDown/keyUp.
    if (finalKey.length === 1 && finalKey.charCodeAt(0) >= 32 && !(modifiers & 2) && !(modifiers & 4)) {
      await dispatchKey(tabId, finalKey, 'char', modifiers);
    }
    await dispatchKey(tabId, finalKey, 'keyUp', modifiers);
    checkCancelled(reqId);
    return { pressed: keyName, modifiers };
  }

  // Whole named key, e.g. Enter, Escape, Space.
  const named = canonicalNamedKey(name);
  if (named !== undefined) {
    checkCancelled(reqId);
    const args = keyEventArgs(named);
    await dispatchKey(tabId, named, 'rawKeyDown');
    if (args.text !== undefined) {
      await dispatchKey(tabId, named, 'char');
    }
    await dispatchKey(tabId, named, 'keyUp');
    checkCancelled(reqId);
    return { pressed: keyName };
  }

  // Literal text: one press unit per character.
  for (const ch of name) {
    checkCancelled(reqId);
    if (ch === '\n') {
      await dispatchKey(tabId, 'Enter', 'rawKeyDown');
      await dispatchKey(tabId, 'Enter', 'char');
      await dispatchKey(tabId, 'Enter', 'keyUp');
    } else if (ch === '\t') {
      await dispatchKey(tabId, 'Tab', 'rawKeyDown');
      await dispatchKey(tabId, 'Tab', 'keyUp');
    } else {
      await dispatchKey(tabId, ch, 'rawKeyDown');
      await dispatchKey(tabId, ch, 'char');
      await dispatchKey(tabId, ch, 'keyUp');
    }
    await sleep(10);
  }
  return { pressed: keyName };
}

/**
 * Type TEXT literally — never interprets words like "Enter" or "Tab" as keys
 * (that's pressKey's job for the press_key tool). Used for panel input and
 * keystroke-mode type_text, where the payload is always content, not key names.
 */
async function typeRawText(tabId, text, reqId) {
  const s = String(text ?? '');
  for (const ch of s) {
    checkCancelled(reqId);
    if (ch === '\n') {
      await dispatchKey(tabId, 'Enter', 'rawKeyDown');
      await dispatchKey(tabId, 'Enter', 'char');
      await dispatchKey(tabId, 'Enter', 'keyUp');
    } else if (ch === '\t') {
      await dispatchKey(tabId, 'Tab', 'rawKeyDown');
      await dispatchKey(tabId, 'Tab', 'keyUp');
    } else if (ch === '\r') {
      // skip carriage returns
    } else {
      await dispatchKey(tabId, ch, 'rawKeyDown');
      await dispatchKey(tabId, ch, 'char');
      await dispatchKey(tabId, ch, 'keyUp');
    }
    await sleep(8);
  }
  return { typed: `<${s.length} chars>` };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function checkCancelled(reqId) {
  if (cancelled.has(reqId)) {
    throw new Error('cancelled');
  }
}

// ---------------------------------------------------------------- frames

function startFrames() {
  stopFrames();
  opts().then((o) => {
    const fps = Number(o.fps) || 0;
    if (fps <= 0 || !o.streaming) {
      return;
    }
    frameTimer = setInterval(captureFrame, Math.max(150, Math.round(1000 / fps)));
  });
}

function stopFrames() {
  if (frameTimer) {
    clearInterval(frameTimer);
    frameTimer = null;
  }
}

/** Last URL we reported as un-screencastable, so we don't spam status events. */
let lastCaptureNoteUrl = '';

async function captureFrame() {
  if (captureBusy || !ws || ws.readyState !== WebSocket.OPEN) {
    return;
  }
  captureBusy = true;
  try {
    const o = await opts();
    const tab = await getCurrentTab();
    if (!tab || !tab.id) {
      return;
    }
    const jpeg = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: Math.round(o.quality || 60) });
    lastCaptureNoteUrl = '';
    send({ event: 'frame', payload: { jpeg, url: tab.url, title: tab.title, tabId: String(tab.id), ts: Date.now() } });
  } catch (e) {
    // Protected pages (chrome://, store) can't be captured; note the reason
    // ONCE per URL instead of on every failing frame.
    const msgText = String(e.message || e);
    if (msgText.includes('cannot be captured') || msgText.includes('permission')) {
      const tab = await getCurrentTab().catch(() => null);
      if (tab && tab.url !== lastCaptureNoteUrl) {
        lastCaptureNoteUrl = tab.url || '';
        send({ event: 'status', payload: { url: tab.url || '', title: tab.title || '', tabId: String(tab.id ?? ''), note: 'This page cannot be screencast (protected page or missing site permission).' } });
      }
    }
  } finally {
    captureBusy = false;
  }
}

async function sendStatus() {
  const tab = await getCurrentTab().catch(() => null);
  send({
    event: 'status',
    payload: tab ? { url: tab.url || '', title: tab.title || '', tabId: String(tab.id ?? '') } : { url: '', title: '' },
  });
}

chrome.tabs.onActivated.addListener(() => sendStatus().catch(() => {}));
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'complete' || info.url || info.title) {
    if (tab && tab.active) {
      sendStatus().catch(() => {});
    }
  }
});

// ---------------------------------------------------------------- commands

async function resolveTargetForPixelOps(reqId) {
  checkCancelled(reqId);
  const tab = await getCurrentTab();
  const tabId = assertActionable(tab);
  await ensureDebugger(tabId);
  return tabId;
}

async function executeCommand(type, p, reqId) {
  cancelled.delete(reqId);
  switch (type) {
    case 'navigate': {
      if (!p.url || !/^https?:/i.test(p.url)) {
        throw new Error('navigate needs an http(s) url');
      }
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      checkCancelled(reqId);
      await chrome.tabs.update(tabId, { url: p.url });
      const load = await waitForTabLoad(tabId, p.timeoutMs || 15000);
      const t = await chrome.tabs.get(tabId).catch(() => null);
      return { url: t?.url || p.url, title: t?.title || '', loadTimedOut: load.timedOut };
    }

    case 'reload': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      checkCancelled(reqId);
      await chrome.tabs.reload(tabId, { bypassCache: true });
      await waitForTabLoad(tabId, 15000);
      const t = await chrome.tabs.get(tabId).catch(() => null);
      return { url: t?.url, title: t?.title };
    }

    case 'viewport': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      await ensureContentScripts(tabId);
      return contentCall(tabId, reqId, { op: 'viewport' });
    }

    case 'scroll_by': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      await ensureContentScripts(tabId);
      return contentCall(tabId, reqId, { op: 'scrollBy', dx: Number(p.dx) || 0, dy: Number(p.dy) || 0 });
    }

    case 'type_raw': {
      // Raw text from the panel (no target) — typed literally into focus.
      const tabId = await resolveTargetForPixelOps(reqId);
      checkCancelled(reqId);
      const r = await typeRawText(tabId, p.text ?? '', reqId);
      const t = await chrome.tabs.get(tabId).catch(() => null);
      return { ...r, url: t?.url };
    }

    case 'get_page_text': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      await ensureContentScripts(tabId);
      return contentCall(tabId, reqId, { op: 'getText' });
    }

    case 'get_interactive_elements': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      await ensureContentScripts(tabId);
      return contentCall(tabId, reqId, { op: 'extract' }, 20000);
    }

    case 'find_element': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      await ensureContentScripts(tabId);
      return contentCall(tabId, reqId, { op: 'find', description: p.description }, 20000);
    }

    case 'inspect': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      await ensureContentScripts(tabId);
      return contentCall(tabId, reqId, { op: 'inspect', element: p.element, selector: p.selector, x: p.x, y: p.y });
    }

    case 'click': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      if (typeof p.x === 'number' && typeof p.y === 'number') {
        await ensureDebugger(tabId);
        checkCancelled(reqId);
        const clickCount = Math.max(1, Math.min(3, Number(p.clickCount) || 1));
        await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount });
        await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount });
        await sleep(150);
        const t = await chrome.tabs.get(tabId).catch(() => null);
        return { clicked: { x: p.x, y: p.y }, url: t?.url, title: t?.title };
      }
      await ensureContentScripts(tabId);
      const info = await contentCall(tabId, reqId, { op: 'click', element: p.element, selector: p.selector });
      await sleep(200); // let SPA handlers start
      const t = await chrome.tabs.get(tabId).catch(() => null);
      return { clicked: info, url: t?.url, title: t?.title };
    }

    case 'type_text': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      if (p.useKeystrokes) {
        await ensureDebugger(tabId);
        if (p.selector || p.element !== undefined) {
          await ensureContentScripts(tabId);
          await contentCall(tabId, reqId, { op: 'focus', element: p.element, selector: p.selector });
        }
        checkCancelled(reqId);
        const r = await typeRawText(tabId, p.text, reqId);
        const t = await chrome.tabs.get(tabId).catch(() => null);
        return { ...r, url: t?.url };
      }
      await ensureContentScripts(tabId);
      checkCancelled(reqId);
      return contentCall(tabId, reqId, { op: 'setValue', element: p.element, selector: p.selector, text: p.text, clear: p.clear !== false });
    }

    case 'press_key': {
      const tabId = await resolveTargetForPixelOps(reqId);
      await ensureContentScripts(tabId).catch(() => {});
      return pressKey(tabId, String(p.key || 'Enter'), reqId);
    }

    case 'scroll': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      await ensureContentScripts(tabId);
      return contentCall(tabId, reqId, { op: 'scroll', direction: p.direction || 'down', amount: p.amount || 600 });
    }

    case 'screenshot': {
      const tab = await getCurrentTab();
      assertActionable(tab);
      const o = await opts();
      const jpeg = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: Math.round(o.quality || 60) });
      return { jpeg, url: tab.url, title: tab.title };
    }

    case 'wait_for': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      await ensureContentScripts(tabId);
      const deadline = Math.min(Number(p.ms) || 10000, 60000);
      // The VS Code side sets the command timeout to cover the deadline.
      return contentCall(tabId, reqId, { op: 'waitFor', selector: p.selector, deadlineMs: deadline }, deadline + 5000);
    }

    case 'go_back': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      await chrome.tabs.goBack(tabId);
      await waitForTabLoad(tabId, 8000);
      const t = await chrome.tabs.get(tabId).catch(() => null);
      return { url: t?.url, title: t?.title };
    }

    case 'go_forward': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      await chrome.tabs.goForward(tabId);
      await waitForTabLoad(tabId, 8000);
      const t = await chrome.tabs.get(tabId).catch(() => null);
      return { url: t?.url, title: t?.title };
    }

    case 'new_tab': {
      const tab = await chrome.tabs.create({ url: p.url && /^https?:/i.test(p.url) ? p.url : undefined, active: true });
      if (p.url) {
        await waitForTabLoad(tab.id, 15000);
      }
      return { tabId: String(tab.id), url: tab.url || p.url || 'about:blank' };
    }

    case 'switch_tab': {
      const id = Number(p.id);
      if (!Number.isFinite(id)) {
        throw new Error('switch_tab needs a tab id (see list_tabs)');
      }
      const tab = await chrome.tabs.update(id, { active: true });
      if (tab && tab.windowId !== undefined) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      return { tabId: String(id), url: tab?.url, title: tab?.title };
    }

    case 'close_tab': {
      const id = Number(p.id);
      if (!Number.isFinite(id)) {
        throw new Error('close_tab needs a tab id');
      }
      await chrome.tabs.remove(id);
      return { closed: String(id) };
    }

    case 'list_tabs': {
      const tabs = await chrome.tabs.query({});
      return {
        tabs: tabs
          .filter((t) => t.id !== undefined)
          .slice(0, 50)
          .map((t) => ({ id: String(t.id), title: t.title || '', url: t.url || '', active: !!t.active })),
      };
    }

    case 'download_file': {
      if (!/^https?:/i.test(p.url)) {
        throw new Error('download_file needs an http(s) url');
      }
      const id = await chrome.downloads.download({ url: p.url, saveAs: false });
      return { downloadId: id };
    }

    case 'upload_file': {
      if (!p.path || !p.path.trim()) {
        throw new Error('upload_file needs a local file path');
      }
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      await ensureDebugger(tabId);
      await ensureContentScripts(tabId);
      const selector = await contentCall(tabId, reqId, { op: 'selectorFor', element: p.element, selector: p.selector });
      // depth 0 = just the document node; DOM.querySelector runs backend-side,
      // so fetching the whole tree (depth -1) is pure overhead on big pages.
      const doc = await chrome.debugger.sendCommand({ tabId }, 'DOM.getDocument', { depth: 0 });
      const node = await chrome.debugger.sendCommand({ tabId }, 'DOM.querySelector', { nodeId: doc.root.nodeId, selector: selector.selector });
      if (!node || !node.nodeId) {
        throw new Error(`File input not found: ${selector.selector}`);
      }
      await chrome.debugger.sendCommand({ tabId }, 'DOM.setFileInputFiles', { files: [p.path], nodeId: node.nodeId });
      return { uploaded: { path: p.path } };
    }

    case 'get_console_logs': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      const session = await ensureDebugger(tabId);
      return { console: session.console.slice(-200) };
    }

    case 'get_network_log': {
      const tab = await getCurrentTab();
      const tabId = assertActionable(tab);
      const session = await ensureDebugger(tabId);
      return { network: session.network.slice(-500) };
    }

    case 'execute_js': {
      const tabId = await resolveTargetForPixelOps(reqId);
      const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: String(p.code),
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      });
      if (res.exceptionDetails) {
        const d = res.exceptionDetails;
        throw new Error(`JS exception: ${d.exception?.description || d.text}`);
      }
      return { value: res.result?.value, type: res.result?.type };
    }

    case 'status': {
      const tab = await getCurrentTab().catch(() => null);
      return tab ? { url: tab.url || '', title: tab.title || '', tabId: String(tab.id ?? '') } : { url: '', title: '' };
    }

    default:
      throw new Error(`Unknown command: ${type}`);
  }
}

// ---------------------------------------------------------------- lifecycle

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.op === 'reconnect') {
    backoffMs = 500;
    connect();
  }
  return false;
});

chrome.runtime.onStartup.addListener(() => {
  connect();
});

chrome.runtime.onInstalled.addListener(() => {
  connect();
});

// Keep the worker alive when the bridge is connected; also self-heal if the
// worker was suspended and restarted by an event.
chrome.alarms.create('aic-reconnect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'aic-reconnect') {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connect();
    } else {
      startFrames(); // re-arm if fps changed or worker restarted
    }
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') {
    return;
  }
  if (changes.killed && changes.killed.newValue) {
    if (ws) {
      try {
        ws.close(1000, 'killed');
      } catch {
        /* ignore */
      }
      ws = null;
    }
    stopPing();
    stopFrames();
  }
  if ((changes.streaming && changes.streaming.newValue === false) || (changes.fps && Number(changes.fps.newValue) === 0)) {
    stopFrames();
  } else if (changes.streaming || changes.fps) {
    startFrames();
  }
  if ((changes.token && changes.token.newValue) || (changes.bridgePort && changes.bridgePort.newValue)) {
    // re-handshake with new settings
    if (ws) {
      try {
        ws.close(1000, 'reconfigure');
      } catch {
        /* ignore */
      }
      ws = null;
    }
    backoffMs = 500;
    connect();
  }
});

connect();
