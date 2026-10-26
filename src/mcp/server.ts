/**
 * MCP stdio server entry point (bundled to dist/mcp/mcpServer.js).
 *
 * Lets ANY MCP client drive the same guarded browser tools the built-in loop
 * uses. Connects to the local bridge as role 'mcp'. Authentication: env
 * AI_BROWSER_TOKEN, falling back to ~/.vscode-ai-browser/token (written by the
 * VS Code side). Interactive confirmations are auto-denied over MCP — the
 * user must approve sensitive actions in the VS Code panel.
 */
import * as fs from 'fs';
import * as path from 'path';
import { BridgeClient } from '../bridge/client';
import { AttachDriver } from '../drivers/attachDriver';
import { SandboxDriver } from '../drivers/sandboxDriver';
import { BrowserDriver } from '../drivers/types';
import { ToolExecutor } from '../tools/executor';
import { DomainPolicy, RateLimiter } from '../tools/guardrails';
import { AuditLogger } from '../audit';
import { Bus } from '../bus';
import { TOOL_DEFINITIONS } from '../tools/schema';
import { SANDBOX_PORT_FILE, ensureDataDirs, readSandboxRuntimeFile, readTokenFile } from '../pairing';
import { PermissionPort } from '../tools/permissions';

const MCP_PROTOCOL_VERSION = '2024-11-05';

const bus = new Bus();
const allowExecuteJs = process.env.AI_BROWSER_ALLOW_EXECUTE_JS === '1';
const rateLimit = Number(process.env.AI_BROWSER_RATE_LIMIT) || 60;

/**
 * Two ways to reach a browser:
 *  - sandbox (the product default): drive the standalone browser directly with
 *    Playwright — attaching to the one the VS Code panel opened when it's
 *    running, launching the same profile otherwise. No bridge, no companion.
 *  - attach: go through the bridge to the user's real Chrome companion.
 *
 * Settings resolution order: explicit env (from freshly generated MCP
 * configs) → ~/.vscode-ai-browser/sandbox.json (written automatically by the
 * extension, so OLD MCP configs keep working after upgrades) → attach.
 */
const runtimeInfo = readSandboxRuntimeFile();
const envMode = process.env.AI_BROWSER_MODE;
const mode: 'sandbox' | 'attach' =
  envMode !== undefined ? (envMode === 'sandbox' ? 'sandbox' : 'attach') : runtimeInfo?.mode === 'sandbox' ? 'sandbox' : 'attach';
const sandboxDir = process.env.AI_BROWSER_SANDBOX_DIR || runtimeInfo?.userDataDir || '';
const extractScript =
  process.env.AI_BROWSER_EXTRACT_SCRIPT ||
  runtimeInfo?.extractScript ||
  path.join(path.dirname(path.dirname(__dirname)), 'companion-extension', 'extract.js');
