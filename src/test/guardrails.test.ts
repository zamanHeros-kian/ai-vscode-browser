import { describe, it } from 'node:test';
import * as assert from 'assert';
import { DomainPolicy, DEFAULT_SENSITIVE_DOMAINS, looksHighStakesClick } from '../tools/guardrails';

const policy = new DomainPolicy(() => ({ allowed: [], blocked: ['evil.example'], alwaysAllowSensitive: [] }));

describe('domain policy', () => {
  it('blocks default banking/payment/gov domains', () => {
    assert.strictEqual(policy.isBlocked('https://www.chase.com/login').blocked, true);
    assert.strictEqual(policy.isBlocked('https://paypal.com/x').blocked, true);
    assert.strictEqual(policy.isBlocked('https://example.gov/form').blocked, true);
    assert.strictEqual(policy.isBlocked('https://sub.tax.service.gov.uk/x').blocked, true);
  });

  it('allows ordinary sites', () => {
    assert.strictEqual(policy.isBlocked('https://en.wikipedia.org/wiki/Bank').blocked, false);
    assert.strictEqual(policy.isBlocked('https://news.ycombinator.com').blocked, false);
  });

  it('treats invalid urls as blocked', () => {
    assert.strictEqual(policy.isBlocked('javascript:alert(1)').blocked, true);
    assert.strictEqual(policy.isBlocked('not a url').blocked, true);
  });

  it('honors the user block list', () => {
    assert.strictEqual(policy.isBlocked('https://evil.example/x').blocked, true);
    assert.strictEqual(policy.isBlocked('https://sub.evil.example/x').blocked, true);
  });

  it('explicit allow overrides the sensitive defaults', () => {
    const allow = new DomainPolicy(() => ({ allowed: ['stripe.com'], blocked: [], alwaysAllowSensitive: [] }));
    assert.strictEqual(allow.isBlocked('https://js.stripe.com/v3').blocked, false);
  });

  it('matches subdomains of exact patterns but not lookalikes', () => {
    const p = new DomainPolicy(() => ({ allowed: [], blocked: ['example.com'], alwaysAllowSensitive: [] }));
    assert.strictEqual(p.isBlocked('https://example.com').blocked, true);
    assert.strictEqual(p.isBlocked('https://api.example.com').blocked, true);
    assert.strictEqual(p.isBlocked('https://example.com.evil.io').blocked, false);
    assert.strictEqual(p.isBlocked('https://notexample.com').blocked, false);
  });

  it('wildcard patterns', () => {
    const p = new DomainPolicy(() => ({ allowed: [], blocked: ['*.internal.corp'], alwaysAllowSensitive: [] }));
    assert.strictEqual(p.isBlocked('https://host.internal.corp').blocked, true);
    assert.strictEqual(p.isBlocked('https://internal.corp').blocked, true);
    assert.strictEqual(p.isBlocked('https://internal.corp.evil.io').blocked, false);
  });

  it('sensitive pre-approval is per-domain', () => {
    const p = new DomainPolicy(() => ({ allowed: [], blocked: [], alwaysAllowSensitive: ['myshop.example'] }));
    assert.strictEqual(p.isSensitivePreApproved('https://myshop.example/checkout'), true);
    assert.strictEqual(p.isSensitivePreApproved('https://other.example/checkout'), false);
  });

  it('default list includes a sane set', () => {
    assert.ok(DEFAULT_SENSITIVE_DOMAINS.length > 20);
  });
});

describe('high-stakes clicks', () => {
  it('flags payment-ish buttons', () => {
    assert.strictEqual(looksHighStakesClick({ text: 'Place your order' }), true);
    assert.strictEqual(looksHighStakesClick({ text: 'Checkout now' }), true);
    assert.strictEqual(looksHighStakesClick({ text: 'Delete all rows' }), true);
  });
  it('ignores ordinary buttons', () => {
    assert.strictEqual(looksHighStakesClick({ text: 'Next page' }), false);
    assert.strictEqual(looksHighStakesClick({ text: 'Learn more' }), false);
    assert.strictEqual(looksHighStakesClick(null), false);
  });
});
