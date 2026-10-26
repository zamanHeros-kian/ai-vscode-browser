/**
 * AI Browser Control — activation, command wiring and the task controller.
 *
 * Layout:
 *  - BridgeServer: localhost-only WebSocket relay (in-process)
 *  - BridgeClient (role 'vscode'): the extension host's own connection to it
 *  - AttachDriver | SandboxDriver: implements BrowserDriver
 *  - ToolExecutor: guardrails + audit + dispatch
 *  - TaskLoop: LLM tool-calling loop with pause gate
 *  - BrowserPanel: sidebar webview view
 */
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import * as vscode from 'vscode';
import { BridgeClient } from './bridge/client';
import { BridgeServer } from './bridge/server';
import { Bus, StatusSnapshot } from './bus';
import { AuditLogger } from './audit';
import { ensureDataDirs, getOrCreateToken, resetToken, SANDBOX_PORT_FILE, writeSandboxRuntimeFile } from './pairing';
import { addAlwaysAllowSensitiveDomain, getConfig, onConfigChange } from './config';
import { AttachDriver } from './drivers/attachDriver';
import { BrowserDriver, PanelInputEvent } from './drivers/types';
import { RateLimiter } from './tools/guardrails';
import { DomainPolicy } from './tools/guardrails';
import { ToolExecutor } from './tools/executor';
import { PermissionDecision, PermissionPort, PermissionRequest } from './tools/permissions';
import { makeProvider } from './llm/providers';
import { VscodeLmProvider } from './llm/vscodeLm';
import { TaskLoop } from './llm/loop';
import { BrowserPanel, PanelMessage } from './ui/panel';
import { Onboarding } from './ui/onboarding';
import { tryRegisterMcpServerDefinitionProvider, installMcpConfig, setupChatClientMcp, selfHealMcpConfigs } from './mcp/register';
import { installWebStoreExtension } from './sandbox/crx';
import { TOOL_NAMES } from './bridge/protocol';

const API_KEY_SECRET = 'aiBrowserControl.apiKey';

/** True while the sidebar panel is visible — gates screenshot streaming. */
let panelVisible = false;

/** Cooperative pause gate: the loop suspends here between steps/tools. */
class PauseGate {
  private paused = false;
  private waiter: (() => void) | null = null;

  setPaused(v: boolean): void {
    this.paused = v;
    if (!v && this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w();
    }
  }

  get isPaused(): boolean {
    return this.paused;
  }

  async waitIfPaused(signal: AbortSignal): Promise<void> {
    while (this.paused && !signal.aborted) {
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
    }
  }
}

/** Non-modal confirmation with buttons + timeout (auto-deny). */
class VscodePermissionPort implements PermissionPort {
  constructor(private bus: Bus) {}

  async confirm(req: PermissionRequest): Promise<PermissionDecision> {
    const buttons = req.kind === 'explicit'
      ? ['Allow', 'Deny']
      : ['Allow once', 'Always allow for this domain', 'Deny'];
    this.bus.log({ kind: 'warn', text: 'Permission requested', detail: req.reason });

    const decision = await new Promise<PermissionDecision>((resolve) => {
      let settled = false;
      const finish = (d: PermissionDecision) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(d);
        }
      };
      const timer = setTimeout(() => finish('deny'), 120_000);
      void vscode.window
        .showWarningMessage(`AI Browser: ${req.reason}`, ...buttons)
        .then((choice) => {
          if (choice === 'Allow' || choice === 'Allow once') {
            finish('allow');
          } else if (choice === 'Always allow for this domain') {
            finish('always');
          } else {
            finish('deny');
          }
        });
    });

    if (decision === 'always') {
      await addAlwaysAllowSensitiveDomain(req.domain);
    }
    return decision;
  }
}

class Controller {
  private server = new BridgeServer();
  private client: BridgeClient | null = null;
  private driver: BrowserDriver | null = null;
  private gate = new PauseGate();
  private taskAbort: AbortController | null = null;
  private sandboxModule: { SandboxDriver: new (opts: unknown) => BrowserDriver & { stop(): Promise<void> } } | null = null;
  /** Opens the Setup Guide webview; wired from activate. */
  openOnboarding: (() => void) | null = null;
  /** True once we warned about panel input with no active driver. */
  private inputWarned = false;

