import { describe, it } from 'node:test';
import * as assert from 'assert';
import { RateLimiter, RateLimitError } from '../tools/guardrails';

describe('rate limiter', () => {
  it('allows up to the limit within a minute', () => {
    const rl = new RateLimiter(3);
    let now = 1_000_000;
    rl.check(now);
    rl.record(now);
    rl.check(now + 1);
    rl.record(now + 1);
    rl.check(now + 2);
    rl.record(now + 2);
    assert.throws(() => rl.check(now + 3), RateLimitError);
  });

  it('frees budget as the window slides', () => {
    const rl = new RateLimiter(2);
    let now = 2_000_000;
    rl.record(now);
    rl.record(now + 500);
    assert.throws(() => rl.check(now + 1000));
    // 61s later the window is empty
    now += 61_000;
    rl.check(now);
    rl.record(now);
    assert.strictEqual(rl.used(now), 1);
  });

  it('reports retry delay', () => {
    const rl = new RateLimiter(1);
    const now = 3_000_000;
    rl.record(now);
    try {
      rl.check(now + 5_000);
      assert.fail('expected RateLimitError');
    } catch (e) {
      assert.ok(e instanceof RateLimitError);
      // window started at 3_000_000; budget frees at 3_060_000 → 55s from now+5_000
      assert.strictEqual((e as RateLimitError).retryAfterMs, 55_000);
    }
  });

  it('can be reconfigured', () => {
    const rl = new RateLimiter(1);
    const now = 4_000_000;
    rl.record(now);
    assert.throws(() => rl.check(now + 1));
    rl.setLimit(10);
    rl.check(now + 2);
  });
});
