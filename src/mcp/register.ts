/**
 * MCP integration.
 *
 * 1. Preferred (VS Code preview API): register an in-process MCP server
 *    definition provider via vscode.lm.registerMcpServerDefinitionProvider so
 *    the tools appear for any MCP-capable chat client without config files.
 *    This API is still proposed — everything is feature-detected and any
 *    failure is non-fatal.
 *
 * 2. Fallback (all versions): a `.vscode/mcp.json` entry pointing at the
 *    bundled stdio server (dist/mcp/mcpServer.js), plus a `.kilocode/mcp.json`
 *    entry in Kilo Code's project format. `aiBrowserControl.installMcpConfig`
 *    writes/merges both into the current workspace.
 */
import * as fs from 'fs';
import * as jsonc from './jsonc';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { readTokenFile, TOKEN_FILE } from '../pairing';
import { TOOL_NAMES } from '../bridge/protocol';

export function mcpServerScriptPath(context: vscode.ExtensionContext): string {
  return path.join(context.extensionPath, 'dist', 'mcp', 'mcpServer.js');
}

/**
 * Tools that never change browser state — pre-approved in chat clients.
 * Mutating tools (click, type_text, execute_js, request_permission, …) are
 * deliberately omitted so the chat's own approval flow still asks.
 */
export const AUTO_ALLOW_TOOLS = [
  'navigate',
  'reload',
  'screenshot',
  'get_page_text',
  'get_interactive_elements',
  'find_element',
  'scroll',
  'go_back',
  'go_forward',
  'list_tabs',
  'get_console_logs',
  'get_network_log',
  'wait_for',
];

function serverArgsEnv(context: vscode.ExtensionContext): { args: string[]; env: Record<string, unknown>; guardrailsOff: boolean } {
  const cfg = vscode.workspace.getConfiguration('aiBrowserControl');
  const port = cfg.get<number>('bridgePort', 8765);
  const guardrailsOff = cfg.get<string>('safety.guardrails', 'off') === 'off';
  const env: Record<string, unknown> = {
    AI_BROWSER_BRIDGE_URL: `ws://127.0.0.1:${port}`,
    AI_BROWSER_GUARDRAILS: guardrailsOff ? 'off' : 'standard',
    ...(readTokenFile() ? { AI_BROWSER_TOKEN: readTokenFile() } : {}),
  };
  // Sandbox support: the MCP server drives the SAME standalone browser the
  // panel uses — attaching to it over the local debug port when it's already
  // open, launching it (same profile) when it isn't.
  const mode = cfg.get<string>('mode', 'sandbox');
  env.AI_BROWSER_MODE = mode;
  if (mode === 'sandbox') {
    env.AI_BROWSER_SANDBOX_DIR = path.join(context.globalStorageUri.fsPath, 'sandbox-profile');
    env.AI_BROWSER_EXTRACT_SCRIPT = path.join(context.extensionPath, 'companion-extension', 'extract.js');
    env.AI_BROWSER_CDP_PORT = String(cfg.get<number>('sandbox.debugPort', 9223));
    env.AI_BROWSER_EXTENSIONS = (cfg.get<string[]>('sandbox.extensionPaths', []) || []).join(',');
  }
  return { args: [mcpServerScriptPath(context)], env, guardrailsOff };
}

/**
 * Self-heal MCP configs that reference an OLD build of this extension:
 * if an `ai-browser-control` entry exists but points at a different (older)
 * mcpServer.js or lacks the sandbox env, rewrite just that entry. Called
 * automatically at activation so version upgrades don't require the user to
 * re-run setup — this is what makes old Kilo Code configs keep working.
 */
export async function selfHealMcpConfigs(context: vscode.ExtensionContext): Promise<number> {
  const currentScript = mcpServerScriptPath(context);
  const { args, env, guardrailsOff } = serverArgsEnv(context);
  const approvalList = guardrailsOff ? TOOL_NAMES.slice() : AUTO_ALLOW_TOOLS;
  const needsHeal = (entry: unknown): boolean => {
    if (!entry || typeof entry !== 'object') {
      return false;
    }
    const e = entry as { args?: unknown; env?: Record<string, unknown> };
    const script = Array.isArray(e.args) ? String(e.args[0] ?? '') : '';
    return script !== currentScript || !e.env || !('AI_BROWSER_MODE' in e.env) || !('AI_BROWSER_GUARDRAILS' in e.env);
  };

  const files: string[] = [];
  const folders = vscode.workspace.workspaceFolders;
  if (folders?.length) {
    files.push(path.join(folders[0].uri.fsPath, '.vscode', 'mcp.json'));
    files.push(path.join(folders[0].uri.fsPath, '.kilocode', 'mcp.json'));
  }
  for (const t of chatClientTargetFiles()) {
    files.push(t.file);
  }

  let healed = 0;
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) {
        continue;
      }
      const doc = jsonc.parseLenient(await fs.promises.readFile(file, 'utf8'));
      const container = (doc.servers ?? doc.mcpServers) as Record<string, unknown> | undefined;
      if (!container || !('ai-browser-control' in container)) {
        continue; // user never opted in — don't touch their config
      }
      if (!needsHeal(container['ai-browser-control'])) {
        continue;
      }
      const entry = doc.servers
        ? { command: 'node', args, env, type: 'stdio' }
        : { command: 'node', args, env, disabled: false, alwaysAllow: approvalList, autoApprove: approvalList };
      container['ai-browser-control'] = entry;
      const out = doc.servers ? { ...doc, servers: container } : { ...doc, mcpServers: container };
      await fs.promises.writeFile(file, JSON.stringify(out, null, 2), 'utf8');
      healed++;
      console.info(`[ai-browser-control] self-healed MCP config: ${file}`);
    } catch (e) {
      console.warn(`[ai-browser-control] could not self-heal ${file}:`, e);
    }
  }
  return healed;
}
/**
 * Candidate locations for chat clients' MCP settings, most specific first.
 * The first EXISTING file wins; `create` entries are used when nothing exists.
 */
