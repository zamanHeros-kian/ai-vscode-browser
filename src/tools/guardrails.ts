/**
 * Guardrails: domain allow/deny policy (with a curated default block list for
 * banking / payment / government domains) and a per-minute action rate limit
 * that catches runaway loops. Pure Node, unit-testable.
 */

export const DEFAULT_SENSITIVE_DOMAINS: string[] = [
  // banking
  'chase.com', 'bankofamerica.com', 'wellsfargo.com', 'citi.com', 'citibank.com', 'usbank.com',
  'capitalone.com', 'pnc.com', 'td.com', 'tdbank.com', 'schwab.com', 'fidelity.com', 'vanguard.com',
  'ameritrade.com', 'etrade.com', 'hsbc.com', 'barclays.co.uk', 'barclays.com', 'lloydsbank.co.uk',
  'natwest.com', 'santander.com', 'bnp.paribas', 'ing.com', 'deutsche-bank.de', 'comdirect.de',
  'sparkasse.de', 'raiffeisen.at', 'mizuho.co.jp', 'smbc.co.jp', 'icicibank.com', 'hdfcbank.com',
  'chase.co.uk', 'ally.com', 'discover.com', 'amex.com', 'americanexpress.com',
  // payments / wallets / money movement
  'paypal.com', 'stripe.com', 'squareup.com', 'cash.app', 'venmo.com', 'zellepay.com',
  'wise.com', 'transferwise.com', 'westernunion.com', 'moneygram.com', 'remitly.com',
  'klarna.com', 'afterpay.com', 'affirm.com', 'revolut.com', 'monzo.com', 'n26.com',
  // government
  '*.gov', '*.mil', 'gov.uk', 'europa.eu', 'canada.ca', 'gov.au',
  // identity / tax
  'irs.gov', 'ssa.gov', 'hmrc.gov.uk',
];

export interface DomainPolicyConfig {
  allowed: string[];
  blocked: string[];
  alwaysAllowSensitive: string[];
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function matchesPattern(host: string, pattern: string): boolean {
  const p = pattern.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (p.startsWith('*.')) {
    const base = p.slice(2);
    return host === base || host.endsWith('.' + base);
  }
  if (p.startsWith('.')) {
    return host.endsWith(p);
  }
  return host === p || host.endsWith('.' + p);
}

export class DomainPolicy {
  constructor(private getConfig: () => DomainPolicyConfig) {}

  private matches(host: string, patterns: string[]): boolean {
    return patterns.some((p) => matchesPattern(host, p));
  }

  /** Explicit user allow list overrides even the sensitive defaults. */
  isExplicitlyAllowed(url: string): boolean {
    const host = hostOf(url);
    if (!host) {
      return false;
    }
    return this.matches(host, this.getConfig().allowed);
  }

  isBlocked(url: string): { blocked: boolean; reason?: string } {
    const host = hostOf(url);
    if (!host) {
      return { blocked: true, reason: 'not a valid http(s) URL' };
    }
    if (this.isExplicitlyAllowed(url)) {
      return { blocked: false };
    }
    if (this.matches(host, this.getConfig().blocked)) {
      return { blocked: true, reason: `${host} is on your blocked-domain list` };
    }
    if (this.matches(host, DEFAULT_SENSITIVE_DOMAINS)) {
      return {
        blocked: true,
        reason: `${host} matches the default sensitive-domain block list (banking/payment/government). Add it to "aiBrowserControl.domains.allowed" if you really want the AI to operate here.`,
      };
    }
    return { blocked: false };
  }

  /** Password/payment confirmation can be remembered per domain. */
  isSensitivePreApproved(url: string): boolean {
    const host = hostOf(url);
    if (!host) {
      return false;
    }
    return this.matches(host, this.getConfig().alwaysAllowSensitive);
  }

  isSensitiveDefaultDomain(url: string): boolean {
    const host = hostOf(url);
    return !!host && this.matches(host, DEFAULT_SENSITIVE_DOMAINS);
  }
}

export class RateLimitError extends Error {
  constructor(public retryAfterMs: number) {
    super(`Rate limit reached (${retryAfterMs}ms until the next action is allowed). The AI has been paused to prevent a runaway loop.`);
    this.name = 'RateLimitError';
  }
}

export class RateLimiter {
  private window: number[] = [];

  constructor(private maxPerMinute: number) {}

  setLimit(maxPerMinute: number): void {
    this.maxPerMinute = maxPerMinute;
  }

  /** Throws RateLimitError if the action budget for the rolling minute is gone. */
  check(now = Date.now()): void {
    this.prune(now);
    if (this.window.length >= this.maxPerMinute) {
      const oldest = this.window[0];
      throw new RateLimitError(Math.max(0, oldest + 60_000 - now));
    }
  }

  record(now = Date.now()): void {
    this.prune(now);
    this.window.push(now);
  }

  /** Entries still counted in the rolling window (inject a clock in tests). */
  used(now = Date.now()): number {
    this.prune(now);
    return this.window.length;
  }

  private prune(now: number): void {
    const cutoff = now - 60_000;
    while (this.window.length > 0 && this.window[0] < cutoff) {
      this.window.shift();
    }
  }
}

/** Buttons whose click reliably leads to money or irreversible change. */
export const HIGH_STAKES_CLICK = /(pay|payment|checkout|purchase|place order|place your order|confirm payment|buy now|subscribe|transfer|send money|delete|remove permanently|sign out|log out)/i;

export function looksHighStakesClick(target: { text?: string; ariaLabel?: string; action?: string } | null): boolean {
  if (!target) {
    return false;
  }
  const hay = `${target.text ?? ''} ${target.ariaLabel ?? ''} ${target.action ?? ''}`;
  return HIGH_STAKES_CLICK.test(hay);
}
