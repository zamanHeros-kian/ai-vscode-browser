import * as vscode from 'vscode';

export type Mode = 'attach' | 'sandbox';

export interface ConfigSnapshot {
  mode: Mode;
  bridgePort: number;
  bridgeAutoStart: boolean;
  /** 'off' = no blocks, no rate limit, no prompts; 'standard' = full protections */
  guardrails: 'off' | 'standard';
  domainsAllowed: string[];
  domainsBlocked: string[];
  domainsAlwaysAllowSensitive: string[];
  llmProvider: 'vscode' | 'anthropic' | 'openai' | 'openai-compatible' | 'ollama';
  llmModel: string;
  llmBaseUrl: string;
  llmMaxSteps: number;
  sandboxExtensionPaths: string[];
  sandboxChromeChannel: 'chrome' | 'chrome-beta' | 'msedge' | 'chromium';
  sandboxExecutablePath: string;
  sandboxExtraArgs: string[];
  sandboxDebugPort: number;
  streamingFps: number;
  streamingQuality: number;
  rateLimitPerMinute: number;
  allowExecuteJs: boolean;
  auditRetentionDays: number;
}

export function getConfig(): ConfigSnapshot {
  const c = vscode.workspace.getConfiguration('aiBrowserControl');
  return {
    mode: (c.get<Mode>('mode', 'sandbox')) === 'attach' ? 'attach' : 'sandbox',
    bridgePort: c.get<number>('bridgePort', 8765),
    bridgeAutoStart: c.get<boolean>('bridge.autoStart', true),
    guardrails: c.get<'off' | 'standard'>('safety.guardrails', 'off') === 'standard' ? 'standard' : 'off',
    domainsAllowed: c.get<string[]>('domains.allowed', []),
    domainsBlocked: c.get<string[]>('domains.blocked', []),
    domainsAlwaysAllowSensitive: c.get<string[]>('domains.alwaysAllowSensitive', []),
    llmProvider: c.get<'vscode' | 'anthropic' | 'openai' | 'openai-compatible' | 'ollama'>('llm.provider', 'vscode'),
    llmModel: c.get<string>('llm.model', 'claude-sonnet-4-5'),
    llmBaseUrl: c.get<string>('llm.baseUrl', ''),
    llmMaxSteps: c.get<number>('llm.maxSteps', 25),
    sandboxExtensionPaths: c.get<string[]>('sandbox.extensionPaths', []),
    sandboxChromeChannel: c.get<'chrome' | 'chrome-beta' | 'msedge' | 'chromium'>('sandbox.chromeChannel', 'chrome'),
    sandboxExecutablePath: c.get<string>('sandbox.executablePath', ''),
    sandboxExtraArgs: c.get<string[]>('sandbox.extraArgs', []),
    sandboxDebugPort: c.get<number>('sandbox.debugPort', 9223),
    streamingFps: c.get<number>('streaming.fps', 2),
    streamingQuality: c.get<number>('streaming.jpegQuality', 60),
    rateLimitPerMinute: c.get<number>('safety.rateLimitPerMinute', 30),
    allowExecuteJs: c.get<boolean>('safety.allowExecuteJs', false),
    auditRetentionDays: c.get<number>('audit.retentionDays', 30),
  };
}

export function onConfigChange(cb: () => void): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('aiBrowserControl')) {
      cb();
    }
  });
}

export async function addAlwaysAllowSensitiveDomain(domain: string): Promise<void> {
  const c = vscode.workspace.getConfiguration('aiBrowserControl');
  const current = c.get<string[]>('domains.alwaysAllowSensitive', []);
  if (!current.includes(domain)) {
    await c.update('domains.alwaysAllowSensitive', [...current, domain], vscode.ConfigurationTarget.Global);
  }
}