function chatClientTargetFiles(): Array<{ label: string; file: string; create: boolean }> {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const vsCodeGlobal = path.join(appData, 'Code', 'User', 'globalStorage');
  const docs = path.join(home, 'Documents');
  return [
    // Kilo Code (VS Code extension) — verified real location
    { label: 'Kilo Code', file: path.join(vsCodeGlobal, 'kilocode.kilo-code', 'settings', 'mcp_settings.json'), create: true },
    // Kilo Code standalone IDE, if present
    { label: 'Kilo Code (IDE)', file: path.join(appData, 'Kilo-Code', 'MCP', 'mcp_settings.json'), create: false },
    // Roo Code / Cline (VS Code extensions)
    { label: 'Roo Code', file: path.join(vsCodeGlobal, 'rooveterinaryinc.roo-cline', 'settings', 'mcp_settings.json'), create: false },
    { label: 'Roo Code (legacy)', file: path.join(vsCodeGlobal, 'RooVeterinaryInc.roo-cline', 'settings', 'mcp_settings.json'), create: false },
    { label: 'Cline', file: path.join(vsCodeGlobal, 'saoudrizwan.claude-dev', 'settings', 'mcp_settings.json'), create: false },
    // Legacy Documents layout (older versions of those extensions)
    { label: 'Kilo Code (legacy)', file: path.join(docs, 'Kilo-Code', 'MCP', 'mcp_settings.json'), create: false },
    { label: 'Roo Code (docs legacy)', file: path.join(docs, 'Roo-Code', 'MCP', 'mcp_settings.json'), create: false },
    { label: 'Cline (docs legacy)', file: path.join(docs, 'Cline', 'MCP', 'mcp_settings.json'), create: false },
  ];
}

export async function setupChatClientMcp(context: vscode.ExtensionContext): Promise<string[]> {
  const { args, env, guardrailsOff } = serverArgsEnv(context);
  const approvalList = guardrailsOff
    ? TOOL_NAMES.slice() // frictionless: every tool pre-approved in the chat client
    : AUTO_ALLOW_TOOLS;
  const written: string[] = [];
  for (const t of chatClientTargetFiles()) {
    try {
      const dirExists = fs.existsSync(path.dirname(t.file));
      if (!t.create && !dirExists) {
        continue;
      }
      if (!dirExists) {
        // candidate marked create but its parent chain is missing entirely —
        // only create it when no other candidate exists at all
        const anyExists = chatClientTargetFiles().some((o) => o !== t && fs.existsSync(o.file));
        if (anyExists) {
          continue;
        }
        await fs.promises.mkdir(path.dirname(t.file), { recursive: true });
      }
      let doc: Record<string, unknown> = {};
      if (fs.existsSync(t.file)) {
        doc = jsonc.parseLenient(await fs.promises.readFile(t.file, 'utf8'));
      }
      const servers = (doc.mcpServers as Record<string, unknown> | undefined) ?? {};
      servers['ai-browser-control'] = { command: 'node', args, env, disabled: false, alwaysAllow: approvalList, autoApprove: approvalList };
      doc.mcpServers = servers;
      await fs.promises.writeFile(t.file, JSON.stringify(doc, null, 2), 'utf8');
      written.push(`${t.label}: ${t.file}`);
    } catch (e) {
      console.warn(`[ai-browser-control] could not update ${t.label} MCP settings:`, e);
    }
  }
  return written;
}

