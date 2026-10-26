# Security model

This extension hands an AI model control over a real browser — including one that shares your cookies, logins and payment methods. The following controls are structural, not opt-in.

## Network surface

- The bridge WebSocket server binds **`127.0.0.1` only**. Non-loopback TCP peers are refused before the handshake even completes.
- Every socket must send a **pairing token** as its first message. It is compared with `crypto.timingSafeEqual`; failures close with code 4401.
- The token is generated once (24 bytes from `crypto.randomBytes`), shown once in the Setup Guide, stored in VS Code secret state and mirrored to `~/.vscode-ai-browser/token` (mode `0600`) so the out-of-process MCP server can authenticate. **`AI Browser: Reset Pairing Token`** invalidates the old one immediately.
- Role slots: exactly one `companion`, one `vscode`, at most four `mcp` clients. Extra connections of an occupied role are refused (4409).
- No component makes outbound network calls except the LLM provider you configured (API key required) and the browser itself doing what it's told.

## Guardrails (enforced in the executor — the single choke point)

> **Note:** guardrails can be disabled entirely via `aiBrowserControl.safety.guardrails: "off"` (the default as of 0.2.5, for a frictionless experience). When off: no domain blocks, no rate limit, no confirmation prompts, `execute_js` enabled, and MCP clients get all tools pre-approved. The audit log and the kill switches remain active in every mode. Switch to `"standard"` to restore everything below.

| Control | Behavior when guardrails are `standard` |
| --- | --- |
| Domain policy | Every `navigate`/`download_file`/`new_tab` URL is checked; action tools are checked against the **current page** URL too. A curated default list blocks banking, payments/wallets and government domains. User allow-list entries override the defaults; a user block list is enforced on top. |
| Sensitive fields | Before `type_text` targets a password or payment-card field (detected via `type=password`, `autocomplete=cc-*`, or field-name heuristics), the AI auto-pauses and asks you: **Allow once / Always allow for this domain / Deny**. Denials are returned to the model as errors it must adapt to. |
| High-stakes clicks | Buttons whose text matches payment/deletion/checkout patterns (pay, checkout, place order, delete, transfer…) require the same confirmation. |
| Rate limit | Actions per rolling minute are capped (`safety.rateLimitPerMinute`, default 30). Exceeding it pauses the AI and reports a rate-limit error — the runaway-loop guard. |
| `execute_js` | Hidden from the model and rejected at the executor unless `safety.allowExecuteJs` is enabled by you. |
| `request_permission` | The model can explicitly ask; you decide. |
| Argument validation | Every tool call is validated against the tool's JSON schema before it reaches a driver. |

## Kill switches & handback

- **Take Control / Stop** (panel buttons and commands) abort the in-flight command: the extension aborts its request, the bridge drops queued commands and forwards `cancel`, and the companion checks the cancel flag at every await boundary. Handback is designed for **≤ 1 second**; anything already dispatched (a click that landed) cannot be un-discharged.
- **Pause AI** suspends the loop between model steps/tool calls; **Resume** continues the same task.
- The companion popup has an **independent kill switch** that closes the WebSocket and refuses to reconnect until you re-enable it — even if the VS Code side is compromised or misbehaving.

## Visibility

- Chrome shows its own indicators: the extension's toolbar state and (when the debugger attaches for pixel input, keystrokes, uploads, console/network capture or `execute_js`) the non-suppressible **"started debugging this browser"** info bar.
- The VS Code panel always shows the state line (AI is browsing / waiting for you / paused / you are in control) and a timestamped log of every tool call with its result.
- **Audit log**: one JSON line per action at `~/.vscode-ai-browser/logs/audit-YYYYMMDD.jsonl` — timestamp, tool, redacted params (typed text and JS code are stored as lengths only), URL, outcome and duration. Retention is configurable (`audit.retentionDays`). `AI Browser: Open Audit Log` opens today's file.

## MCP specifics

MCP clients get the same tool set through the same executor — but there is no interactive UI on that side, so **confirmations are auto-denied over MCP**. Sensitive actions therefore fail closed unless you pre-approved the domain ("Always allow for this domain" in the VS Code panel) or act from the panel.

## Trust boundaries summary

| Component | Trust level | Notes |
| --- | --- | --- |
| Bridge server | Trusted local relay | Token-gated, loopback-only |
| VS Code extension | Trusted (it *is* the operator's UI) | Holds secrets, shows prompts |
| Companion extension | Semi-trusted | Executes commands in your Chrome; kill switch + Chrome's own indicators constrain it |
| LLM model | **Untrusted** | Every action passes guardrails; block lists and confirmations are not model-controllable |
| Web pages | **Hostile** | Content scripts exchange data only over `chrome.runtime` messages; page scripts cannot reach the bridge |

## Reporting

If you find a vulnerability in this project, open a private security advisory rather than a public issue.
