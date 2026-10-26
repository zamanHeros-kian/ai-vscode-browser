/**
 * The sidebar webview view: live screenshot feed, status, action log and the
 * Pause AI / Take Control / Stop controls. All state arrives via bus events;
 * user actions are posted back to the extension host.
 */
import * as vscode from 'vscode';
import { Bus } from '../bus';

export interface PanelMessage {
  type: string;
  task?: string;
}

export class BrowserPanel implements vscode.WebviewViewProvider {
  public static readonly VIEW_ID = 'aiBrowserControl.webview';
  private view: vscode.WebviewView | null = null;
  private disposables: vscode.Disposable[] = [];
  /** Set by the extension host; drives the screenshot-streaming gate. */
  public onVisibilityChanged: ((visible: boolean) => void) | null = null;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly bus: Bus,
    private readonly onMessage: (msg: PanelMessage) => void
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [this.context.extensionUri] };
    view.webview.html = this.html(view.webview);

    const post = (msg: unknown) => {
      if (this.view) {
        void this.view.webview.postMessage(msg);
      }
    };

    this.disposables.push(
      view.webview.onDidReceiveMessage((msg: PanelMessage) => this.onMessage(msg)),
      // Capturing frames for a hidden panel burns CPU and slows the browser —
      // the driver's streaming gate follows the panel's visibility.
      view.onDidChangeVisibility(() => this.onVisibilityChanged?.(view.visible)),
      this.bus.on('status', (status) => post({ type: 'status', status })),
      this.bus.on('frame', (frame) => post({ type: 'frame', jpeg: frame.jpeg, url: frame.url, title: frame.title })),
      this.bus.on('log', (entry) => post({ type: 'log', entry })),
      view.onDidDispose(() => {
        for (const d of this.disposables.splice(0)) {
          d.dispose();
        }
        this.view = null;
        this.onVisibilityChanged?.(false);
      })
    );

    // initial state
    post({ type: 'status', status: this.bus.status });
    for (const entry of this.bus.recentLogs(80)) {
      post({ type: 'log', entry });
    }
  }

  reveal(): void {
    void vscode.commands.executeCommand(`${BrowserPanel.VIEW_ID}.focus`);
  }

  private html(webview: vscode.Webview): string {
    const js = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'panel.js'));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'panel.css'));
    const nonce = Array.from({ length: 16 }, () => Math.random().toString(36).slice(2)).join('');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${css}">
</head>
<body>
  <div class="statusrow">
    <span id="stateDot" class="dot"></span>
    <span id="stateText">Idle</span>
    <span id="modeBadge" class="badge"></span>
  </div>
  <div id="detail" class="detail"></div>

  <div class="browserrow">
    <button id="openBrowser" class="primary" title="Open / focus the real browser window">🌐 Browser</button>
    <button id="back" title="Back">◀</button>
    <button id="forward" title="Forward">▶</button>
    <button id="reload" title="Reload">⟳</button>
    <button id="newTab" title="New tab">＋</button>
    <button id="extensions" title="Install a Chrome extension from the Web Store">🧩</button>
  </div>

  <div class="framebox" tabindex="0">
    <img id="frame" alt="Browser screenshot feed — no frames yet" />
    <div id="frameEmpty" class="frameEmpty">No video yet — connect the bridge and open a page.</div>
  </div>
  <div id="pageMeta" class="pagemeta"></div>
  <div id="frameHint" class="hintline hidden">Click the view above to control the browser — click, scroll, type.</div>

  <div class="addressrow">
    <input id="address" type="text" placeholder="Type a URL or search… (drives the real browser, no AI needed)" />
    <button id="go" title="Navigate">➤</button>
    <button id="settings" title="Extension settings">⚙</button>
  </div>

  <div class="runrow">
    <input id="task" type="text" placeholder="Ask the AI to do something in the browser… (needs an LLM provider)" />
    <button id="run" title="Run task">▶</button>
  </div>

  <div class="controls">
    <button id="pause" class="warn">⏸ Pause AI</button>
    <button id="takeControl" class="warn">🖐 Take Control</button>
    <button id="stop" class="danger">⏹ Stop</button>
  </div>

  <div class="loghead">Action log</div>
  <div id="log" class="log" aria-live="polite"></div>

  <script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}
