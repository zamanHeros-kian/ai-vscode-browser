# AI Browser Control for VS Code

Give an AI assistant **eyes and hands on a real web browser** — from inside VS Code, including your **own installed Chrome extensions** (ad blockers, password managers, Grammarly, MetaMask…), your cookies and your logged-in sessions. Or, for risky work, an isolated Playwright "sandbox" Chromium instead.

```
AI model (tool-calling loop)
   │
VS Code extension (TypeScript, extension host + webview panel)
   │  local WebSocket, 127.0.0.1 only, paired with a one-time token
   ▼
Bridge/relay server (in-process, Node + `ws`)
   │
   ├── Attach Mode  → Companion Chrome extension (MV3 service worker) → your real Chrome tabs
   └── Sandbox Mode → Playwright driver → isolated persistent Chromium profile
```

Both modes implement the same internal `BrowserDriver` interface, so the AI-facing tool layer never knows which one is active.

## What it does

- **Sandbox Mode (default)** — VS Code launches its own real, headed Chromium (`AI Browser: Open Browser`) with a persistent profile (logins/cookies survive between sessions). You drive it like a normal browser; the AI drives it through the same tools. No companion extension, no token, no external Chrome required.
- **Chrome extensions, no developer account** — `AI Browser: Install Chrome Extension from Web Store…` downloads any store extension by URL or ID, unpacks it and loads it into the sandbox (`--load-extension`). Installs persist between sessions; unpacked folders work too.
- **Attach Mode (optional)** — a companion Manifest V3 extension runs inside your normal, already-open Chrome and executes commands there. Real extensions, real sessions, zero re-auth. When pixel-level input or console/network capture is used, Chrome attaches the debugger and shows its standard "…is debugging your browser" info bar — that's a Chrome security feature, surfaced, not hidden.
- **Live view + direct control** — the sidebar panel streams a screenshot feed of the target tab with the current URL/title, a working address bar, back/forward/reload/new-tab buttons, and an interactive feed: click, scroll and type on the live view and it drives the real browser window (no AI involved). A timestamped log shows every tool call and result.
- **Control** — big **Pause AI / Take Control / Stop** buttons. Take Control cancels any in-flight command and hands input back to the human within about a second.
- **Guardrails** — domain allow/deny lists with banking/payment/government domains blocked by default, auto-pause before typing into password/payment fields, confirmation before high-stakes clicks, a per-minute rate limit that catches runaway loops, and a full on-disk audit log.
- **MCP** — the same tool set is exposed as an MCP server, so Kilo Code (or any MCP-capable chat client) can drive the browser with **no API key** — one command wires it up.