  constructor(
    private context: vscode.ExtensionContext,
    private bus: Bus,
    private audit: AuditLogger,
    private token: string,
    private executor: ToolExecutor,
    private rateLimiter: RateLimiter
  ) {
    this.server.onCompanionChange = (connected) => {
      const patch: Partial<StatusSnapshot> = { companionConnected: connected };
      if (connected) {
        patch.detail = 'Companion ready.';
      } else if (getConfig().mode === 'attach') {
        patch.detail = 'Waiting for the companion Chrome extension — open the Setup Guide (port ' + this.server.listeningPort + ').';
      }
      this.bus.setStatus(patch);
      this.bus.log({
        kind: connected ? 'info' : 'warn',
        text: connected ? 'Companion extension connected (your Chrome).' : 'Companion extension disconnected.',
      });
      // Attach Mode: bring the panel live the moment the companion appears —
      // without this, frames only start flowing after the first task.
      if (connected && getConfig().mode === 'attach' && !this.driver) {
        this.ensureDriver().catch((e) =>
          this.bus.log({ kind: 'warn', text: `Attach Mode start failed: ${e instanceof Error ? e.message : String(e)}` })
        );
      }
    };
  }

  // ------------------------------------------------------------- connection

  get bridgePort(): number {
    return getConfig().bridgePort;
  }

  /** Actually bound bridge port; undefined while the server is stopped. */
  get listeningPort(): number | undefined {
    return this.server.listeningPort || undefined;
  }

  /** Current browser driver, for the executor. */
  get currentDriver(): BrowserDriver | null {
    return this.driver;
  }

  private connecting: Promise<void> | null = null;

