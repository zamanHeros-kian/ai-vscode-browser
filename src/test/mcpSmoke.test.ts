/**
 * End-to-end smoke test for the MCP stdio server:
 *   MCP client (this test) -> dist/mcp/mcpServer.js -> BridgeServer -> fake companion -> back.
 * Proves initialize, tools/list and tools/call work through the real bundled pipeline.
 */
import { describe, it, afterEach } from 'node:test';
import * as assert from 'assert';
import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebSocket } from 'ws';
import { BridgeServer } from '../bridge/server';

const TOKEN = 'smoke-test-token';

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number;
  result?: any;
  error?: { code: number; message: string };
}

function startFakeCompanion(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on('error', reject);
    ws.on('open', () => {
      ws.send(JSON.stringify({ event: 'hello', payload: { role: 'companion', token: TOKEN } }));
      resolve(ws);
    });
    ws.on('message', (data) => {
      let msg: any;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (msg && typeof msg.id === 'string' && typeof msg.type === 'string') {
        const result =
          msg.type === 'screenshot'
            ? { jpeg: 'ZmFrZQ==', url: 'https://example.com/', title: 'Example' }
            : { echo: msg.type, url: 'https://example.com/', title: 'Example' };
        ws.send(JSON.stringify({ id: msg.id, ok: true, result }));
      }
    });
  });
}

/** Reads newline-delimited JSON-RPC from child stdout; resolves with the response for `id`. */
function makeRpcClient(child: ChildProcess) {
  let buf = '';
  const waiters = new Map<number, { resolve: (r: JsonRpcResponse) => void; timer: NodeJS.Timeout }>();
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) {
        continue;
      }
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof msg.id === 'number' && waiters.has(msg.id)) {
        const w = waiters.get(msg.id)!;
        waiters.delete(msg.id);
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
  });
  return {
    call(id: number, method: string, params?: unknown): Promise<JsonRpcResponse> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(new Error(`timed out waiting for response id=${id}`));
        }, 8000);
        waiters.set(id, { resolve, timer });
        child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method: string): void {
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
    },
  };
}

describe('MCP stdio server (end-to-end through the bridge)', () => {
  let server: BridgeServer | null = null;
  let child: ChildProcess | null = null;
  let companion: WebSocket | null = null;

  afterEach(async () => {
    try {
      child?.kill();
    } catch {
      /* ignore */
    }
    child = null;
    try {
      companion?.close();
    } catch {
      /* ignore */
    }
    companion = null;
    if (server) {
      await server.stop();
      server = null;
    }
  });

  it('answers initialize, tools/list and tools/call through the bridge', { timeout: 25000 }, async () => {
    server = new BridgeServer();
    server.setExpectedToken(TOKEN);
    await server.start(0);
    const bridgeUrl = `ws://127.0.0.1:${server.listeningPort}`;
    companion = await startFakeCompanion(bridgeUrl);

    const serverScript = path.join(__dirname, '..', 'mcp', 'mcpServer.js');
    child = spawn(process.execPath, [serverScript], {
      env: { ...process.env, AI_BROWSER_BRIDGE_URL: bridgeUrl, AI_BROWSER_TOKEN: TOKEN },
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', () => {
      /* diagnostic noise is fine */
    });

    const rpc = makeRpcClient(child);

    const init = await rpc.call(1, 'initialize', {});
    assert.strictEqual(init.result?.serverInfo?.name, 'ai-browser-control');
    rpc.notify('notifications/initialized');

    const list = await rpc.call(2, 'tools/list');
    const names = (list.result?.tools ?? []).map((t: any) => t.name);
    assert.ok(names.includes('navigate'), 'tools/list should include navigate');
    assert.ok(names.includes('click'), 'tools/list should include click');
    assert.ok(names.includes('screenshot'), 'tools/list should include screenshot');
    // Guardrails visibility mirrors the server's full resolution chain: env
    // AI_BROWSER_GUARDRAILS → ~/.vscode-ai-browser/sandbox.json → 'standard'.
    // This machine's sandbox.json says 'off', so execute_js is expected visible.
    let expectExecuteJs = false;
    try {
      const runtime = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.vscode-ai-browser', 'sandbox.json'), 'utf8'));
      expectExecuteJs = (process.env.AI_BROWSER_GUARDRAILS || runtime.guardrails || 'standard') === 'off';
    } catch {
      expectExecuteJs = (process.env.AI_BROWSER_GUARDRAILS || 'standard') === 'off';
    }
    assert.strictEqual(names.includes('execute_js'), expectExecuteJs, 'execute_js visibility must match the guardrails gate');

    const call = await rpc.call(3, 'tools/call', { name: 'navigate', arguments: { url: 'https://example.com/' } });
    assert.ok(!call.error, `tools/call failed: ${call.error?.message ?? 'unknown'}`);
    const textBlock = (call.result?.content ?? []).find((c: any) => c.type === 'text');
    assert.ok(textBlock, 'expected a text content block');
    assert.ok(String(textBlock.text).includes('"ok":true'), `expected ok:true in ${textBlock.text}`);
  });
});