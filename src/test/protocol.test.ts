import { describe, it } from 'node:test';
import * as assert from 'assert';
import { isEvent, isRequest, isResponse, Envelope } from '../bridge/protocol';
import { tokensMatch, readTokenFile, TOKEN_FILE } from '../pairing';
import * as fs from 'fs';

describe('protocol envelopes', () => {
  it('classifies request/response/event', () => {
    const req: Envelope = { id: '1', type: 'click', payload: {} };
    const res: Envelope = { id: '1', ok: true, result: {} };
    const ev: Envelope = { event: 'frame', payload: { jpeg: 'x' } };
    assert.ok(isRequest(req));
    assert.ok(isResponse(res));
    assert.ok(isEvent(ev));
    assert.ok(!isRequest(ev));
    assert.ok(!isEvent(req));
  });
});

describe('pairing tokens', () => {
  it('matches equal tokens and rejects unequal ones', () => {
    assert.strictEqual(tokensMatch('abcdef1234567890', 'abcdef1234567890'), true);
    assert.strictEqual(tokensMatch('abcdef1234567890', 'abcdef1234567891'), false);
    assert.strictEqual(tokensMatch('short', 'a-much-longer-token-value'), false);
  });

  it('reads the token file if present', () => {
    const existed = fs.existsSync(TOKEN_FILE);
    if (existed) {
      const t = readTokenFile();
      assert.ok(t === undefined || t.length > 0);
    }
  });
});
