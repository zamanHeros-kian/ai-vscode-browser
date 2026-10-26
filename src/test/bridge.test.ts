/**
 * End-to-end tests for the bridge pipe: handshake/pairing, role slots,
 * command routing, serialization, timeout/cancel and event fan-out — using
 * raw WebSocket clients for the companion side, plus one BridgeClient test.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'assert';
import { WebSocket } from 'ws';
import { BridgeServer } from '../bridge/server';
import { BridgeClient } from '../bridge/client';

const TOKEN = 'test-token-0123456789abcdef';

interface WaitOptions {
  timeoutMs?: number;
}

let server: BridgeServer;
let url: string;

function connect(role: 'companion' | 'vscode', token = TOKEN): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url) as WebSocket & { __queue?: any[]; __waiters?: Array<(m: any) => boolean> };
    const fail = (e: Error) => {
      reject(e);
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    };
    ws.on('error', fail);
    // Buffer every inbound message from the very start so no handshake races.
    ws.__queue = [];
    ws.__waiters = [];
    ws.on('message', (data) => {
      let m: any;
      try {
        m = JSON.parse(String(data));
      } catch {
        return;
      }
      const waiterIdx = (ws.__waiters ?? []).findIndex((w) => w(m));
      if (waiterIdx >= 0) {
        (ws.__waiters ?? []).splice(waiterIdx, 1);
        return;
      }
      ws.__queue!.push(m);
    });
    ws.on('open', () => {
      ws.send(JSON.stringify({ event: 'hello', payload: { role, token } }));
      resolve(ws);
    });
  });
}

function nextMessage(ws: WebSocket, predicate: (msg: any) => boolean = () => true, opts: WaitOptions = {}): Promise<any> {
  const q = ws as WebSocket & { __queue?: any[]; __waiters?: Array<(m: any) => boolean> };
  if (!q.__queue) {
    throw new Error('connect() helper required');
  }
  const buffered = q.__queue.findIndex(predicate);
  if (buffered >= 0) {
    return Promise.resolve(q.__queue.splice(buffered, 1)[0]);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = q.__waiters!.indexOf(waiter);
      if (idx >= 0) {
        q.__waiters!.splice(idx, 1);
      }
      reject(new Error('timed out waiting for message'));
    }, opts.timeoutMs ?? 3000);
    const waiter = (m: any) => {
      if (predicate(m)) {
        clearTimeout(timer);
        resolve(m);
        return true;
      }
      return false;
    };
    q.__waiters!.push(waiter);
  });
}

function closeOf(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve({ code: ws.readyState, reason: '' });
      return;
    }
    ws.once('close', (code, reason) => resolve({ code, reason: String(reason) }));
  });
}

describe('bridge server', () => {
  beforeEach(async () => {
    server = new BridgeServer();
    server.setExpectedToken(TOKEN);
    await server.start(0); // ephemeral port
    url = `ws://127.0.0.1:${server.listeningPort}`;
  });

  afterEach(async () => {
    await server.stop();
  });

  it('rejects a bad pairing token with 4401', async () => {
    const ws = await connect('companion', 'wrong-token');
    const closed = await closeOf(ws);
    assert.strictEqual(closed.code, 4401);
  });

  it('closes sockets that never say hello', async () => {
    const ws = new WebSocket(url);
    await new Promise((r) => ws.on('open', r));
    const closed = await closeOf(ws);
    assert.strictEqual(closed.code, 4408);
  });

  it('allows only one companion', async () => {
    const c1 = await connect('companion');
    const c2 = await connect('companion');
    const closed = await closeOf(c2);
    assert.strictEqual(closed.code, 4409);
    c1.close();
  });

  it('routes a command to the companion and the response back', async () => {
    const comp = await connect('companion');
    const vs = await connect('vscode');
    await nextMessage(vs, (m) => m.event === 'ready');

    vs.send(JSON.stringify({ id: 'cmd-1', type: 'navigate', payload: { url: 'https://example.com' } }));
    const req = await nextMessage(comp, (m) => m.type === 'navigate');
    assert.strictEqual(req.id, 'cmd-1');
    assert.strictEqual(req.payload.url, 'https://example.com');

    comp.send(JSON.stringify({ id: 'cmd-1', ok: true, result: { url: 'https://example.com/' } }));
    const res = await nextMessage(vs, (m) => m.id === 'cmd-1');
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.result, { url: 'https://example.com/' });
    comp.close();
    vs.close();
  });

  it('serializes commands (second arrives only after the first response)', async () => {
    const comp = await connect('companion');
    const vs = await connect('vscode');
    await nextMessage(vs, (m) => m.event === 'ready');

    vs.send(JSON.stringify({ id: 'a', type: 'click', payload: {} }));
    vs.send(JSON.stringify({ id: 'b', type: 'scroll', payload: {} }));

    const first = await nextMessage(comp, (m) => m.type === 'click' || m.type === 'scroll');
    assert.strictEqual(first.id, 'a');

    // give the bridge a moment — 'b' must NOT arrive while 'a' is in flight
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual((comp as any).__queue.some((m: any) => m.id === 'b'), false);

    comp.send(JSON.stringify({ id: 'a', ok: true, result: {} }));
    const second = await nextMessage(comp, (m) => m.id === 'b');
    assert.strictEqual(second.type, 'scroll');
    comp.send(JSON.stringify({ id: 'b', ok: true, result: {} }));
    await nextMessage(vs, (m) => m.id === 'b');
    comp.close();
    vs.close();
  });

  it('times out a command and forwards the cancel to the companion', { timeout: 15_000 }, async () => {
    const comp = await connect('companion');
    const vs = await connect('vscode');
    await nextMessage(vs, (m) => m.event === 'ready');

    // The bridge grants the requested timeout plus 5s headroom, so a 250ms
    // request is abandoned after ~5.25s and a cancel event is pushed.
    vs.send(JSON.stringify({ id: 'slow', type: 'wait_for', payload: { ms: 100, timeoutMs: 250 } }));
    await nextMessage(comp, (m) => m.id === 'slow');

    const res = await nextMessage(vs, (m) => m.id === 'slow', { timeoutMs: 10_000 });
    assert.strictEqual(res.ok, false);
    assert.match(String(res.error), /timeout/);

    const cancel = await nextMessage(comp, (m) => m.event === 'cancel', { timeoutMs: 10_000 });
    assert.deepStrictEqual(cancel.payload.ids, ['slow']);
    comp.close();
    vs.close();
  });

  it('fans companion events out to clients', async () => {
    const comp = await connect('companion');
    const vs = await connect('vscode');
    await nextMessage(vs, (m) => m.event === 'ready');

    comp.send(JSON.stringify({ event: 'frame', payload: { jpeg: 'ZmFrZQ==', ts: 1 } }));
    const frame = await nextMessage(vs, (m) => m.event === 'frame');
    assert.strictEqual(frame.payload.jpeg, 'ZmFrZQ==');
    comp.close();
    vs.close();
  });

  it('notifies the extension when the companion disconnects', async () => {
    const comp = await connect('companion');
    const until = async (fn: () => boolean) => {
      const deadline = Date.now() + 3000;
      while (!fn() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    await until(() => server.companionConnected);
    assert.strictEqual(server.companionConnected, true);
    const change = new Promise<boolean>((resolve) => {
      server.onCompanionChange = resolve;
    });
    comp.close();
    assert.strictEqual(await change, false);
    assert.strictEqual(server.companionConnected, false);
  });
});

describe('bridge client', () => {
  beforeEach(async () => {
    server = new BridgeServer();
    server.setExpectedToken(TOKEN);
    await server.start(0);
    url = `ws://127.0.0.1:${server.listeningPort}`;
  });

  afterEach(async () => {
    await server.stop();
  });

  it('connects, sends a command and resolves the response', async () => {
    const comp = await connect('companion');
    comp.on('message', (d) => {
      const msg = JSON.parse(String(d));
      if (msg.type) {
        comp.send(JSON.stringify({ id: msg.id, ok: true, result: { echo: msg.type } }));
      }
    });

    const client = new BridgeClient({ url, role: 'vscode', token: TOKEN });
    await client.connect();
    assert.strictEqual(client.connected, true);

    const res = await client.sendCommand('screenshot', {}, 2000);
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.result, { echo: 'screenshot' });

    client.close();
    comp.close();
  });

  it('rejects when the token is wrong', async () => {
    const client = new BridgeClient({ url, role: 'vscode', token: 'nope' });
    await assert.rejects(() => client.connect(), /4401/);
    client.close();
  });
});
