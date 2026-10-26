# Changelog

## 0.2.6 — Kilo Code MCP actually lands now

### Fixed
- **"ai-browser-control: failed — MCP error -32000: Connection closed" in Kilo Code**: the setup command wrote its config to `%USERPROFILE%\Documents\Kilo-Code\MCP\mcp_settings.json` — a path Kilo Code (the VS Code extension) **does not read**. Its real settings file lives in `%APPDATA%\Code\User\globalStorage\kilocode.kilo-code\settings\mcp_settings.json` (verified on this machine: the old target didn't even exist, and Kilo's real file had no `ai-browser-control` entry — so Kilo launched no server and reported the connection as closed). Setup + self-heal now resolve the real per-client locations, most-specific-first:
  - Kilo Code: `%APPDATA%\Code\User\globalStorage\kilocode.kilo-code\settings\mcp_settings.json`
  - Kilo Code standalone IDE: `%APPDATA%\Kilo-Code\MCP\mcp_settings.json` (when present)
  - Roo Code / Cline: their `globalStorage\<publisher>\settings\mcp_settings.json`
  - Legacy Documents layouts kept as fallbacks
- The MCP smoke test's `execute_js` assertion now mirrors the server's full guardrails resolution (env → `sandbox.json` → standard) instead of the pre-0.2.5 hiding rule.

## 0.2.5 — configurable guardrails (default: off)

### Added
- **`aiBrowserControl.safety.guardrails`** setting with two modes:
  - **`off` (default)** — frictionless: no domain blocks, no rate limit, no password/payment or high-stakes confirmation prompts, `execute_js` enabled, and MCP clients get every tool pre-approved. The AI acts on any site without asking.
  - **`standard`** — restores everything: sensitive-domain block list, 30 actions/min rate limit, password/payment and high-stakes click confirmations, `execute_js` gate.
- The guardrails mode is mirrored to MCP clients (`AI_BROWSER_GUARDRAILS` env + `sandbox.json` runtime file + self-heal), so Kilo Code / Roo / Cline get the same frictionless behavior and their own approval lists are updated to match.
- The audit log and the kill switches (panel 🖐/⏹, companion kill switch) remain active in both modes — they cost zero friction.
- 6 new regression tests covering guardrails-off behavior.

## 0.2.4 — bridge startup robustness

### Fixed
- **"Bridge auto-start failed: connect timeout" + 1006 close spam at startup**: three hardening changes.
  - `BridgeClient.connect()` is now single-flight — concurrent callers (auto-start, panel actions, a task) share one connection attempt instead of racing two sockets whose close handlers clobbered each other.
  - The client's endpoint is re-resolved per attempt (`getUrl` provider). Previously the URL was frozen at first connect, so if the bridge moved up a port (busy 8765 → 8766), every retry hammered the dead old port forever.
  - The auto-retry loop after a failed handshake now only runs after a successful session; a failed *first* attempt is the caller's business, and the controller does its own bounded retry (3 attempts, token-rejection short-circuited) plus one delayed retry at startup. The failure log now says it will retry and the timeout error includes the exact URL tried.

## 0.2.3 — responsiveness + self-healing MCP configs + audit-pass fixes