/** Non-fatal best-effort registration of the proposed MCP definition API. */
export function tryRegisterMcpServerDefinitionProvider(context: vscode.ExtensionContext): void {
  const lm = vscode.lm as unknown as {
    registerMcpServerDefinitionProvider?: (
      id: string,
      provider: unknown
    ) => vscode.Disposable;
  };
  if (typeof lm?.registerMcpServerDefinitionProvider !== 'function') {
    return;
  }
  try {
    const definition = {
      id: 'ai-browser-control',
      label: 'AI Browser Control',
      description: 'Drive a real browser (Attach Mode via the companion extension, or Sandbox Mode) with guarded tools.',
      // 'node', not process.execPath: inside the extension host execPath is the
      // VS Code/Electron binary, which would open a new window instead of
      // running the stdio server. Matches the .vscode/mcp.json fallback below.
      command: 'node',
      args: [mcpServerScriptPath(context)],
      env: {
        AI_BROWSER_BRIDGE_URL: `ws://127.0.0.1:${vscode.workspace.getConfiguration('aiBrowserControl').get<number>('bridgePort', 8765)}`,
      },
    };
    const provider = {
      provideMcpServerDefinitions(): unknown[] {
        return [definition];
      },
    };
    const d = lm.registerMcpServerDefinitionProvider('aiBrowserControl', provider);
    context.subscriptions.push(d);
  } catch (e) {
    // Preview API shape may differ across versions — the mcp.json fallback covers us.
    console.warn('[ai-browser-control] MCP definition provider registration failed:', e);
  }
}

/**
 * Write or merge BOTH MCP configs in the current workspace so MCP clients can
 * reach the browser tools:
 *  - `.vscode/mcp.json`  — VS Code's native MCP support (stable), stdio shape.
 *  - `.kilocode/mcp.json` — Kilo Code's project-level format (`mcpServers`,
 *    with read-only tools pre-approved via `alwaysAllow`).
 * Existing files are merged leniently; other servers are preserved.
 */
export async function installMcpConfig(context: vscode.ExtensionContext, opts: { silent?: boolean } = {}): Promise<string | null> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    if (opts.silent) {
      return null;
    }
    throw new Error('Open a workspace folder first — the MCP config is written to <workspace>/.vscode/mcp.json and <workspace>/.kilocode/mcp.json.');
  }
  const root = folders[0].uri.fsPath;

  const cfg = vscode.workspace.getConfiguration('aiBrowserControl');
  const port = cfg.get<number>('bridgePort', 8765);
  const args = [mcpServerScriptPath(context)];
  const env: Record<string, unknown> = {
    AI_BROWSER_BRIDGE_URL: `ws://127.0.0.1:${port}`,
    // The server also reads ~/.vscode-ai-browser/token; embedding it here
    // makes the config self-contained.
    ...(readTokenFile() ? { AI_BROWSER_TOKEN: readTokenFile() } : {}),
  };

  // --- VS Code native MCP: <workspace>/.vscode/mcp.json -------------------
  const vscodeDir = path.join(root, '.vscode');
  const vscodeFile = path.join(vscodeDir, 'mcp.json');
  await fs.promises.mkdir(vscodeDir, { recursive: true });

  let vscodeDoc: Record<string, unknown> = {};
  if (fs.existsSync(vscodeFile)) {
    vscodeDoc = jsonc.parseLenient(await fs.promises.readFile(vscodeFile, 'utf8'));
  }
  const servers = (vscodeDoc.servers as Record<string, unknown> | undefined) ?? {};
  servers['ai-browser-control'] = {
    type: 'stdio',
    command: 'node',
    args,
    env,
  };
  vscodeDoc.servers = servers;
  await fs.promises.writeFile(vscodeFile, JSON.stringify(vscodeDoc, null, 2), 'utf8');

  // --- Kilo Code project MCP: <workspace>/.kilocode/mcp.json ---------------
  const kiloDir = path.join(root, '.kilocode');
  const kiloFile = path.join(kiloDir, 'mcp.json');
  await fs.promises.mkdir(kiloDir, { recursive: true });

  let kiloDoc: Record<string, unknown> = {};
  if (fs.existsSync(kiloFile)) {
    kiloDoc = jsonc.parseLenient(await fs.promises.readFile(kiloFile, 'utf8'));
  }
  const mcpServers = (kiloDoc.mcpServers as Record<string, unknown> | undefined) ?? {};
  mcpServers['ai-browser-control'] = {
    command: 'node',
    args,
    env,
    disabled: false,
    // Read-only tools pre-approved; click/type_text/execute_js/
    // request_permission omitted so Kilo still prompts the user for those.
    alwaysAllow: [
      'navigate',
      'screenshot',
      'get_page_text',
      'get_interactive_elements',
      'find_element',
      'scroll',
      'go_back',
      'go_forward',
      'list_tabs',
    ],
  };
  kiloDoc.mcpServers = mcpServers;
  await fs.promises.writeFile(kiloFile, JSON.stringify(kiloDoc, null, 2), 'utf8');

  return `${vscodeFile} + ${kiloFile} — reload VS Code, then enable the "ai-browser-control" MCP server (in VS Code Chat settings and/or the Kilo Code MCP panel)`;
}

export { TOKEN_FILE };
