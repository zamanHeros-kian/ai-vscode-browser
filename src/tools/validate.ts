/**
 * Minimal JSON-Schema validator for the tool input schemas (type, enum,
 * required, properties). Enough to keep malformed model output out of the
 * drivers; not a full spec implementation.
 */

export interface ValidationIssue {
  path: string;
  message: string;
}

export function validateAgainstSchema(value: unknown, schema: Record<string, unknown>): ValidationIssue[] {
  return validate(value, schema, '$', []);
}

function validate(value: unknown, schema: Record<string, unknown>, path: string, issues: ValidationIssue[]): ValidationIssue[] {
  const type = schema.type;
  if (type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      issues.push({ path, message: `expected object` });
      return issues;
    }
    const obj = value as Record<string, unknown>;
    const required = (schema.required as string[] | undefined) ?? [];
    for (const key of required) {
      if (!(key in obj)) {
        issues.push({ path: `${path}.${key}`, message: 'missing required property' });
      }
    }
    const props = (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
    for (const [key, sub] of Object.entries(props)) {
      if (key in obj && obj[key] !== undefined) {
        validate(obj[key], sub, `${path}.${key}`, issues);
      }
    }
    return issues;
  }
  if (type === 'string') {
    if (typeof value !== 'string') {
      issues.push({ path, message: 'expected string' });
    }
  } else if (type === 'number') {
    if (typeof value !== 'number' || Number.isNaN(value)) {
      issues.push({ path, message: 'expected number' });
    }
  } else if (type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      issues.push({ path, message: 'expected integer' });
    }
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') {
      issues.push({ path, message: 'expected boolean' });
    }
  } else if (type === 'array') {
    if (!Array.isArray(value)) {
      issues.push({ path, message: 'expected array' });
    }
  } else if (Array.isArray(type)) {
    // union of types — pass if any matches
    const oneOf = type.some((t) => {
      const issuesCopy: ValidationIssue[] = [];
      validate(value, { ...schema, type: t }, path, issuesCopy);
      return issuesCopy.length === 0;
    });
    if (!oneOf) {
      issues.push({ path, message: `expected one of ${type.join('|')}` });
    }
  }
  const enumVals = schema.enum;
  if (Array.isArray(enumVals) && !enumVals.includes(value)) {
    issues.push({ path, message: `expected one of ${enumVals.map(String).join(', ')}` });
  }
  return issues;
}
