/**
 * First-run onboarding. Order reflects the zero-setup path:
 *  1. Open the standalone browser (Sandbox Mode — no companion, no token).
 *  2. Wire your AI chat (Kilo Code etc.) via MCP — no API key needed.
 *  3. Install Chrome extensions into the sandbox from the Web Store.
 *  4. (Optional) Attach Mode: drive your existing Chrome via the companion.
 * Reopenable via "AI Browser: Show Setup Guide".
 */
import * as path from 'path';
import * as vscode from 'vscode';
import { Bus } from '../bus';

export class Onboarding {
  private panel: vscode.WebviewPanel | null = null;
  private poll: NodeJS.Timeout | null = null;

  constructor(
    private context: vscode.ExtensionContext,
    private bus: Bus,
    private token: string,
    private callbacks: {
      openCompanionFolder(): void;
      openBrowser(): void;
      setupChatMcp(): void;
      installExtension(): void;
      markOnboarded(): Promise<void>;
      /** Actual bound bridge port (undefined while the server is stopped). */
      getBridgePort(): number | undefined;
    }
  ) {}

  open(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel('aiBrowserControl.onboarding', 'AI Browser Control — Setup', vscode.ViewColumn.One, {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri],
    });
    this.panel = panel;
    panel.webview.html = this.html(panel.webview);

