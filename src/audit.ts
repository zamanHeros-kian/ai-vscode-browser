/**
 * Append-only audit log: one JSON line per AI action, at
 * ~/.vscode-ai-browser/logs/audit-YYYYMMDD.jsonl
 * Typed secrets are never written — text payloads are reduced to their length.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ensureDataDirs, LOG_DIR } from './pairing';

export interface AuditEntry {
  ts: string;
  actor: 'ai' | 'user' | 'system';
  tool: string;
  params?: unknown;
  url?: string;
  ok: boolean;
  error?: string;
  durationMs?: number;
  flags?: string[];
}

function redact(tool: string, params: unknown): unknown {
  if (params === undefined || params === null) {
    return undefined;
  }
  if (typeof params !== 'object') {
    return params;
  }
  const out: Record<string, unknown> = { ...(params as Record<string, unknown>) };
  // Never persist what the AI typed, or arbitrary code it wanted to run.
  if ('text' in out && typeof out.text === 'string') {
    out.text = `<redacted len=${out.text.length}>`;
  }
  if ('code' in out && typeof out.code === 'string') {
    out.code = `<redacted len=${(out.code as string).length}>`;
  }
  if ('path' in out && typeof out.path === 'string') {
    out.path = path.basename(out.path);
  }
  if (tool === 'request_permission' && 'reason' in out) {
    out.reason = `<redacted len=${String(out.reason).length}>`;
  }
  return out;
}

export class AuditLogger {
  private queue: Promise<void> = Promise.resolve();

  constructor(private retentionDays = 30) {
    ensureDataDirs();
    this.cleanupOldFiles();
  }

  private fileFor(date = new Date()): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return path.join(LOG_DIR, `audit-${y}${m}${d}.jsonl`);
  }

  log(entry: Omit<AuditEntry, 'ts'>): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry, params: redact(entry.tool, entry.params) });
    // Serialize appends so lines never interleave.
    this.queue = this.queue
      .then(() => fs.promises.appendFile(this.fileFor(), line + '\n', 'utf8'))
      .catch(() => {
        /* logging must never break the tool path */
      });
  }

  todaysFile(): string {
    return this.fileFor();
  }

  cleanupOldFiles(): void {
    try {
      const cutoff = Date.now() - this.retentionDays * 86_400_000;
      for (const f of fs.readdirSync(LOG_DIR)) {
        const full = path.join(LOG_DIR, f);
        try {
          if (f.startsWith('audit-') && fs.statSync(full).mtimeMs < cutoff) {
            fs.unlinkSync(full);
          }
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }
}