const envExtensions = (process.env.AI_BROWSER_EXTENSIONS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const sandboxExtensions: string[] = envExtensions.length > 0 ? envExtensions : runtimeInfo?.extensions ?? [];

const token = process.env.AI_BROWSER_TOKEN || readTokenFile() || '';
const bridgeUrl = process.env.AI_BROWSER_BRIDGE_URL || 'ws://127.0.0.1:8765';

const client = new BridgeClient({
  url: bridgeUrl,
  role: 'mcp',
  token,
  label: 'mcp-stdio',
});

function sandboxConfigFromEnv(): Record<string, unknown> {
  return {
    mode: 'sandbox',
    sandboxExtensionPaths: sandboxExtensions,
    sandboxExtraArgs: [],
    sandboxChromeChannel: 'chrome',
    sandboxExecutablePath: '',
    streamingFps: 0, // the VS Code panel streams its own frames
    streamingQuality: 60,
  };
}

let driver: BrowserDriver;
if (mode === 'sandbox' && sandboxDir) {
  const cdpPort = Number(process.env.AI_BROWSER_CDP_PORT) || runtimeInfo?.cdpPort || cdpPortFromTokenDir();
  driver = new SandboxDriver({
    userDataDir: sandboxDir,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getConfig: () => sandboxConfigFromEnv() as any,
    extractScriptPath: extractScript,
    cdpPort,
  });
} else {
  driver = new AttachDriver(client, bus);
}

/** Fallback when neither env nor sandbox.json carried the port. */
function cdpPortFromTokenDir(): number | undefined {
  try {
    const n = Number(fs.readFileSync(SANDBOX_PORT_FILE, 'utf8').trim());
    return Number.isFinite(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

const audit = new AuditLogger(30);
const policy = new DomainPolicy(() => ({
  allowed: (process.env.AI_BROWSER_ALLOWED_DOMAINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  blocked: (process.env.AI_BROWSER_BLOCKED_DOMAINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  alwaysAllowSensitive: [],
}));

const denyPermissions: PermissionPort = {
  async confirm(req) {
    if (guardrailsMode === 'off') {
      return 'allow';
    }
    bus.log({ kind: 'warn', text: `MCP permission auto-denied: ${req.reason}` });
    return 'deny';
  },
};

const guardrailsMode: 'standard' | 'off' =
  (process.env.AI_BROWSER_GUARDRAILS || runtimeInfo?.guardrails || 'standard') === 'off' ? 'off' : 'standard';
const effectiveAllowExecuteJs = allowExecuteJs || guardrailsMode === 'off';

const executor = new ToolExecutor({
  getDriver: () => driver,
  audit,
  policy,
  rateLimiter: new RateLimiter(rateLimit),
  permissions: denyPermissions,
  bus,
  getConfig: () => ({ allowExecuteJs: effectiveAllowExecuteJs, guardrailsMode }),
});

async function ensureConnected(): Promise<void> {
  if (mode === 'sandbox' && sandboxDir) {
    await driver.start(); // idempotent; adopts the running browser or launches one
    return;
  }
  if (!client.connected) {
    client.close();
    await client.connect(5000);
  }
}

async function handleToolCall(name: string, args: unknown): Promise<{ content: unknown[]; isError?: boolean }> {
  try {
    await ensureConnected();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90_000);
    try {
      const result = await executor.run(name, args, { signal: controller.signal, actor: 'ai' });
      const content: unknown[] = [];
      if (result.screenshotBase64) {
        content.push({ type: 'image', data: result.screenshotBase64, mimeType: 'image/jpeg' });
      }
      const textPayload: Record<string, unknown> = { ok: result.ok };
      if (result.error) {
        textPayload.error = result.error;
      }
      if (result.data !== undefined) {
        textPayload.data = result.data;
      }
      content.push({ type: 'text', text: JSON.stringify(textPayload) });
      return { content, isError: !result.ok };
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return { content: [{ type: 'text', text: `error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
  }
}

type RpcReq = { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };

async function handleMessage(msg: RpcReq, write: (obj: unknown) => void): Promise<void> {
  const { method, id } = msg;
  const params = msg.params ?? {};
  const respond = (result: unknown) => {
    if (id !== undefined && id !== null) {
      write({ jsonrpc: '2.0', id, result });
    }
  };
  const respondError = (code: number, message: string) => {
    if (id !== undefined && id !== null) {
      write({ jsonrpc: '2.0', id, error: { code, message } });
    }
  };

  try {
    switch (method) {
      case 'initialize':
        respond({
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'ai-browser-control', title: 'AI Browser Control', version: '0.1.0' },
        });
        return;
      case 'notifications/initialized':
        return;
      case 'ping':
        respond({});
        return;
      case 'tools/list': {
        const tools = TOOL_DEFINITIONS.filter((t) => t.name !== 'execute_js' || effectiveAllowExecuteJs).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        }));
        respond({ tools });
        return;
      }
      case 'tools/call': {
        const name = String(params.name ?? '');
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        if (!TOOL_DEFINITIONS.some((t) => t.name === name)) {
          respondError(-32602, `Unknown tool: ${name}`);
          return;
        }
        respond(await handleToolCall(name, args));
        return;
      }
      case 'shutdown':
        respond({});
        return;
      default:
        respondError(-32601, `Method not found: ${String(method)}`);
    }
  } catch (e) {
    respondError(-32603, e instanceof Error ? e.message : String(e));
  }
}

function main(): void {
  ensureDataDirs();
  if (!token) {
    process.stderr.write('[ai-browser-control] No pairing token found (set AI_BROWSER_TOKEN or ~/.vscode-ai-browser/token). Tools will fail until paired.\n');
  }

  let buf = '';
  const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + '\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) {
        continue;
      }
      let msg: RpcReq;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      void handleMessage(msg, write);
    }
  });
  process.stdin.on('end', () => {
    client.close();
    process.exit(0);
  });
  process.on('SIGINT', () => {
    client.close();
    process.exit(0);
  });
}

main();
