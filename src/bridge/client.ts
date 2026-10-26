/**
 * WebSocket client used by the extension host (role 'vscode') and the MCP
 * stdio server (role 'mcp') to talk to the bridge. Sends the pairing token on
 * hello, forwards tool commands to the companion, re-emits companion events.
 */
import { WebSocket } from 'ws';
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  EventEnvelope,
  HelloPayload,
  PROTOCOL_VERSION,
  RequestEnvelope,
  ResponseEnvelope,
  Envelope,
  isEvent,
  isResponse,
} from './protocol';
import { newCommandId } from './server';

export interface BridgeClientOptions {
  url: string;
  /** Overrides `url` per attempt — use when the bridge port can move. */
  getUrl?: () => string;
  role: 'vscode' | 'mcp';
  token: string;
  label?: string;
  /** called with {code, reason} when the socket closes */
  onClosed?: (code: number, reason: string) => void;
  /** companion events (frames/status/console/ready) */
  onEvent?: (ev: EventEnvelope) => void;
}

export class BridgeClient {
  private ws: WebSocket | null = null;
  private pending = new Map<string, { resolve: (r: ResponseEnvelope) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private closedByUs = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private backoffMs = 1000;
  private opts: BridgeClientOptions;
  private connecting: Promise<void> | null = null;
  private everConnected = false;

  constructor(opts: BridgeClientOptions) {
    this.opts = opts;
  }

  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  private endpoint(): string {
    return this.opts.getUrl ? this.opts.getUrl() : this.opts.url;
  }

  async connect(timeoutMs = 4000): Promise<void> {
    if (this.connected) {
      return;
    }
    if (this.connecting) {
      return this.connecting; // single-flight: never open two racing sockets
    }
    this.closedByUs = false;
    const url = this.endpoint();
    const attempt = new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url);
      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
          try {
            ws.terminate();
          } catch {
            /* ignore */
          }
        }
      };
      const timer = setTimeout(() => fail(new Error(`connect timeout after ${timeoutMs}ms (${url})`)), timeoutMs);
      ws.on('error', (e) => {
        clearTimeout(timer);
        fail(new Error(`bridge unreachable at ${url}: ${e.message}`));
      });
      ws.on('open', () => {
        const hello: EventEnvelope = {
          event: 'hello',
          payload: {
            role: this.opts.role,
            token: this.opts.token,
            label: this.opts.label,
            version: PROTOCOL_VERSION,
          } satisfies HelloPayload,
        };
        ws.send(JSON.stringify(hello));
      });
      ws.on('message', (data) => {
        let msg: Envelope | null = null;
        try {
          msg = JSON.parse(String(data)) as Envelope;
        } catch {
          return;
        }
        if (!msg) {
          return;
        }
        if (isEvent(msg)) {
          if (msg.event === 'ready' && !settled) {
            settled = true;
            clearTimeout(timer);
            this.ws = ws;
            this.everConnected = true;
            this.backoffMs = 1000;
            resolve();
          }
          this.opts.onEvent?.(msg);
          return;
        }
        if (isResponse(msg)) {
          const p = this.pending.get(msg.id);
          if (p) {
            clearTimeout(p.timer);
            this.pending.delete(msg.id);
            p.resolve(msg);
          }
        }
      });
      ws.on('close', (code, reason) => {
        clearTimeout(timer);
        if (this.ws === ws) {
          this.ws = null; // don't clobber a newer socket's handle
        }
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error(`bridge closed (${code})`));
        }
        this.pending.clear();
        if (!settled) {
          settled = true;
          reject(new Error(`bridge rejected handshake: ${code} ${reason}`));
          return;
        }
        this.opts.onClosed?.(code, String(reason));
        // Auto-reconnect only makes sense after a successful session; a failed
        // FIRST attempt is the caller's business (it got the rejection).
        if (this.everConnected) {
          this.scheduleReconnect();
        }
      });
    });
    this.connecting = attempt
      .then(() => {
        this.connecting = null;
      })
      .catch((e) => {
        this.connecting = null;
        throw e;
      });
    return this.connecting;
  }

  private scheduleReconnect(): void {
    if (this.closedByUs || this.reconnectTimer) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.backoffMs = Math.min(this.backoffMs * 2, 15000);
      this.connect().catch(() => this.scheduleReconnect());
    }, this.backoffMs);
  }

  /**
   * Send a tool command to the companion through the bridge. The bridge
   * serializes commands; pass a longer timeoutMs for waits/navigations.
   */
  sendCommand(type: string, payload: unknown, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, signal?: AbortSignal): Promise<ResponseEnvelope> {
    if (!this.connected || !this.ws) {
      return Promise.reject(new Error('not connected to bridge'));
    }
    const id = newCommandId();
    const req: RequestEnvelope = { id, type, payload: { ...(payload as object), timeoutMs } };
    return new Promise<ResponseEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.ws?.send(JSON.stringify({ event: 'cancel', payload: { ids: [id] } }));
        reject(new Error(`${type} timed out after ${timeoutMs}ms`));
      }, timeoutMs + 2000);
      const onAbort = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        this.ws?.send(JSON.stringify({ event: 'cancel', payload: { ids: [id] } }));
        reject(new Error('cancelled'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (r) => {
          signal?.removeEventListener('abort', onAbort);
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          signal?.removeEventListener('abort', onAbort);
          clearTimeout(timer);
          reject(e);
        },
        timer,
      });
      this.ws!.send(JSON.stringify(req));
    });
  }

  close(): void {
    this.closedByUs = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('client closed'));
    }
    this.pending.clear();
    if (this.ws) {
      try {
        this.ws.close(1000, 'client closed');
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }
}
