/**
 * Tool executor: the single choke point between the model (or MCP client) and
 * the browser. Validates arguments, applies every guardrail (domain lists,
 * sensitive-field pause, high-stakes click confirmations, rate limiting,
 * execute_js gate), dispatches to the active BrowserDriver, audits everything.
 */
import { AuditLogger } from '../audit';
import { Bus } from '../bus';
import { hostOf } from './guardrails';
import { ToolExecutionResult } from '../drivers/types';
import { BrowserDriver } from '../drivers/types';
import { TOOL_MAP, TOOL_DEFINITIONS } from './schema';
import { validateAgainstSchema } from './validate';
import { DomainPolicy, RateLimiter, RateLimitError, looksHighStakesClick } from './guardrails';
import { PermissionPort } from './permissions';

export interface ExecutorConfig {
  allowExecuteJs: boolean;
  /** 'off' = act without domain blocks, rate limits or confirmations */
  guardrailsMode: 'standard' | 'off';
}

export interface RunContext {
  /** cancels the in-flight action (Take Control / Stop) */
  signal: AbortSignal;
  actor: 'ai' | 'user';
}

export class ToolBlockedError extends Error {
  constructor(message: string, public code: string) {
    super(message);
    this.name = 'ToolBlockedError';
  }
}

export class ToolExecutor {
  constructor(
    private deps: {
      getDriver: () => BrowserDriver | null;
      audit: AuditLogger;
      policy: DomainPolicy;
      rateLimiter: RateLimiter;
      permissions: PermissionPort;
      bus: Bus;
      getConfig: () => ExecutorConfig;
    }
  ) {}

  /** Tool definitions, filtered by settings (execute_js hidden unless enabled). */
  definitionsForModel(): typeof TOOL_DEFINITIONS {
    const cfg = this.deps.getConfig();
    return TOOL_DEFINITIONS.filter((t) => t.name !== 'execute_js' || cfg.allowExecuteJs);
  }