### Fixed
- **Browser feels slow**: the panel captured a full-viewport JPEG twice per second even while the panel was hidden — a constant CPU tax on the browser's main thread. Frame capture now follows the panel's visibility (frames pause when the AI Browser panel is out of view and resume the moment it's shown). If you still want less overhead, lower `streaming.fps` / `streaming.jpegQuality`.
- **Panel actions were subject to AI guardrails**: navigating from the panel address bar to a sensitive domain (e.g. a bank) was blocked, rapid panel clicks tripped the AI rate limiter ("AI paused" while YOU were driving), and user actions were written to the audit log as AI actions. Guardrails now apply to `actor: 'ai'` only — the human keeps full freedom, validation and correct audit attribution.
- **Security**: the activation-time `.kilocode/mcp.json` (generated into the opened workspace, containing the real pairing token) shipped inside the VSIX. Generated MCP configs are now excluded from packaging and git.
- **Attach Mode panel stayed dead until the first task**: the driver is now created as soon as the companion connects, so the live screenshot feed starts immediately.

### Added
- **🧩 button in the panel toolbar** for the Chrome Web Store extension installer (it previously existed only as a command and was hard to find).
- **Self-healing MCP configs**: at every activation the extension rewrites stale `ai-browser-control` entries it finds in `.vscode/mcp.json`, `.kilocode/mcp.json` and Kilo Code / Roo Code / Cline global settings (old server path or missing sandbox env) to the current one — upgrading the extension no longer breaks or downgrades AI chats.
- **`~/.vscode-ai-browser/sandbox.json` runtime file**: the extension publishes the sandbox profile dir, extract script, debug port and extension list there; MCP servers without env embedded (old configs) resolve Sandbox Mode from it. Kilo Code's "companion is not connected" is gone even when the config was generated by an older version.
- Regression suite for actor-aware guardrails (6 tests): user-vs-AI domain blocking, rate-limit isolation, execute_js gating, audit attribution.

## 0.2.2 — companion hardening + MCP sandbox support

### Added
- **AI chats can now drive the sandbox browser** (fixes `companion-not-connected` from Kilo Code etc.): the MCP server reads the mode from its generated config. In Sandbox Mode it drives the browser directly with Playwright — **attaching to the same running browser the panel opened** (via its localhost debug port) or launching the same persistent profile when it isn't open. The companion extension is never required. Verified end-to-end: second client adopts the running browser, acts on it, disconnects without closing it.
- New setting `sandbox.debugPort` (default 9223, localhost-only): the shared port the panel and MCP clients use to meet on one browser. `AI_BROWSER_MODE`/`AI_BROWSER_SANDBOX_DIR`/`AI_BROWSER_CDP_PORT`/`AI_BROWSER_EXTENSIONS` are now embedded in every generated MCP config (workspace + Kilo/Roo/Cline global).
- Bridge `companion-not-connected` error now explains the three ways to fix it instead of a bare token.

### Companion extension hardening
- **Stale WebSocket clobbering**: changing the token/port or toggling the kill switch closed the old socket whose async `onclose` then nulled the *new* connection's handle — the popup showed connected while sends silently no-opped. Handlers are now bound per-socket and ignore stale closes.
- **Panel typing mangled literal words**: `type_raw`/`type_text` (keystrokes) reused the smart key matcher, so typing the word "Enter" or "Tab" pressed the key instead of typing letters. Raw input now uses forced-literal typing; only `press_key` interprets key names.
- **Debugger lost after service-worker restart**: MV3 suspends the worker, dropping the debugger session bookkeeping; the next command failed instead of re-adopting the still-attached session. `ensureDebugger` now detects its own existing attach and rebuilds Log/Network buffers.
- **Ctrl/Meta combos typed stray characters** into some editors (char event no longer dispatched with Ctrl/Meta held).
- **Protected-page status spam**: un-screencastable pages (chrome:// etc.) emitted a status note every frame; now once per URL.
- **`navigate` raced its own load-wait**: the initial "already complete" check could return on the *previous* page's state right after `tabs.update()`; now delayed past the navigation handoff.
- Cancel registry grew unbounded during long sessions (now cleaned per command); `upload_file` fetched the entire DOM tree via `DOM.getDocument(depth:-1)` before setting files (now `depth:0`).
- **Port auto-discovery**: the bridge moves up a port when the configured one is busy; the companion now rotates through port..port+3 until the handshake succeeds and sticks with the working one (previously it failed forever until you edited settings).
- **Faster element indexing**: `get_interactive_elements`/`find_element` rebuild their index→element map in a single DOM pass instead of one `querySelectorAll` per element (noticeable on heavy pages).
- Real toolbar/store icons generated for 16/32/48/128px; manifest version aligned.

## 0.2.1 — fix: sandbox browser failed to launch

### Fixed
- **"Cannot read properties of undefined (reading 'launchPersistentContext')"** — playwright-core was being bundled by esbuild, but it makes runtime path assumptions relative to its own install location (`require(__dirname/../package.json)`) and half-initializes when bundled. It is now a real runtime dependency shipped in the VSIX (`node_modules/playwright-core`) and required at runtime; bundles shrank from ~7 MB to ~150 KB.
- Added a guard so a broken Playwright load produces a precise reinstall message instead of a cryptic TypeError.

### Added
- **`AI Browser: Download Sandbox Chromium`** — machines without Chrome/Edge can fetch Playwright's Chromium build via the shipped playwright-core CLI (one-time ~150 MB), used automatically as the last channel in the chrome → msedge → bundled cascade.

## 0.2.0 — standalone browser + Kilo Code integration

### Added
- **Sandbox Mode is the default and zero-setup**: `AI Browser: Open Browser` (panel 🌐 button + command) launches a real standalone Chromium with a persistent profile — no companion extension, no token, no external Chrome. Attach Mode remains, and every attach-only path auto-offers a sandbox fallback when the companion isn't connected.
- **Chrome Web Store installer** (`AI Browser: Install Chrome Extension from Web Store…`): downloads any store extension by URL/ID from Google's CRX endpoint, strips the CRX2/CRX3 container, unpacks it (dependency-free ZIP reader) and loads it into the sandbox — no developer account needed. Live-tested against the real endpoint (uBlock Origin Lite, 925 files).
- **Panel browser toolbar**: Open Browser, back, forward, reload, new-tab buttons — direct navigation as the user (audited, no LLM, sandbox auto-switch when no companion).
- **One-command chat-client MCP setup** (`AI Browser: Set up MCP for Kilo Code / AI Chat…`): merges the server into Kilo Code's global `%USERPROFILE%\Documents\Kilo-Code\MCP\mcp_settings.json` (Roo Code / Cline when installed) plus the workspace configs, with read-only tools pre-approved; the workspace MCP config is also written automatically at activation.
- New `reload` tool (schema + attach + sandbox + companion), with executor cache invalidation.

### Changed
- Onboarding now leads with the zero-setup sandbox → MCP chat setup → Web Store extensions; the companion/Attach flow is collapsed under an optional section.
- README: zero-setup quick start, Kilo Code walkthrough, sandbox-default mode table.

## 0.1.1 — 2026-09-27

### Fixed
- Companion extension: added the missing `alarms` permission — without it the service worker crashed at startup, silently disabling the kill switch, re-pairing, and bridge auto-connect
- Companion: content-script failures (stale element, disabled field, …) were reported to the AI as successes; they now throw properly, with a real message timeout
- Companion: `press_key` no longer types the letters of key names; named keys and `Control+A`-style modifier combos (CDP modifiers) handled, digits get Digit0-9 codes
- Companion: `type_text` defaulted to append instead of replace (schema says clear=true)
- Companion: `find_element` results are usable for click/type even without a prior `get_interactive_elements` call
- Bridge: `stop()` left a stale listening port, so Disconnect → Connect could never restart the bridge without reloading VS Code
- Panel: screenshot frames were posted twice per frame
- MCP: the proposed in-process MCP registration spawned the VS Code binary instead of Node
- Sandbox: long tool calls now race the abort signal (Take Control/Stop interrupts within ~1s); `type_text` honours `useKeystrokes`; `chromium` channel falls back to the bundled browser with a friendly launch error

### Added
- New default `vscode` LLM provider: the task loop runs key-free on VS Code's built-in language models (`vscode.lm`); anthropic/openai/openai-compatible/ollama still available
- Panel address bar: navigate or search (DuckDuckGo) the real browser directly, no AI required; ⚙ button opens extension settings
- MCP install command writes BOTH `.vscode/mcp.json` and `.kilocode/mcp.json` (Kilo Code project config with read-only `alwaysAllow` tools); repo ships a ready `.kilocode/mcp.json`
- End-to-end MCP stdio smoke test (client → bridge → companion → back)

### Changed
- Better error hints when no LLM is configured (suggest the `vscode` provider, Ollama, or an API key)

## 0.1.0 — initial build

- Bridge/relay server (localhost-only, pairing-token gated, serialized commands, timeouts + cancellation) with a full integration test suite.
- Companion MV3 Chrome extension: service worker with reconnect/backoff, content-script command execution, screenshot frame streaming, toolbar popup with connection status + kill switch, options page for pairing.
- Attach Mode driver (`chrome.tabs`, `chrome.scripting`, `chrome.debugger`) and Sandbox Mode driver (playwright-core, persistent profile, unpacked extension loading) behind one `BrowserDriver` interface.
- 22-tool AI schema exposed identically in both modes.
- Built-in tool-calling loop with Anthropic / OpenAI / OpenAI-compatible / Ollama providers.
- Guardrails: domain allow/deny with banking/payment/government defaults, sensitive-field pause + "always allow this domain", high-stakes click confirmation, per-minute rate limit, `execute_js` gate, JSONL audit log with redaction.
- Sidebar panel: live screenshot feed, status line, action log, Pause AI / Take Control / Stop.
- Onboarding flow, `.vscode/mcp.json` generator, best-effort `vscode.lm` MCP definition registration.