  async connect(): Promise<void> {
    if (this.connecting) {
      return this.connecting;
    }
    this.connecting = this.doConnect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    const cfg = getConfig();
    if (!this.server.listeningPort || this.server.listeningPort !== cfg.bridgePort) {
      this.server.setExpectedToken(this.token);
      await this.server.start(cfg.bridgePort);
      this.bus.setStatus({ bridgePort: this.server.listeningPort });
      this.bus.log({ kind: 'info', text: `Bridge listening on 127.0.0.1:${this.server.listeningPort} (localhost only).` });
    }
    if (!this.client) {
      this.client = new BridgeClient({
        url: `ws://127.0.0.1:${this.server.listeningPort}`,
        // The server moves up a port when the configured one is busy — always
        // re-resolve the endpoint so reconnects never hammer a dead port.
        getUrl: () => `ws://127.0.0.1:${this.server.listeningPort}`,
        role: 'vscode',
        token: this.token,
        label: 'vscode-panel',
        onClosed: (code, reason) => {
          this.bus.setStatus({ state: this.bus.status.state === 'browsing' ? 'paused' : this.bus.status.state });
          this.bus.log({ kind: 'warn', text: `Bridge connection closed (${code} ${reason}).` });
        },
        onEvent: (ev) => this.onBridgeEvent(ev),
      });
    }
    if (!this.client.connected) {
      // Startup moments can be congested — give the handshake a few tries.
      let lastErr: Error | null = null;
      for (let i = 0; i < 3; i++) {
        try {
          await this.client.connect();
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e instanceof Error ? e : new Error(String(e));
          if (String(lastErr.message).includes('4401')) {
            break; // token rejected — retrying won't help
          }
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      if (lastErr) {
        throw lastErr;
      }
      this.bus.setStatus({ state: this.bus.status.state === 'idle' ? 'connected' : this.bus.status.state, mode: cfg.mode });
      this.bus.log({ kind: 'info', text: 'Connected to the bridge.' });
    }
  }

  async disconnect(): Promise<void> {
    await this.stopTask('user');
    if (this.driver) {
      await this.driver.stop().catch(() => undefined);
      this.driver = null;
    }
    this.client?.close();
    this.client = null;
    await this.server.stop();
    this.bus.setStatus({ state: 'idle', mode: undefined, url: undefined, title: undefined, companionConnected: false });
    this.bus.log({ kind: 'info', text: 'Bridge stopped.' });
  }

  private onBridgeEvent(ev: { event: string; payload?: unknown }): void {
    if (this.driver instanceof AttachDriver) {
      // AttachDriver re-emits frames through wireDriverEvents (which calls
      // bus.frame) — returning here avoids posting every frame twice.
      this.driver.injectEvent(ev);
      return;
    }
    // Fallback only when no AttachDriver exists (e.g. sandbox mode, where the
    // driver emits frames directly and companion frames are not consumed).
    if (ev.event === 'frame') {
      const p = ev.payload as { jpeg: string; url?: string; title?: string; ts: number } | undefined;
      if (p?.jpeg) {
        this.bus.frame({ jpeg: p.jpeg, url: p.url, title: p.title, ts: p.ts });
      }
    }
  }

  private wireDriverEvents(driver: BrowserDriver): void {
    driver.onEvent((e) => {
      if (e.kind === 'frame') {
        this.bus.frame({ jpeg: e.payload.jpeg, url: e.payload.url, title: e.payload.title, ts: e.payload.ts });
      } else if (e.kind === 'status') {
        this.bus.setStatus({ url: e.payload.url, title: e.payload.title });
      } else if (e.kind === 'console') {
        this.bus.log({ kind: 'info', text: `console: ${e.payload.text.slice(0, 160)}` });
      } else if (e.kind === 'closed') {
        this.bus.setStatus({ state: 'idle', detail: 'Browser window closed.' });
      }
    });
  }

  // ------------------------------------------------------------- drivers

  private async ensureDriver(): Promise<BrowserDriver> {
    if (this.driver && this.driver.isActive()) {
      return this.driver;
    }
    const cfg = getConfig();
    await this.connect();
    if (this.driver) {
      await this.driver.stop().catch(() => undefined);
    }
    if (cfg.mode === 'sandbox') {
      const sandboxModule = this.sandboxModule;
      if (!sandboxModule) {
        // Lazy require so playwright-core only loads when actually needed.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        this.sandboxModule = require('./drivers/sandboxDriver');
        return this.ensureDriver();
      }
      const userDataDir = path.join(this.context.globalStorageUri.fsPath, 'sandbox-profile');
      const extractScript = path.join(this.context.extensionPath, 'companion-extension', 'extract.js');
      const driver = new sandboxModule.SandboxDriver({
        userDataDir,
        getConfig,
        extractScriptPath: extractScript,
        // Local debug port: lets MCP clients (Kilo Code etc.) attach to this
        // exact browser instead of launching a second instance.
        cdpPort: cfg.sandboxDebugPort,
        portFile: SANDBOX_PORT_FILE,
        // Full-viewport capture costs real CPU — skip when the panel is hidden.
        shouldStream: () => panelVisible,
      });
      writeSandboxRuntimeFile({
        mode: 'sandbox',
        userDataDir,
        extractScript,
        cdpPort: cfg.sandboxDebugPort,
        extensions: cfg.sandboxExtensionPaths,
      });
      this.driver = driver;
      this.wireDriverEvents(driver);
      await driver.start();
      this.bus.log({ kind: 'info', text: 'Sandbox browser launched (isolated persistent profile).' });
    } else {
      if (!this.client || !this.client.connected) {
        throw new Error('Bridge not connected. Make sure VS Code started the bridge and the companion extension is paired (see Setup Guide).');
      }
      const driver = new AttachDriver(this.client, this.bus);
      this.driver = driver;
      this.wireDriverEvents(driver);
      await driver.start();
      this.bus.log({ kind: 'info', text: 'Attach Mode active — driving your real Chrome through the companion extension.' });
    }
    this.bus.setStatus({ mode: cfg.mode, state: this.bus.status.state === 'idle' ? 'connected' : this.bus.status.state });
    return this.driver;
  }

  async newSandboxProfile(): Promise<void> {
    const confirm = await vscode.window.showWarningMessage(
      'Create a fresh sandbox profile? Cookies, logins and history in the sandbox are deleted.',
      { modal: true },
      'Create fresh profile'
    );
    if (confirm !== 'Create fresh profile') {
      return;
    }
    const userDataDir = path.join(this.context.globalStorageUri.fsPath, 'sandbox-profile');
    if (this.driver?.mode === 'sandbox') {
      await this.driver.stop().catch(() => undefined);
      this.driver = null;
    }
    await fs.promises.rm(userDataDir, { recursive: true, force: true });
    await fs.promises.mkdir(userDataDir, { recursive: true });
    this.bus.log({ kind: 'info', text: 'New sandbox profile created.' });
    void vscode.window.showInformationMessage('New sandbox profile created. It will launch with the next sandbox task.');
  }

  /** Open (or focus) the browser window — the human-facing zero-setup path. */
  async openBrowser(): Promise<void> {
    try {
      if (getConfig().mode === 'attach' && !this.server.companionConnected) {
        await vscode.workspace.getConfiguration('aiBrowserControl').update('mode', 'sandbox', vscode.ConfigurationTarget.Global);
        this.bus.log({ kind: 'info', text: 'No companion connected — switched to Sandbox Mode (standalone browser).' });
      }
      const driver = await this.ensureDriver();
      await driver.focus?.();
      this.bus.setStatus({ state: this.bus.status.state === 'idle' ? 'connected' : this.bus.status.state, mode: driver.mode });
    } catch (e) {
      void vscode.window.showErrorMessage(`AI Browser: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Restart the sandbox so freshly installed extensions load. */
  async restartSandboxIfRunning(): Promise<void> {
    if (this.driver?.mode === 'sandbox') {
      await this.driver.stop().catch(() => undefined);
      this.driver = null;
      try {
        const driver = await this.ensureDriver();
        await driver.focus?.();
        this.bus.log({ kind: 'info', text: 'Sandbox restarted with the updated extension list.' });
      } catch (e) {
        this.bus.log({ kind: 'error', text: `Sandbox restart failed: ${e instanceof Error ? e.message : String(e)}` });
      }
    }
  }

  /** A panel button driving the browser directly — audited, no LLM, no rate limit wait. */
  private async userTool(tool: string, args: Record<string, unknown> = {}): Promise<void> {
    try {
      if (getConfig().mode === 'attach' && !this.server.companionConnected) {
        await vscode.workspace.getConfiguration('aiBrowserControl').update('mode', 'sandbox', vscode.ConfigurationTarget.Global);
        this.bus.log({ kind: 'info', text: 'No companion connected — switched to Sandbox Mode (standalone browser).' });
      }
      const driver = await this.ensureDriver();
      this.bus.setStatus({ mode: driver.mode });
      const res = await this.executor.run(tool, args, { signal: new AbortController().signal, actor: 'user' });
      if (!res.ok) {
        this.bus.log({ kind: 'error', text: `${tool} failed: ${res.error}` });
      }
    } catch (e) {
      this.bus.log({ kind: 'error', text: `${tool} failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  // ------------------------------------------------------------- task loop

  async runTask(task: string): Promise<void> {
    if (this.bus.status.state === 'browsing') {
      void vscode.window.showWarningMessage('A task is already running. Pause or stop it first.');
      return;
    }
    if (getConfig().mode === 'attach' && !this.server.companionConnected) {
      const choice = await this.offerAttachFallback();
      if (choice === 'Open Sandbox browser instead') {
        await vscode.workspace.getConfiguration('aiBrowserControl').update('mode', 'sandbox', vscode.ConfigurationTarget.Global);
        // fall through — the task now runs in Sandbox Mode
      } else {
        if (choice === 'Open Setup Guide') {
          this.openOnboarding?.();
        }
        return;
      }
    }
    const cfg = getConfig();
    try {
      await this.ensureDriver();
      if (this.driver) {
        // Reflect the REAL driver in the badge (config may lag the fallback).
        this.bus.setStatus({ mode: this.driver.mode });
      }
    } catch (e) {
      void vscode.window.showErrorMessage(`AI Browser: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }

    try {
      // Read secrets/env only when the selected provider actually needs a key.
      const needsApiKey = ['anthropic', 'openai', 'openai-compatible'].includes(cfg.llmProvider);
      const apiKey: string | undefined = needsApiKey
        ? (await this.context.secrets.get(API_KEY_SECRET)) || process.env.AI_BROWSER_API_KEY || undefined
        : undefined;
      const provider = cfg.llmProvider === 'vscode'
        ? new VscodeLmProvider()
        : makeProvider(cfg.llmProvider, apiKey ?? '', cfg.llmBaseUrl);
      this.taskAbort = new AbortController();
      this.gate.setPaused(false);
      this.bus.setStatus({ state: 'browsing', detail: 'Starting task…', mode: cfg.mode });
      this.audit.log({ actor: 'user', tool: 'task-start', params: { task }, ok: true });

      const loop = new TaskLoop({
        provider,
        executor: this.executor,
        bus: this.bus,
        maxSteps: cfg.llmMaxSteps,
        model: cfg.llmModel,
        gate: this.gate,
      });
      const result = await loop.run(task, this.taskAbort.signal);

      this.audit.log({ actor: 'system', tool: 'task-end', params: { steps: result.steps, stopped: result.stopped }, ok: !result.stopped });
      this.bus.log({
        kind: 'info',
        text: `Task finished in ${result.steps} step(s)${result.usage.inputTokens ? ` — tokens in/out: ${result.usage.inputTokens}/${result.usage.outputTokens}` : ''}.`,
        detail: result.summary,
      });
      if (String(this.bus.status.state) === 'browsing') {
        this.bus.setStatus({ state: 'connected', detail: 'Task finished.' });
      }
    } catch (e) {
      let msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('No API key set') || msg.includes('No VS Code chat model')) {
        msg += ' Tip: set "aiBrowserControl.llm.provider" to "vscode" (uses VS Code\'s built-in models) or "ollama" (local, free), or run "AI Browser: Set LLM API Key…".';
      }
      this.bus.log({ kind: 'error', text: `Task failed: ${msg}` });
      this.bus.setStatus({ state: 'paused', detail: `Task failed: ${msg}` });
    } finally {
      this.taskAbort = null;
    }
  }

  async pause(): Promise<void> {
    this.gate.setPaused(true);
    this.bus.setStatus({ state: 'paused', detail: 'Paused — the AI will stop at the next step.' });
    this.audit.log({ actor: 'user', tool: 'pause', ok: true });
  }

  async resume(): Promise<void> {
    this.gate.setPaused(false);
    if (this.bus.status.state === 'paused' || this.bus.status.state === 'controlled') {
      this.bus.setStatus({ state: 'browsing', detail: 'Resumed.' });
    }
    this.audit.log({ actor: 'user', tool: 'resume', ok: true });
  }

  async takeControl(): Promise<void> {
    // Hard handback: stop the loop at the next boundary AND cancel any
    // in-flight command (the bridge/companion drop it within ~a second).
    this.gate.setPaused(true);
    this.taskAbort?.abort();
    this.bus.setStatus({ state: 'controlled', detail: 'You are in control. Press Resume to hand the browser back to the AI.' });
    this.audit.log({ actor: 'user', tool: 'take-control', ok: true });
  }

  async stopTask(actor: 'user' | 'system'): Promise<void> {
    this.gate.setPaused(true);
    this.taskAbort?.abort();
    if (this.bus.status.state !== 'idle') {
      this.bus.setStatus({ state: 'stopped', detail: 'Stopped.' });
    }
    this.audit.log({ actor, tool: 'stop', ok: true });
  }

  // ------------------------------------------------------------- panel

  /**
   * Attach Mode is selected but no companion is connected: offer to switch to
   * the sandbox or open the Setup Guide instead of failing cryptically.
   */
  private async offerAttachFallback(): Promise<string | undefined> {
    const port = this.server.listeningPort || getConfig().bridgePort;
    this.bus.log({ kind: 'warn', text: `Attach Mode selected but the companion Chrome extension is not connected (port ${port}).` });
    return vscode.window.showErrorMessage(
      `Attach Mode needs the companion Chrome extension (not connected on port ${port}).`,
      'Open Sandbox browser instead',
      'Open Setup Guide'
    );
  }

  /** Raw panel input (click/scroll/keys) — NOT an AI tool call, no guardrails. */
  async userInput(input: PanelInputEvent): Promise<void> {
    const driver = this.driver;
    if (!driver || !driver.isActive()) {
      if (!this.inputWarned) {
        this.inputWarned = true;
        this.bus.log({ kind: 'warn', text: 'No browser connected — press ➤ or start the sandbox first.' });
      }
      return;
    }
    this.inputWarned = false;
    try {
      await driver.inputEvent?.(input);
    } catch {
      /* drivers already log — never let panel input crash the host */
    }
  }

  handlePanelMessage(msg: PanelMessage): void {
    switch (msg.type) {
      case 'runTask':
        if (msg.task) {
          void this.runTask(msg.task);
        }
        break;
      case 'pause':
        void this.pause();
        break;
      case 'takeControl':
        void this.takeControl();
        break;
      case 'stop':
        void this.stopTask('user');
        break;
      case 'navigate': {
        // Address bar in the panel — drives the browser directly, no LLM.
        const url = (msg as PanelMessage & { url?: string }).url;
        if (url) {
          void this.manualNavigate(url);
        }
        break;
      }
      case 'input': {
        // Interactive frame input — forwarded to the driver, bypasses the LLM.
        const input = (msg as PanelMessage & { url?: string; input?: PanelInputEvent }).input;
        if (input) {
          void this.userInput(input);
        }
        break;
      }
      case 'openBrowser':
        void this.openBrowser();
        break;
      case 'installExtension':
        void vscode.commands.executeCommand('aiBrowserControl.installWebStoreExtension');
        break;
      case 'back':
        void this.userTool('go_back');
        break;
      case 'forward':
        void this.userTool('go_forward');
        break;
      case 'reload':
        void this.userTool('reload');
        break;
      case 'newTab':
        void this.userTool('new_tab');
        break;
      case 'openSettings':
        void vscode.commands.executeCommand('workbench.action.openSettings', 'aiBrowserControl');
        break;
    }
  }

  /** Direct browser navigation typed into the panel address bar (no LLM involved). */
  private async manualNavigate(raw: string): Promise<void> {
    const text = raw.trim();
    if (!text) {
      return;
    }
    let url: string;
    if (/^https?:\/\//i.test(text)) {
      url = text;
    } else if (/^[\w.-]+\.[a-z]{2,}([/?#].*)?$/i.test(text)) {
      url = `https://${text}`;
    } else {
      url = `https://duckduckgo.com/?q=${encodeURIComponent(text)}`;
    }
    if (getConfig().mode === 'attach' && !this.server.companionConnected) {
      const choice = await this.offerAttachFallback();
      if (choice === 'Open Sandbox browser instead') {
        await vscode.workspace.getConfiguration('aiBrowserControl').update('mode', 'sandbox', vscode.ConfigurationTarget.Global);
        return this.manualNavigate(raw);
      }
      if (choice === 'Open Setup Guide') {
        this.openOnboarding?.();
      }
      return;
    }
    try {
      await this.ensureDriver();
      if (this.driver) {
        this.bus.setStatus({ mode: this.driver.mode });
      }
      const ctl = new AbortController();
      const res = await this.executor.run('navigate', { url }, { signal: ctl.signal, actor: 'user' });
      // ToolExecutor.finish already wrote the audit entry — only surface the outcome in the log.
      if (!res.ok) {
        this.bus.log({ kind: 'error', text: `Navigate failed: ${res.error}` });
      } else {
        this.bus.log({ kind: 'info', text: `Navigated to ${url}` });
      }
    } catch (e) {
      this.bus.log({ kind: 'error', text: `Navigate failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  async dispose(): Promise<void> {
    await this.disconnect();
  }
}

export function activate(context: vscode.ExtensionContext): void {
  ensureDataDirs();
  const token = getOrCreateToken(context.globalState);
  const cfg0 = getConfig();
  const bus = new Bus();
  const audit = new AuditLogger(cfg0.auditRetentionDays);
  const rateLimiter = new RateLimiter(cfg0.rateLimitPerMinute);

  const policy = new DomainPolicy(() => {
    const c = getConfig();
    return { allowed: c.domainsAllowed, blocked: c.domainsBlocked, alwaysAllowSensitive: c.domainsAlwaysAllowSensitive };
  });
  const permissions = new VscodePermissionPort(bus);
  const controllerRef: { c: Controller | null } = { c: null };
  const controller = new Controller(context, bus, audit, token, new ToolExecutor({
    getDriver: (): BrowserDriver | null => controllerRef.c?.currentDriver ?? null,
    audit,
    policy,
    rateLimiter,
    permissions,
    bus,
    getConfig: () => ({ allowExecuteJs: getConfig().allowExecuteJs, guardrailsMode: getConfig().guardrails }),
  }), rateLimiter);
  controllerRef.c = controller;
  controller.openOnboarding = () => createOnboarding().open();

  // Screenshot frames are only produced while the panel is actually visible —
  // capturing for a hidden panel was a constant CPU tax on the browser.
  const panel = new BrowserPanel(context, bus, (msg) => controller.handlePanelMessage(msg));
  panel.onVisibilityChanged = (visible) => {
    panelVisible = visible;
  };
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(BrowserPanel.VIEW_ID, panel, { webviewOptions: { retainContextWhenHidden: true } }),
    controller
  );

  // ------------------------------------------------------------- commands

  const register = (id: string, cb: (...args: unknown[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, cb));

  register('aiBrowserControl.connect', () => controller.connect().catch((e) => vscode.window.showErrorMessage(`AI Browser: ${e.message}`)));
  register('aiBrowserControl.disconnect', () => controller.disconnect());
  register('aiBrowserControl.pause', () => controller.pause());
  register('aiBrowserControl.resume', () => controller.resume());
  register('aiBrowserControl.takeControl', () => controller.takeControl());
  register('aiBrowserControl.stop', () => controller.stopTask('user'));
  register('aiBrowserControl.runTask', async () => {
    const task = await vscode.window.showInputBox({
      prompt: 'What should the AI do in the browser?',
      placeHolder: 'e.g. Look up the release notes for the latest Playwright version and summarize the highlights',
    });
    if (task) {
      await controller.runTask(task);
    }
  });
  register('aiBrowserControl.newSandboxProfile', () => controller.newSandboxProfile());
  register('aiBrowserControl.openBrowser', () => controller.openBrowser());
  register('aiBrowserControl.downloadSandboxChromium', () => {
    void vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'AI Browser: downloading Chromium for the sandbox (one-time, ~150 MB)…' },
      async (progress) => {
        const cli = path.join(context.extensionPath, 'node_modules', 'playwright-core', 'cli.js');
        if (!fs.existsSync(cli)) {
          void vscode.window.showErrorMessage('AI Browser: playwright-core is not installed with the extension — reinstall the extension.');
          return;
        }
        progress.report({ message: 'running playwright-core install chromium…' });
        const result = await new Promise<{ code: number | null; tail: string }>((resolve) => {
          const cp = spawn(process.execPath, [cli, 'install', 'chromium'], { cwd: context.extensionPath });
          let out = '';
          cp.stdout?.on('data', (d: Buffer) => {
            out += d.toString();
          });
          cp.stderr?.on('data', (d: Buffer) => {
            out += d.toString();
          });
          cp.on('error', (e) => resolve({ code: -1, tail: String(e) }));
          cp.on('close', (code) => resolve({ code, tail: out.slice(-1500) }));
        });
        if (result.code === 0) {
          bus.log({ kind: 'info', text: 'Chromium downloaded for Sandbox Mode.' });
          await controller.restartSandboxIfRunning();
          void vscode.window.showInformationMessage('AI Browser: Chromium downloaded. The sandbox browser can now use it (channel "chromium" or as fallback).');
        } else {
          bus.log({ kind: 'error', text: `Chromium download failed (exit ${result.code}).`, detail: result.tail });
          void vscode.window.showErrorMessage(`AI Browser: Chromium download failed (exit ${result.code}). ${result.tail}`);
        }
      }
    );
  });
  register('aiBrowserControl.installWebStoreExtension', async () => {
    const input = await vscode.window.showInputBox({
      prompt: 'Chrome Web Store URL or extension ID to install into the sandbox browser',
      placeHolder: 'https://chromewebstore.google.com/detail/… or a 32-letter ID like ddkjiahejlhfcafbddmgiahcphecmpfh',
      ignoreFocusOut: true,
    });
    if (!input) {
      return;
    }
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'AI Browser: installing Chrome extension…' }, async () => {
      try {
        const destRoot = path.join(context.globalStorageUri.fsPath, 'webstore-extensions');
        const ext = await installWebStoreExtension(input, destRoot);
        const cfg = vscode.workspace.getConfiguration('aiBrowserControl');
        const paths = cfg.get<string[]>('sandbox.extensionPaths', []);
        if (!paths.includes(ext.dir)) {
          await cfg.update('sandbox.extensionPaths', [...paths, ext.dir], vscode.ConfigurationTarget.Global);
        }
        await controller.restartSandboxIfRunning();
        void vscode.window.showInformationMessage(
          `AI Browser: installed "${ext.name}" v${ext.version} (${ext.id}). It is now active in the sandbox browser.`
        );
        bus.log({ kind: 'info', text: `Chrome Web Store extension installed: ${ext.name} (${ext.id})` });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        bus.log({ kind: 'error', text: `Extension install failed: ${msg}` });
        void vscode.window.showErrorMessage(`AI Browser: ${msg}`);
      }
    });
  });
  register('aiBrowserControl.setupChatMcp', async () => {
    const answer = await vscode.window.showWarningMessage(
      'Add the AI Browser MCP server to your AI chat clients?\n\nWrites the entry into Kilo Code (created if missing) plus Roo Code / Cline when installed, and into this workspace\'s .vscode/mcp.json. Read-only tools are pre-approved; mutating tools still ask in your chat.',
      { modal: true },
      'Add MCP configs'
    );
    if (answer !== 'Add MCP configs') {
      return;
    }
    try {
      const written = await setupChatClientMcp(context);
      const wsFile = await installMcpConfig(context);
      if (wsFile) {
        written.push(`Workspace: ${wsFile}`);
      }
      if (written.length > 0) {
        void vscode.window.showInformationMessage(
          `AI Browser MCP server added to:\n\n${written.join('\n')}\n\nReload VS Code, then enable "ai-browser-control" in your chat's MCP panel. No API key needed — the chat's model drives the browser.`,
          'Reload now'
        ).then((choice) => {
          if (choice === 'Reload now') {
            void vscode.commands.executeCommand('workbench.action.reloadWindow');
          }
        });
      } else {
        void vscode.window.showInformationMessage('No supported chat client found. See README → MCP integration for manual setup.');
      }
      bus.log({ kind: 'info', text: 'MCP setup written for AI chat clients.' });
    } catch (e) {
      void vscode.window.showErrorMessage(`AI Browser: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
  register('aiBrowserControl.resetPairingToken', async () => {
    const answer = await vscode.window.showWarningMessage(
      'Reset the pairing token? The companion extension must be re-paired with the new token.',
      { modal: true },
      'Reset token'
    );
    if (answer !== 'Reset token') {
      return;
    }
    const newToken = resetToken(context.globalState);
    await vscode.env.clipboard.writeText(newToken);
    void vscode.window.showInformationMessage('New pairing token generated and copied. Paste it into the companion extension options.');
    const onboarding = createOnboarding();
    onboarding.open();
  });
  register('aiBrowserControl.setApiKey', async () => {
    const provider = getConfig().llmProvider;
    const key = await vscode.window.showInputBox({
      prompt: `API key for the ${provider} provider (stored in VS Code secret storage)`,
      password: true,
      ignoreFocusOut: true,
    });
    if (key) {
      await context.secrets.store(API_KEY_SECRET, key);
      void vscode.window.showInformationMessage('API key stored.');
    }
  });
  register('aiBrowserControl.showOnboarding', () => createOnboarding().open());
  register('aiBrowserControl.installMcpConfig', async () => {
    try {
      const file = await installMcpConfig(context);
      if (!file) {
        void vscode.window.showErrorMessage('AI Browser: open a workspace folder first.');
        return;
      }
      void vscode.window.showInformationMessage(`MCP config written to ${file}. Reload VS Code, then enable the "ai-browser-control" MCP server.`, 'Open file').then((choice) => {
        if (choice === 'Open file') {
          void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file));
        }
      });
    } catch (e) {
      void vscode.window.showErrorMessage(`AI Browser: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
  register('aiBrowserControl.openAuditLog', () => {
    void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(audit.todaysFile()));
  });
  register('aiBrowserControl.openCompanionFolder', () => {
    void vscode.env.openExternal(vscode.Uri.file(path.join(context.extensionPath, 'companion-extension')));
  });

  function createOnboarding(): Onboarding {
    return new Onboarding(context, bus, token, {
      openCompanionFolder: () => void vscode.commands.executeCommand('aiBrowserControl.openCompanionFolder'),
      openBrowser: () => void vscode.commands.executeCommand('aiBrowserControl.openBrowser'),
      setupChatMcp: () => void vscode.commands.executeCommand('aiBrowserControl.setupChatMcp'),
      installExtension: () => void vscode.commands.executeCommand('aiBrowserControl.installWebStoreExtension'),
      markOnboarded: async () => {
        await context.globalState.update('onboarded', true);
      },
      getBridgePort: () => controller.listeningPort,
    });
  }

  // ------------------------------------------------------------- startup

  if (cfg0.bridgeAutoStart) {
    controller.connect().catch((e) => {
      bus.log({ kind: 'warn', text: `Bridge auto-start failed (will retry on next use): ${e.message}` });
      // One delayed retry covers slow, congested workbench startups.
      setTimeout(() => {
        controller
          .connect()
          .then(() => bus.log({ kind: 'info', text: 'Bridge connected on retry.' }))
          .catch(() => undefined);
      }, 5000);
    });
  }

  // Workspace MCP config so AI chats (Kilo Code, VS Code Chat, …) can drive
  // the browser without any manual setup. Silent: failures never block.
  void installMcpConfig(context, { silent: true })
    .then((file) => {
      if (file) {
        bus.log({ kind: 'info', text: 'Workspace MCP config ready — AI chats can now drive the browser (tools: ai-browser-control).' });
      }
    })
    .catch(() => undefined);

  // Runtime info (~/.vscode-ai-browser/sandbox.json) + self-healed MCP
  // configs: older MCP client configs keep working across extension upgrades
  // without the user re-running setup.
  const writeSandboxRuntime = () => {
    const c = getConfig();
    writeSandboxRuntimeFile({
      mode: c.mode,
      userDataDir: path.join(context.globalStorageUri.fsPath, 'sandbox-profile'),
      extractScript: path.join(context.extensionPath, 'companion-extension', 'extract.js'),
      cdpPort: c.sandboxDebugPort,
      extensions: c.sandboxExtensionPaths,
      guardrails: c.guardrails,
    });
    if (c.guardrails === 'off') {
      bus.log({ kind: 'warn', text: 'Guardrails are OFF — the AI can browse any site and act without asking. Audit log and kill switches stay active. Set "safety.guardrails" to "standard" to restore protections.' });
    }
  };
  writeSandboxRuntime();
  void selfHealMcpConfigs(context).then((healed) => {
    if (healed > 0) {
      bus.log({ kind: 'info', text: `Updated ${healed} MCP config(s) to the current version — AI chats can use Sandbox Mode directly.` });
    }
  });

  if (context.globalState.get('onboarded') !== true) {
    const onboarding = createOnboarding();
    // open once the workbench settles
    setTimeout(() => onboarding.open(), 1500);
  }

  tryRegisterMcpServerDefinitionProvider(context);

  context.subscriptions.push(
    onConfigChange(() => {
      const cfg = getConfig();
      rateLimiter.setLimit(cfg.rateLimitPerMinute);
      bus.setStatus({ mode: cfg.mode });
      writeSandboxRuntime();
    }),
    vscode.commands.registerCommand('aiBrowserControl.debug.toolList', () => {
      void vscode.window.showQuickPick(TOOL_NAMES.map(String), { placeHolder: 'Tools the model can call (identical in both modes)' });
    })
  );

  bus.log({ kind: 'info', text: 'AI Browser Control activated. See the AI Browser panel in the activity bar.' });
}

export function deactivate(): void {
  /* controller disposal is registered in activate */
}