The built-in task loop can also run key-free via the `vscode` LLM provider (VS Code's built-in models) or local Ollama.

## The tool set (identical in both modes)

`navigate` · `reload` · `click` · `type_text` · `press_key` · `scroll` · `screenshot` · `get_page_text` · `get_interactive_elements` · `find_element` · `wait_for` · `go_back` / `go_forward` · `new_tab` / `switch_tab` / `close_tab` / `list_tabs` · `download_file` · `upload_file` · `get_console_logs` · `get_network_log` · `execute_js` *(high-risk, off by default)* · `request_permission`

## Quick start (zero setup)

1. **Install the extension** (see *Packaging* below) and open VS Code. The Setup Guide opens on first run (`AI Browser: Show Setup Guide` reopens it).
2. **Open Browser** — click the 🌐 button in the AI Browser panel (or run `AI Browser: Open Browser`). A real Chromium window opens with a synced live view in the panel. Type URLs in the address bar, click/scroll on the live view, or use the window directly.
3. **Add your Chrome extensions** — `AI Browser: Install Chrome Extension from Web Store…` → paste a store URL or extension ID (e.g. an ad blocker). No developer account needed; installs persist between sessions.
4. **Let your AI chat drive it** — `AI Browser: Set up MCP for Kilo Code / AI Chat…` → confirm → reload. Then enable `ai-browser-control` in your chat's MCP panel and just ask it to browse. No API key needed.
5. (Optional) Use your everyday Chrome instead: switch `aiBrowserControl.mode` to `attach` and follow step 4 of the Setup Guide (load the companion extension, paste the token, grant site access).

All control traffic stays on `127.0.0.1`. See [docs/SECURITY.md](docs/SECURITY.md) for the threat model.

## Architecture in this repo

```
src/
  extension.ts            activation, commands, task controller
  bridge/protocol.ts      { id, type, payload } envelope spec (shared with the companion)
  bridge/server.ts        localhost-only WS relay: pairing, serialization, timeouts, cancel
  bridge/client.ts        WS client (used by the extension host and the MCP server)
  drivers/types.ts        BrowserDriver interface
  drivers/attachDriver.ts Attach Mode via the companion extension
  drivers/sandboxDriver.ts Sandbox Mode via playwright-core (lazy-loaded, separate bundle)
  tools/schema.ts         the AI tool schema
  tools/executor.ts       validation + guardrails + audit + dispatch (single choke point)
  tools/guardrails.ts     domain policy, rate limiter, high-stakes click heuristics
  llm/                    providers (anthropic / openai / openai-compatible / ollama) + loop
  ui/                     sidebar webview panel + onboarding
  mcp/                    stdio MCP server (dist/mcp/mcpServer.js) + registration
companion-extension/      MV3 extension: background service worker, content scripts, popup, options
media/                    panel UI assets + activity bar icon
```

## Configuration (settings prefix `aiBrowserControl`)

| Setting | Default | Purpose |
| --- | --- | --- |
| `mode` | `attach` | `attach` (your real Chrome) or `sandbox` (isolated Playwright Chromium) |
| `bridgePort` | `8765` | Port for the localhost-only bridge |
| `bridge.autoStart` | `true` | Start the bridge when VS Code starts |
| `domains.allowed` / `domains.blocked` | `[]` | Extra allow/deny entries (`example.com`, `*.example.com`) |
| `domains.alwaysAllowSensitive` | `[]` | Domains where you chose "always allow" for sensitive actions |
| `llm.provider` | `vscode` | `vscode` (default), `anthropic`, `openai`, `openai-compatible`, `ollama` |
| `llm.model` / `llm.baseUrl` / `llm.maxSteps` | — | Model name, gateway URL, per-task step budget |
| `sandbox.extensionPaths` | `[]` | Unpacked extension folders loaded into the sandbox |
| `sandbox.chromeChannel` / `executablePath` / `extraArgs` | `chrome` | Which browser to launch; extra args (e.g. `--window-position=0,0` to dock beside VS Code) |
| `streaming.fps` / `streaming.jpegQuality` | `2` / `60` | Screenshot feed rate (0 = off) and quality |
| `safety.rateLimitPerMinute` | `30` | Actions per rolling minute before auto-pause |
| `safety.allowExecuteJs` | `false` | **HIGH RISK** — enables the `execute_js` tool |
| `audit.retentionDays` | `30` | Audit log retention |

The LLM API key is stored in VS Code's secret storage (`AI Browser: Set LLM API Key…`), never in settings.json.

## Commands

`AI Browser: Connect / Disconnect Bridge` · `Run Task…` · `Pause AI` · `Resume AI` · `Take Control` · `Stop AI` · `New Sandbox Profile` · `Reset Pairing Token` · `Set LLM API Key…` · `Show Setup Guide` · `Install .vscode/mcp.json for this Workspace` · `Open Audit Log` · `Open Companion Extension Folder`

## MCP integration

Two paths, both shipping:

1. **Preview API (Insiders/nightlies):** the extension registers an MCP server definition provider via `vscode.lm.registerMcpServerDefinitionProvider` when available. This API is still proposed, so registration is feature-detected and non-fatal.
2. **Fallback (all versions):** run `AI Browser: Install .vscode/mcp.json for this Workspace`. It writes a stdio MCP server entry pointing at the bundled `dist/mcp/mcpServer.js` with the bridge URL and pairing token. Any MCP client then gets the full guarded tool set.

Over MCP, interactive confirmations (password fields, high-stakes clicks, `request_permission`) are **auto-denied** — approve sensitive actions in the VS Code panel instead.

### Use from Kilo Code (or any MCP client)

1. Keep the AI Browser Control extension running so the bridge is up (it auto-starts with VS Code; see the **AI Browser** panel in the activity bar).
2. Run **`AI Browser: Set up MCP for Kilo Code / AI Chat…`** — it writes the server entry into `%USERPROFILE%\Documents\Kilo-Code\MCP\mcp_settings.json` (created if missing; Roo Code / Cline when installed) and into the workspace's `.vscode/mcp.json` + `.kilocode/mcp.json`, with the bridge URL and pairing token embedded. (`AI Browser: Install .vscode/mcp.json for this Workspace` does the workspace-only variant.)
3. Reload VS Code, open Kilo Code's **MCP Servers** panel and enable **`ai-browser-control`** (read-only tools like navigate/screenshot/page text are pre-approved via `alwaysAllow`; click/type ask you first).
4. Then just ask, e.g. *"use the ai-browser-control navigate tool to open example.com and summarize the page"* — the model gets the full guarded tool set: `navigate`, `click`, `type_text`, `screenshot`, `get_page_text`, `get_interactive_elements`, tabs, downloads, console/network logs, and more.

Notes: interactive confirmations (password/payment fields, high-stakes clicks, `request_permission`) are **auto-denied over MCP** by design — approve sensitive actions in the VS Code AI Browser panel instead. Every MCP action passes through the same domain guardrails, rate limiter and on-disk audit log (`AI Browser: Open Audit Log`). In Attach Mode, the companion Chrome extension must be connected (green status in its toolbar popup).

## Development

```bash
npm install
npm run compile        # esbuild: dist/extension.js, dist/drivers/sandboxDriver.js, dist/mcp/mcpServer.js, tests
npm test               # typecheck + node:test suite (protocol, bridge e2e, guardrails, rate limiter, validator)
npm run watch          # incremental build
```

Press **F5** to run the extension in a clean VS Code window (uses `.vscode/launch.json`). The companion extension needs no build step — edit the files in `companion-extension/` and hit reload on `chrome://extensions`.

## Packaging & distribution

- **VS Code side:** set `publisher` in `package.json`, then `npx vsce package` (produce `.vsix`) / `npx vsce publish`.
- **Companion extension:** ships as a folder inside the VSIX; until it clears Chrome Web Store review, zip `companion-extension/` and have users "Load unpacked" ([docs/COMPANION_EXTENSION.md](docs/COMPANION_EXTENSION.md)).
- Cross-platform note for Sandbox Mode: Playwright's `channel: 'chrome'` finds the installed browser on Windows/macOS/Linux; for exotic setups set `sandbox.executablePath` explicitly.

## Known limitations (by design, not bugs)

- A live, extension-capable browser cannot render inside a VS Code webview (sandboxed iframes) — hence the OS window + synced feed architecture. The Sandbox window **is** the real browser; the panel is its control surface.
- Sandbox Mode loads extensions via the Web Store's CRX download endpoint (no developer account, no store UI needed). A handful of store listings block direct CRX download — for those, grab the CRX manually or use an unpacked folder via `sandbox.extensionPaths`.
- `chrome://`, Web Store and other protected pages can't be scripted or screencast — Chrome blocks it for any extension.
- Attach Mode `upload_file` uses the Chrome debugger protocol to set file inputs; the file must exist on the same machine as Chrome.
- Take Control/Stop guarantees handback within ~a second, but a click that was already dispatched cannot be un-clicked.
- VS Code never repositions your already-running Chrome; use `sandbox.extraArgs` (e.g. `--window-position`) to dock the Sandbox Mode window beside VS Code.

## License

MIT