    panel.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.type) {
        case 'openBrowser':
          this.callbacks.openBrowser();
          break;
        case 'setupChatMcp':
          this.callbacks.setupChatMcp();
          break;
        case 'installExtension':
          this.callbacks.installExtension();
          break;
        case 'copyToken':
          await vscode.env.clipboard.writeText(this.token);
          void vscode.window.showInformationMessage('Pairing token copied. Paste it into the companion extension options page.');
          break;
        case 'openCompanionFolder':
          this.callbacks.openCompanionFolder();
          break;
        case 'openChromeExtensions':
          await vscode.env.openExternal(vscode.Uri.parse('chrome://extensions'));
          break;
        case 'openSettings':
          await vscode.commands.executeCommand('workbench.action.openSettings', 'aiBrowserControl');
          break;
        case 'setMode':
          await vscode.workspace.getConfiguration('aiBrowserControl').update('mode', msg.mode, vscode.ConfigurationTarget.Global);
          break;
        case 'done':
          await this.callbacks.markOnboarded();
          panel.dispose();
          break;
        case 'refresh':
          this.pushStatus();
          break;
      }
    });

    panel.onDidDispose(() => {
      if (this.poll) {
        clearInterval(this.poll);
        this.poll = null;
      }
      this.panel = null;
    });

    this.poll = setInterval(() => this.pushStatus(), 1500);
    this.pushStatus();
  }

  private pushStatus(): void {
    if (!this.panel) {
      return;
    }
    void this.panel.webview.postMessage({
      type: 'status',
      companionConnected: this.bus.status.companionConnected,
      mode: this.bus.status.mode ?? vscode.workspace.getConfiguration('aiBrowserControl').get<string>('mode', 'sandbox'),
      state: this.bus.status.state,
    });
  }

  private html(webview: vscode.Webview): string {
    const companionPath = path.join(this.context.extensionPath, 'companion-extension');
    const tokenShort = this.token.length > 12 ? `${this.token.slice(0, 6)}…${this.token.slice(-6)}` : this.token;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
  body { font: 14px/1.6 var(--vscode-font-family); color: var(--vscode-foreground); max-width: 780px; margin: 0 auto; padding: 24px; }
  h1 { font-size: 22px; } h2 { font-size: 16px; margin-top: 28px; }
  .card { border: 1px solid var(--vscode-panel-border, #333); border-radius: 8px; padding: 14px 16px; margin: 10px 0; }
  code, .token { font-family: monospace; background: var(--vscode-textCodeBlock-background, #202020); padding: 2px 6px; border-radius: 4px; }
  button { padding: 6px 14px; border: 1px solid var(--vscode-button-border, #444); border-radius: 5px;
           background: var(--vscode-button-secondaryBackground, #3a3d41); color: var(--vscode-button-secondaryForeground, #fff); cursor: pointer; margin: 4px 8px 4px 0; }
  button.primary { background: var(--vscode-button-background, #0e639c); color: var(--vscode-button-foreground, #fff); }
  .ok { color: var(--vscode-charts-green, #4ec9b0); font-weight: 600; }
  .wait { color: var(--vscode-charts-yellow, #e5c07b); font-weight: 600; }
  details { margin-top: 6px; } summary { cursor: pointer; font-weight: 600; }
  ol li { margin: 6px 0; }
  .badge { display:inline-block; padding: 1px 8px; border-radius: 10px; font-size: 11px; border: 1px solid var(--vscode-panel-border, #444); margin-left: 6px; }
  .muted { opacity: .75; }
</style>
</head>
<body>
  <h1>A real browser for you AND your AI — right from VS Code</h1>
  <p><strong>Open Browser</strong> launches a real Chromium window (with your Chrome extensions, cookies that persist between sessions,
     and a live view in the side panel). You drive it like a normal browser — and your AI chat drives it through guarded tools.
     All control traffic stays on <code>127.0.0.1</code>.</p>

  <h2>1 · Open the browser <span id="browserBadge" class="badge">not open yet</span></h2>
  <div class="card">
    <button data-type="openBrowser" class="primary">🌐 Open Browser</button>
    <span class="muted">Standalone Sandbox Mode — nothing to install, no token, no external Chrome needed.</span>
    <p class="muted">Type a URL in the panel's address bar, click/scroll directly on the live view, or just use the browser window.
       Install your extensions in step 3.</p>
  </div>

  <h2>2 · Let your AI chat drive it (Kilo Code, Roo Code, Cline…) <span id="mcpBadge" class="badge">optional but recommended</span></h2>
  <div class="card">
    <button data-type="setupChatMcp" class="primary">🔌 Set up MCP for my AI chat</button>
    <span class="muted">Writes the server entry into Kilo Code's (and Roo/Cline's) MCP settings + this workspace's <code>.vscode/mcp.json</code>. No API key needed — your chat's own model does the driving.</span>
    <p class="muted">After this, reload VS Code, enable <code>ai-browser-control</code> in the chat's MCP panel, and say things like
       “search YouTube for khanpharsi and open the channel”. Every action is audited and can be paused.</p>
  </div>

  <h2>3 · Add your Chrome extensions <span class="badge">no developer account needed</span></h2>
  <div class="card">
    <button data-type="installExtension">🧩 Install an extension from the Chrome Web Store…</button>
    <p class="muted">Paste any store URL or extension ID (e.g. an ad blocker). It downloads and unpacks automatically and loads into
       the sandbox browser. Everything you install persists between sessions.</p>
  </div>

  <h2>4 · (Optional) Drive your everyday Chrome instead <span id="pairBadge" class="badge">Attach Mode</span></h2>
  <div class="card">
    <details>
      <summary>Use my existing Chrome profile, extensions and logins</summary>
      <ol>
        <li><button data-type="openCompanionFolder">Open companion folder</button> — or note the path: <code>${companionPath}</code></li>
        <li><button data-type="openChromeExtensions">Open chrome://extensions</button> → Developer mode → <em>Load unpacked</em> → select the <code>companion-extension</code> folder.</li>
        <li>Toolbar icon → <em>Settings &amp; pairing</em> → paste the token:
          <div><code class="token" id="tokenBox" title="click to reveal/hide">${tokenShort}</code>
          <button data-type="copyToken">Copy full token</button></div></li>
        <li>In the popup, click <em>“Allow access to all sites”</em>.</li>
      </ol>
      <p>Status: <span id="pairState" class="wait">waiting for the companion extension to connect…</span></p>
      <p class="muted">Then set <code>aiBrowserControl.mode</code> to <code>attach</code> (button below). Chrome will show its own
         “debugging” info bar whenever the AI uses pixel input — that's Chrome, by design.</p>
      <button data-type="setMode" data-mode="attach">Switch to Attach Mode</button>
      <button data-type="setMode" data-mode="sandbox">Switch back to Sandbox Mode</button>
    </details>
  </div>

  <p><button data-type="done" class="primary">Done — start browsing</button>
     <button data-type="openSettings">Open all settings</button></p>

  <script>
    const vscode = acquireVsCodeApi();
    document.querySelectorAll('button[data-type]').forEach(b => {
      b.addEventListener('click', () => vscode.postMessage({ type: b.dataset.type, mode: b.dataset.mode }));
    });
    const tokenBox = document.getElementById('tokenBox');
    let revealed = false;
    tokenBox.addEventListener('click', () => {
      revealed = !revealed;
      tokenBox.textContent = revealed ? '__FULL_TOKEN__' : '__TOKEN_SHORT__';
    });
    window.addEventListener('message', e => {
      const m = e.data;
      if (m.type !== 'status') return;
      const browser = document.getElementById('browserBadge');
      const pair = document.getElementById('pairBadge');
      const pairState = document.getElementById('pairState');
      if (m.state === 'connected' || m.state === 'browsing' || m.state === 'paused') {
        browser.textContent = 'open'; browser.className = 'badge ok';
      } else {
        browser.textContent = 'not open yet'; browser.className = 'badge';
      }
      if (m.companionConnected) {
        pair.textContent = 'companion connected'; pair.className = 'badge ok';
        pairState.textContent = 'companion connected ✓ — switch to Attach Mode below';
        pairState.className = 'ok';
      } else {
        pair.textContent = 'not connected'; pair.className = 'badge';
        pairState.textContent = 'waiting for the companion extension to connect…';
        pairState.className = 'wait';
      }
    });
    vscode.postMessage({ type: 'refresh' });
  </script>
</body>
</html>`.replaceAll('__FULL_TOKEN__', this.token).replaceAll('__TOKEN_SHORT__', tokenShort);
  }
}
