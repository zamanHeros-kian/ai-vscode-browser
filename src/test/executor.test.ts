/**
 * Regression tests for actor-aware guardrails: the human acting through the
 * panel must NOT be subject to the AI's domain policy or rate limit, and the
 * audit log must attribute actions to the right actor.
 */
import { describe, it } from 'node:test';
import * as assert from 'assert';
import { ToolExecutor } from '../tools/executor';
import { DomainPolicy, RateLimiter } from '../tools/guardrails';
import { AuditLogger } from '../audit';
import { Bus } from '../bus';
import { BrowserDriver } from '../drivers/types';
import { PermissionPort } from '../tools/permissions';

const TOKEN = 'executor-test-token-0123456789';

function makeExecutor(opts: { rateLimit?: number; allowExecuteJs?: boolean; guardrails?: 'standard' | 'off'; sensitiveTargets?: boolean } = {}) {
  let executeCalls = 0;
  let confirmCalls = 0;
  const driver = {
    mode: 'sandbox',
    isActive: () => true,
    start: async () => undefined,
    stop: async () => undefined,
    focus: async () => undefined,
    execute: async () => {
      executeCalls++;
      return { ok: true, data: { done: true }, url: 'https://example.com/' };
    },
    inspectTarget: async () => (opts.sensitiveTargets ? { tag: 'input', sensitive: true, sensitiveKind: 'password' as const } : null),
    currentUrl: async () => 'https://example.com/',
    getCachedElement: () => undefined,
    invalidateCache: () => undefined,
    onEvent: () => ({ dispose: () => undefined }),
  } as unknown as BrowserDriver;

  const audit = new AuditLogger(1);
  const logged: Array<Record<string, unknown>> = [];
  // Capture instead of writing to the user's real log dir.
  (audit as unknown as { log: (e: Record<string, unknown>) => void }).log = (e) => logged.push(e);

  const permissions: PermissionPort = {
    confirm: async () => {
      confirmCalls++;
      return 'deny';
    },
  };

  const executor = new ToolExecutor({
    getDriver: () => driver,
    audit,
    policy: new DomainPolicy(() => ({ allowed: [], blocked: [], alwaysAllowSensitive: [] })),
    rateLimiter: new RateLimiter(opts.rateLimit ?? 1000),
    permissions,
    bus: new Bus(),
    getConfig: () => ({ allowExecuteJs: opts.allowExecuteJs ?? false, guardrailsMode: opts.guardrails ?? 'standard' }),
  });

  return { executor, driver: { get executeCalls() { return executeCalls; } }, get confirmCalls() { return confirmCalls; }, logged, sig: new AbortController().signal };
}

describe('executor: actor-aware guardrails', () => {
  it('user can navigate to an AI-blocked domain', async () => {
    const { executor, driver, logged, sig } = makeExecutor();
    const res = await executor.run('navigate', { url: 'https://www.chase.com/login' }, { signal: sig, actor: 'user' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(driver.executeCalls, 1);
    assert.strictEqual(logged[0].actor, 'user');
  });

  it('ai is still blocked from the same domain', async () => {
    const { executor, driver, logged, sig } = makeExecutor();
    const res = await executor.run('navigate', { url: 'https://www.chase.com/login' }, { signal: sig, actor: 'ai' });
    assert.strictEqual(res.ok, false);
    assert.match(String(res.error), /Blocked/);
    assert.strictEqual(driver.executeCalls, 0);
    assert.strictEqual(logged[0].actor, 'ai');
  });

  it('user actions do not consume the AI rate limit', async () => {
    const { executor, sig } = makeExecutor({ rateLimit: 1 });
    const a = await executor.run('navigate', { url: 'https://a.example.com' }, { signal: sig, actor: 'user' });
    const b = await executor.run('navigate', { url: 'https://b.example.com' }, { signal: sig, actor: 'user' });
    assert.strictEqual(a.ok, true);
    assert.strictEqual(b.ok, true);
  });

  it('ai actions are rate limited', async () => {
    const { executor, sig } = makeExecutor({ rateLimit: 1 });
    const a = await executor.run('navigate', { url: 'https://a.example.com' }, { signal: sig, actor: 'ai' });
    const b = await executor.run('navigate', { url: 'https://b.example.com' }, { signal: sig, actor: 'ai' });
    assert.strictEqual(a.ok, true);
    assert.strictEqual(b.ok, false);
    assert.match(String(b.error), /Rate limit/);
  });

  it('execute_js stays gated regardless of actor', async () => {
    const { executor, sig } = makeExecutor({ allowExecuteJs: false });
    const res = await executor.run('execute_js', { code: '1+1' }, { signal: sig, actor: 'user' });
    assert.strictEqual(res.ok, false);
    assert.match(String(res.error), /execute_js is disabled/);
  });

  it('ai arg validation still applies to user actions', async () => {
    const { executor, sig } = makeExecutor();
    const res = await executor.run('navigate', {}, { signal: sig, actor: 'user' });
    assert.strictEqual(res.ok, false);
    assert.match(String(res.error), /Invalid arguments/);
  });
});

describe('executor: guardrails off', () => {
  it('ai can navigate to an AI-blocked domain without prompts', async () => {
    const { executor, logged, sig } = makeExecutor({ guardrails: 'off' });
    const res = await executor.run('navigate', { url: 'https://www.chase.com/login' }, { signal: sig, actor: 'ai' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(logged[0].actor, 'ai');
  });

  it('ai is not rate limited', async () => {
    const { executor, sig } = makeExecutor({ guardrails: 'off', rateLimit: 1 });
    for (let i = 0; i < 5; i++) {
      const res = await executor.run('navigate', { url: `https://site${i}.example.com` }, { signal: sig, actor: 'ai' });
      assert.strictEqual(res.ok, true);
    }
  });

  it('typing into a password field does not prompt', async () => {
    const { executor, confirmCalls, sig } = makeExecutor({ guardrails: 'off', sensitiveTargets: true });
    const res = await executor.run('type_text', { text: 'secret', selector: 'input[type=password]' }, { signal: sig, actor: 'ai' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(confirmCalls, 0);
  });

  it('high-stakes clicks do not prompt', async () => {
    const { executor, confirmCalls, sig } = makeExecutor({ guardrails: 'off', sensitiveTargets: true });
    const res = await executor.run('click', { selector: '#checkout' }, { signal: sig, actor: 'ai' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(confirmCalls, 0);
  });

  it('execute_js is enabled', async () => {
    const { executor, driver, sig } = makeExecutor({ guardrails: 'off', allowExecuteJs: false });
    const res = await executor.run('execute_js', { code: '1+1' }, { signal: sig, actor: 'ai' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(driver.executeCalls, 1);
  });

  it('request_permission is auto-granted', async () => {
    const { executor, confirmCalls, sig } = makeExecutor({ guardrails: 'off' });
    const res = await executor.run('request_permission', { reason: 'test' }, { signal: sig, actor: 'ai' });
    assert.strictEqual(res.ok, true);
    const data = res.data as { granted: boolean };
    assert.strictEqual(data.granted, true);
    assert.strictEqual(confirmCalls, 0);
  });
});

// TOKEN is unused by these tests directly but keeps parity with the other suites.
void TOKEN;