  async run(tool: string, rawArgs: unknown, ctx: RunContext): Promise<ToolExecutionResult> {
    const started = Date.now();
    const driver = this.deps.getDriver();
    const bus = this.deps.bus;

    if (!driver || !driver.isActive()) {
      return this.finish(tool, rawArgs, started, { ok: false, error: 'No browser is connected. Connect in the AI Browser panel first.' }, 'error', ctx.actor);
    }

    const def = TOOL_MAP.get(tool);
    if (!def) {
      return this.finish(tool, rawArgs, started, { ok: false, error: `Unknown tool: ${tool}` }, 'error', ctx.actor);
    }

    const args = (typeof rawArgs === 'object' && rawArgs !== null ? rawArgs : {}) as Record<string, unknown>;
    const issues = validateAgainstSchema(args, def.inputSchema as Record<string, unknown>);
    if (issues.length > 0) {
      return this.finish(tool, args, started, { ok: false, error: `Invalid arguments: ${issues.map((i) => `${i.path} ${i.message}`).join('; ')}` }, 'error', ctx.actor);
    }

    if (ctx.signal.aborted) {
      return this.finish(tool, args, started, { ok: false, error: 'cancelled' }, 'stopped', ctx.actor);
    }

    try {
      // Guardrails protect against the AI, not against the human. Panel
      // actions (actor 'user') keep validation + audit but skip the policy,
      // the rate limit and confirmation prompts — it's the user's browser.
      const isUser = ctx.actor === 'user';
      const cfg = this.deps.getConfig();
      const guardrailsOff = cfg.guardrailsMode === 'off';

      // ---- guardrails (skippable) ----
      if (tool === 'execute_js' && !cfg.allowExecuteJs && !guardrailsOff) {
        throw new ToolBlockedError('execute_js is disabled by the user. Ask the user to enable "aiBrowserControl.safety.allowExecuteJs" if it is truly needed.', 'execute-js-disabled');
      }

      const currentUrl = isUser || guardrailsOff ? undefined : await safeCurrentUrl(driver);

      if (!isUser && !guardrailsOff && ['navigate', 'reload', 'download_file'].includes(tool)) {
        const target = String(args.url ?? '');
        const verdict = this.deps.policy.isBlocked(target);
        if (verdict.blocked) {
          throw new ToolBlockedError(`Blocked: ${verdict.reason}`, 'domain-blocked');
        }
      }

      if (!isUser && !guardrailsOff && tool === 'new_tab' && typeof args.url === 'string' && args.url) {
        const verdict = this.deps.policy.isBlocked(args.url);
        if (verdict.blocked) {
          throw new ToolBlockedError(`Blocked: ${verdict.reason}`, 'domain-blocked');
        }
      }

      // Action tools operate on whatever page is open — check it too.
      const actionTools = ['click', 'type_text', 'press_key', 'upload_file', 'execute_js', 'scroll', 'reload'];
      if (!isUser && !guardrailsOff && actionTools.includes(tool) && currentUrl) {
        const verdict = this.deps.policy.isBlocked(currentUrl);
        if (verdict.blocked) {
          throw new ToolBlockedError(`Blocked: the current page (${currentUrl}) is on the blocked list — ${verdict.reason}`, 'domain-blocked');
        }
      }

      if (!isUser && !guardrailsOff) {
        this.deps.rateLimiter.check();
      }

      // Sensitive-field / high-stakes confirmations (AI only — the human
      // clicking in the panel IS the confirmation).
      if (!isUser && !guardrailsOff && tool === 'type_text') {
        await this.confirmSensitiveField(driver, args, currentUrl, ctx);
      }
      if (!isUser && !guardrailsOff && tool === 'click') {
        await this.confirmHighStakesClick(driver, args, currentUrl, ctx);
      }
      if (tool === 'request_permission') {
        if (guardrailsOff) {
          // Nothing will prompt the user anyway — grant it.
          return this.finish(tool, args, started, { ok: true, data: { granted: true, decision: 'allow', note: 'guardrails are off' } }, 'ok', ctx.actor);
        }
        const decision = await this.deps.permissions.confirm({
          reason: String(args.reason ?? 'the AI requested permission'),
          domain: hostOf(currentUrl ?? '') || 'unknown',
          kind: 'explicit',
          url: currentUrl,
        });
        return this.finish(tool, args, started, { ok: true, data: { granted: decision !== 'deny', decision } }, decision === 'deny' ? 'denied' : 'ok', ctx.actor);
      }
      if (tool === 'request_permission') {
        const decision = await this.deps.permissions.confirm({
          reason: String(args.reason ?? 'the AI requested permission'),
          domain: hostOf(currentUrl ?? '') || 'unknown',
          kind: 'explicit',
          url: currentUrl,
        });
        return this.finish(tool, args, started, { ok: true, data: { granted: decision !== 'deny', decision } }, decision === 'deny' ? 'denied' : 'ok', ctx.actor);
      }

      // ---- dispatch ----
      if (!isUser && !guardrailsOff) {
        this.deps.rateLimiter.record();
      }
      if (!isUser) {
        bus.setStatus({ state: 'browsing', detail: `Running ${tool}…` });
      }

      const result = await driver.execute(tool, args, ctx.signal);

      if (tool === 'get_interactive_elements' && result.ok) {
        // nothing to do — the driver maintains its own element cache
      }
      if (['navigate', 'reload', 'go_back', 'go_forward', 'new_tab', 'switch_tab', 'close_tab'].includes(tool) && result.ok) {
        driver.invalidateCache();
      }

      return this.finish(tool, args, started, result, result.ok ? 'ok' : 'error', ctx.actor);
    } catch (e) {
      if (e instanceof RateLimitError) {
        bus.setStatus({ state: 'paused', detail: 'Rate limit reached — AI paused.' });
        bus.log({ kind: 'warn', text: 'Rate limit hit; AI paused.' });
        return this.finish(tool, args, started, { ok: false, error: e.message }, 'rate-limited', ctx.actor);
      }
      if (e instanceof ToolBlockedError) {
        return this.finish(tool, args, started, { ok: false, error: e.message }, 'blocked', ctx.actor);
      }
      const msg = e instanceof Error ? e.message : String(e);
      if (msg === 'cancelled' || ctx.signal.aborted) {
        return this.finish(tool, args, started, { ok: false, error: 'cancelled' }, 'stopped', ctx.actor);
      }
      return this.finish(tool, args, started, { ok: false, error: msg }, 'error', ctx.actor);
    }
  }

  private async confirmSensitiveField(driver: BrowserDriver, args: Record<string, unknown>, currentUrl: string | undefined, ctx: RunContext): Promise<void> {
    const cached = typeof args.element === 'number' ? driver.getCachedElement(args.element) : undefined;
    let kind: 'password' | 'payment' | undefined = cached?.sensitive ? cached.sensitiveKind ?? 'password' : undefined;
    if (!kind) {
      const info = await driver.inspectTarget(
        { element: args.element as number | undefined, selector: args.selector as string | undefined },
        currentUrl ?? ''
      );
      if (info?.sensitive) {
        kind = info.sensitiveKind ?? 'password';
      }
    }
    if (!kind) {
      return;
    }
    const domain = hostOf(currentUrl ?? '') || 'unknown';
    if (this.deps.policy.isSensitivePreApproved(currentUrl ?? '')) {
      return;
    }
    await this.ask({
      reason: `The AI wants to type into a ${kind === 'password' ? 'PASSWORD' : 'PAYMENT CARD'} field on ${domain}. Allow it?`,
      domain,
      kind: 'sensitive-field',
      url: currentUrl,
      ctx,
    });
  }

