# Companion Chrome extension — install & use

The companion extension is what lets the AI drive **your real Chrome** — the one with your ad blocker, password manager, themes and logged-in sessions. It runs as a normal Manifest V3 extension and talks **only** to `ws://127.0.0.1:<bridgePort>` with your pairing token. It has no server, no analytics, no remote code.

## Install (Load unpacked)

Until the extension is published to the Chrome Web Store:

1. Locate the `companion-extension` folder:
   - From VS Code: run **`AI Browser: Open Companion Extension Folder`** (the Setup Guide has a button for this), or
   - Manually: the folder ships inside the extension install, e.g.
     `%USERPROFILE%\.vscode\extensions\<publisher>.ai-browser-control-<version>\companion-extension` (Windows),
     `~/.vscode/extensions/<publisher>.ai-browser-control-<version>/companion-extension` (macOS/Linux).
2. Open **`chrome://extensions`** (Edge: `edge://extensions`).
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the `companion-extension` folder.
5. (Recommended) Pin the new **AI Browser Companion** icon to the toolbar.

## Pair with VS Code

1. In VS Code, open **AI Browser: Show Setup Guide** and copy the pairing token.
2. Click the companion's toolbar icon → **Settings & pairing** (or right-click → Options).
3. Paste the token, confirm the port matches `aiBrowserControl.bridgePort`, click **Save & connect**.
4. The popup status should turn green: **Connected to VS Code bridge**.

Reset the token anytime via **`AI Browser: Reset Pairing Token`** (then paste the new one in options).

## Grant site access

Chrome only lets an extension act on sites you approved:

- In the popup, click **“Allow access to all sites”** — the practical choice for Attach Mode. Chrome will show the usual warning; you can revoke it anytime in `chrome://extensions` → Details → Site access.
- Or grant per-site: visit a site, open the popup, use Chrome's per-site site-access UI.
- Even with access granted, Chrome **never** allows scripting on `chrome://`, the Web Store, and similar protected pages — the AI will see a clear error there.

## What the popup and options pages control

| Control | Where | Effect |
| --- | --- | --- |
| Connection status (green/yellow/red) | popup | Live bridge state |
| **⛔ Disconnect AI (kill switch)** | popup | Instantly closes the bridge socket and keeps it closed until you re-enable it |
| Allow access to all sites | popup/options | Requests `<all_urls>` (user gesture required, so it lives in the popup) |
| Live screenshot stream toggle | popup | Turns the frame feed to VS Code on/off |
| Bridge port, pairing token, FPS | options | Re-handshakes on change |
| Diagnostics | options | Last error message from the bridge |

## Chrome debugger info bar

When the AI uses pixel-level clicks/keys, keystroke typing, file uploads, `execute_js`, or console/network capture, the companion attaches `chrome.debugger` to the tab. **Chrome will show a persistent "AI Browser Companion started debugging this browser" info bar.** This is a Chrome security feature no extension can suppress — by design, you always know when the debugger is attached.

## Publishing to the Chrome Web Store (later)

The folder is publishable as-is:

- `manifest.json` uses only `permissions` the store reviews normally (`tabs`, `scripting`, `activeTab`, `debugger`, `storage`, `downloads`, `webNavigation`, `alarms`) with `optional_host_permissions: ["<all_urls>"]`.
- Zip the *contents* of `companion-extension/` (not the folder itself) and upload it in the [developer dashboard](https://chrome.google.com/webstore/devconsole).
- Review will ask about `debugger` + broad host use: point to this doc and the kill switch; the extension never sends data anywhere except localhost.
