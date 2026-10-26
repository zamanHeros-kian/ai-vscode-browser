/**
 * Pairing token: generated once, shown once in VS Code, pasted into the
 * companion extension's options page. The bridge refuses any socket whose
 * hello doesn't carry it. Also mirrored to `~/.vscode-ai-browser/token` so the
 * out-of-process MCP server can authenticate without the user re-typing it.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const DATA_DIR = path.join(os.homedir(), '.vscode-ai-browser');
export const LOG_DIR = path.join(DATA_DIR, 'logs');
export const TOKEN_FILE = path.join(DATA_DIR, 'token');
/** Where the sandbox writes its debugging port so MCP can adopt the same browser. */
export const SANDBOX_PORT_FILE = path.join(DATA_DIR, 'sandbox-cdp-port');
/**
 * Shared runtime info so out-of-process MCP servers (which may predate the
 * extension's env-embedded configs) can find and drive the sandbox browser:
 * { mode, userDataDir, extractScript, cdpPort, extensions[] }
 */
export const SANDBOX_RUNTIME_FILE = path.join(DATA_DIR, 'sandbox.json');

export interface SandboxRuntimeInfo {
  mode: 'attach' | 'sandbox';
  userDataDir?: string;
  extractScript?: string;
  cdpPort?: number;
  extensions?: string[];
  /** Guardrails mode mirrored so MCP servers honor the user's choice. */
  guardrails?: 'standard' | 'off';
}

export function writeSandboxRuntimeFile(info: SandboxRuntimeInfo): void {
  try {
    ensureDataDirs();
    fs.writeFileSync(SANDBOX_RUNTIME_FILE, JSON.stringify(info, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch {
    /* best effort */
  }
}

export function readSandboxRuntimeFile(): SandboxRuntimeInfo | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(SANDBOX_RUNTIME_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && typeof parsed.mode === 'string') {
      return parsed as SandboxRuntimeInfo;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function ensureDataDirs(): void {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

function randomToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export function readTokenFile(): string | undefined {
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    return t.length > 0 ? t : undefined;
  } catch {
    return undefined;
  }
}

/** Get the existing token or create one. */
export function getOrCreateToken(globalState: { get(k: string): unknown; update(k: string, v: unknown): Thenable<void> }): string {
  const existing = globalState.get('pairingToken');
  if (typeof existing === 'string' && existing.length >= 16) {
    writeTokenFile(existing);
    return existing;
  }
  const token = randomToken();
  void globalState.update('pairingToken', token);
  writeTokenFile(token);
  return token;
}

export function resetToken(globalState: { update(k: string, v: unknown): Thenable<void> }): string {
  const token = randomToken();
  void globalState.update('pairingToken', token);
  writeTokenFile(token);
  return token;
}

function writeTokenFile(token: string): void {
  try {
    ensureDataDirs();
    fs.writeFileSync(TOKEN_FILE, token, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // best effort; MCP server can also receive the token via env
  }
}

/** Constant-time comparison so a local process can't probe the token. */
export function tokensMatch(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    // still burn a comparison to keep timing flat-ish
    crypto.timingSafeEqual(ab, ab);
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}
