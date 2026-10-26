import { describe, it } from 'node:test';
import * as assert from 'assert';
import { validateAgainstSchema } from '../tools/validate';
import { TOOL_DEFINITIONS, TOOL_MAP } from '../tools/schema';

describe('schema validator', () => {
  const navigate = TOOL_MAP.get('navigate')!;

  it('accepts valid input', () => {
    const issues = validateAgainstSchema({ url: 'https://example.com' }, navigate.inputSchema);
    assert.deepStrictEqual(issues, []);
  });

  it('rejects missing required fields', () => {
    const issues = validateAgainstSchema({}, navigate.inputSchema);
    assert.strictEqual(issues.length, 1);
    assert.ok(issues[0].path.includes('url'));
  });

  it('rejects wrong types', () => {
    const issues = validateAgainstSchema({ url: 42 }, navigate.inputSchema);
    assert.strictEqual(issues.length, 1);
  });

  it('enforces enums', () => {
    const scroll = TOOL_MAP.get('scroll')!;
    const issues = validateAgainstSchema({ direction: 'sideways' }, scroll.inputSchema);
    assert.ok(issues.some((i) => i.message.includes('expected one of')));
    assert.deepStrictEqual(validateAgainstSchema({ direction: 'down' }, scroll.inputSchema), []);
  });

  it('enforces integers for element indexes', () => {
    const click = TOOL_MAP.get('click')!;
    assert.ok(validateAgainstSchema({ element: 1.5 }, click.inputSchema).length > 0);
    assert.deepStrictEqual(validateAgainstSchema({ element: 7 }, click.inputSchema), []);
  });

  it('ignores unknown properties (forward compatibility)', () => {
    const issues = validateAgainstSchema({ url: 'https://example.com', extra: true }, navigate.inputSchema);
    assert.deepStrictEqual(issues, []);
  });

  it('every tool has a unique name and an object schema', () => {
    const names = new Set(TOOL_DEFINITIONS.map((t) => t.name));
    assert.strictEqual(names.size, TOOL_DEFINITIONS.length);
    for (const t of TOOL_DEFINITIONS) {
      assert.strictEqual(t.inputSchema.type, 'object');
      assert.ok(t.description.length > 10);
    }
  });
});
