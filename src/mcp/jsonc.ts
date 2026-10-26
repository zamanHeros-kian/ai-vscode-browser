/**
 * Tiny JSONC reader for files VS Code itself manages (.vscode/mcp.json allows
 * comments). Strips comments and trailing commas, then parses as JSON.
 */
export function parseLenient(text: string): Record<string, unknown> {
  const stripped = stripComments(text);
  const noTrailing = stripTrailingCommas(stripped);
  try {
    return JSON.parse(noTrailing) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function stripComments(src: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  let inLine = false;
  let inBlock = false;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLine) {
      if (ch === '\n') {
        inLine = false;
        out += ch;
      }
      i++;
      continue;
    }
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === '\\' && next) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLine = true;
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlock = true;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function stripTrailingCommas(src: string): string {
  return src.replace(/,\s*([}\]])/g, '$1');
}