  private async confirmHighStakesClick(driver: BrowserDriver, args: Record<string, unknown>, currentUrl: string | undefined, ctx: RunContext): Promise<void> {
    const cached = typeof args.element === 'number' ? driver.getCachedElement(args.element) : undefined;
    let candidate: { text?: string; ariaLabel?: string } | null = cached ? { text: cached.text, ariaLabel: cached.ariaLabel } : null;
    if (!candidate && (args.selector || args.element !== undefined)) {
      const info = await driver.inspectTarget(
        { element: args.element as number | undefined, selector: args.selector as string | undefined },
        currentUrl ?? ''
      );
      candidate = info ? { text: info.text, ariaLabel: undefined } : null;
    }
    if (!looksHighStakesClick(candidate)) {
      return;
    }
    const domain = hostOf(currentUrl ?? '') || 'unknown';
    if (this.deps.policy.isSensitivePreApproved(currentUrl ?? '')) {
      return;
    }
    await this.ask({
      reason: `The AI wants to click "${candidate?.text ?? candidate?.ariaLabel ?? 'a button'}" on ${domain}, which looks like a payment/account-changing action. Allow it?`,
      domain,
      kind: 'high-stakes-click',
      url: currentUrl,
      ctx,
    });
  }

  private async ask(req: { reason: string; domain: string; kind: 'sensitive-field' | 'high-stakes-click'; url?: string } & { ctx: RunContext }): Promise<void> {
    const bus = this.deps.bus;
    bus.setStatus({ state: 'paused', detail: req.reason });
    bus.log({ kind: 'warn', text: 'Waiting for your confirmation', detail: req.reason });
    let decision: 'allow' | 'always' | 'deny' = 'deny';
    try {
      decision = await this.deps.permissions.confirm({
        reason: req.reason,
        domain: req.domain,
        kind: req.kind,
        url: req.url,
      });
    } finally {
      if (!req.ctx.signal.aborted) {
        bus.setStatus({ state: 'browsing', detail: undefined });
      }
    }
    if (decision === 'deny') {
      throw new ToolBlockedError(`The user denied: ${req.reason}`, 'user-denied');
    }
    // 'always' is persisted by the VS Code permission port itself.
  }

  private finish(
    tool: string,
    args: unknown,
    started: number,
    result: ToolExecutionResult,
    outcome: 'ok' | 'error' | 'blocked' | 'denied' | 'stopped' | 'rate-limited',
    actor: 'ai' | 'user' = 'ai'
  ): ToolExecutionResult {
    this.deps.audit.log({
      actor,
      tool,
      params: args,
      url: result.url,
      ok: result.ok,
      error: result.error,
      durationMs: Date.now() - started,
      flags: outcome === 'ok' ? undefined : [outcome],
    });
    const short = result.ok ? 'ok' : `FAILED: ${result.error}`;
    this.deps.bus.log({
      kind: result.ok ? 'tool' : 'error',
      text: `${tool} → ${short}`,
      detail: summarizeArgs(tool, args),
    });
    if (result.error === 'cancelled') {
      result.error = 'Action cancelled by the user (Take Control).';
    }
    return result;
  }
}

async function safeCurrentUrl(driver: BrowserDriver): Promise<string | undefined> {
  try {
    return await driver.currentUrl();
  } catch {
    return undefined;
  }
}

function summarizeArgs(tool: string, args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') {
    return undefined;
  }
  const parts: string[] = [];
  const a = args as Record<string, unknown>;
  if (a.url) {
    parts.push(`url=${a.url}`);
  }
  if (a.selector) {
    parts.push(`selector=${a.selector}`);
  }
  if (typeof a.element === 'number') {
    parts.push(`element=#${a.element}`);
  }
  if (typeof a.text === 'string') {
    parts.push(`text=<${a.text.length} chars>`);
  }
  if (a.key) {
    parts.push(`key=${a.key}`);
  }
  if (a.direction) {
    parts.push(`direction=${a.direction}`);
  }
  if (typeof a.code === 'string') {
    parts.push(`code=<${a.code.length} chars>`);
  }
  if (a.reason) {
    parts.push(`reason=${String(a.reason).slice(0, 80)}`);
  }
  if (a.description) {
    parts.push(`description=${String(a.description).slice(0, 80)}`);
  }
  return parts.join(' ') || undefined;
}
