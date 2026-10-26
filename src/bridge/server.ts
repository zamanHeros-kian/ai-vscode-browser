/**
 * Local bridge/relay server. Binds 127.0.0.1 ONLY. Pairs exactly one VS Code
 * client with one companion-extension client (plus up to 4 read-mostly MCP
 * clients). Every socket must handshake with the shared pairing token.
 *
 * Guarantees:
 *  - commands to the companion are serialized (never two tool calls racing on
 *    one tab)
 *  - timeouts + cancellation (cancel events are forwarded to the companion so
 *    long waits stop within ~a second)
 *  - companion events (screenshot frames, status) fan out to all clients
 */
import * as crypto from 'crypto';
import * as http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  EventEnvelope,
  HelloPayload,
  MAX_COMMAND_TIMEOUT_MS,
  RequestEnvelope,
  ResponseEnvelope,
  Envelope,
  isEvent,
  isRequest,
  isResponse,
} from './protocol';
import { tokensMatch } from '../pairing';

interface PendingCommand {
  resolve: (r: ResponseEnvelope) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  originRole: string;
  type: string;
}

export interface BridgeClientInfo {
  role: string;
  label?: string;
}

export class BridgeServer {
  private wss: WebSocketServer | null = null;
  private httpServer: http.Server | null = null;
  private port = 0;
  private companion: WebSocket | null = null;
  private clients = new Map<WebSocket, BridgeClientInfo>();
  /** exactly one in-flight command to the companion at a time */
  private commandQueue: Array<() => void> = [];
  private inFlight: RequestEnvelope | null = null;
  private pending = new Map<string, PendingCommand>();

  /** Fired when the companion (real Chrome) connects/disconnects. */
  onCompanionChange?: (connected: boolean) => void;

  get listeningPort(): number {
    return this.port;
  }

  get companionConnected(): boolean {
    return this.companion !== null;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  async start(port: number): Promise<void> {
    if (this.wss) {
      await this.stop();
    }
    let lastErr: unknown;
    for (let p = port; p < port + 20; p++) {
      try {
        await this.listenOn(p);
        return;
      } catch (e) {
        lastErr = e;
      }
    }
    throw new Error(`Could not bind the bridge on ports ${port}-${port + 19}: ${String(lastErr)}`);
  }

  private listenOn(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      // Explicit http server so we can reject non-loopback peers at the TCP
      // layer as well (belt and suspenders; the WSS also only binds loopback).
      const server = http.createServer();
      server.on('error', reject);
      this.httpServer = server;
      const wss = new WebSocketServer({ server, host: '127.0.0.1', maxPayload: 64 * 1024 * 1024 });
      wss.on('error', reject);
      wss.on('connection', (ws, req) => this.onConnection(ws, req));
      server.listen(port, '127.0.0.1', () => {
        const addr = server.address();
        this.wss = wss;
        this.port = typeof addr === 'object' && addr ? addr.port : port;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    const wss = this.wss;
    const httpServer = this.httpServer;
    this.wss = null;
    this.httpServer = null;
    this.port = 0;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('bridge stopped'));
    }
    this.pending.clear();
    this.inFlight = null;
    this.commandQueue = [];
    this.companion = null;
    this.clients.clear();
    if (!wss) {
      return;
    }
    await new Promise<void>((resolve) => {
      // Resolve once the wss has closed AND the http server has closed (or was
      // never created) — counting to a fixed 2 would hang when httpServer is
      // absent.
      let remaining = httpServer ? 2 : 1;
      const done = () => {
        if (--remaining === 0) {
          resolve();
        }
      };
      // wss.close waits for its own state; the http server must close too or
      // the process never exits.
      wss.close(done);
      httpServer?.close(done);
      for (const ws of wss.clients) {
        ws.terminate();
      }
    });
  }

  private onConnection(ws: WebSocket, req: http.IncomingMessage): void {
    const remote = req.socket.remoteAddress ?? '';
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      ws.close(4403, 'localhost only');
      return;
    }
    // hello must arrive within 5s
    const helloTimer = setTimeout(() => ws.close(4408, 'handshake timeout'), 5000);
    ws.once('close', () => clearTimeout(helloTimer));
    ws.once('message', (data) => {
      clearTimeout(helloTimer);
      this.onHello(ws, data);
    });
  }

  private onHello(ws: WebSocket, data: unknown): void {
    let hello: HelloPayload | null = null;
    try {
      const parsed = JSON.parse(String(data)) as Envelope;
      if (isEvent(parsed) && parsed.event === 'hello') {
        hello = parsed.payload as HelloPayload;
      }
    } catch {
      /* fallthrough */
    }
    if (!hello || typeof hello.token !== 'string' || typeof hello.role !== 'string') {      ws.close(4401, 'bad handshake');
      return;
    }
    if (!tokensMatch(hello.token, this.expectedToken)) {
      ws.close(4401, 'pairing token rejected');
      return;
    }
    switch (hello.role) {
      case 'companion':
        if (this.companion) {
          ws.close(4409, 'a companion is already paired');
          return;
        }
        this.companion = ws;
        ws.on('message', (d) => this.onCompanionMessage(ws, d));
        ws.on('close', () => {
          if (this.companion === ws) {
            this.companion = null;
            for (const p of this.pending.values()) {
              clearTimeout(p.timer);
              p.reject(new Error('companion disconnected'));
            }
            this.pending.clear();
            this.inFlight = null;
            this.pumpQueue();
            this.onCompanionChange?.(false);
          }
        });
        this.onCompanionChange?.(true);
        break;
      case 'vscode':
        this.replaceRoleClient(ws, 'vscode');
        break;
      case 'mcp':
        if (this.countRole('mcp') >= 4) {
          ws.close(4409, 'too many MCP clients');
          return;
        }
        this.replaceRoleClient(ws, 'mcp', hello.label);
        break;
      default:
        ws.close(4401, 'unknown role');
    }
  }

  private expectedToken = '';

  /** Set by the extension at startup; sockets are rejected until it is set. */
  setExpectedToken(token: string): void {
    this.expectedToken = token;
  }

  private countRole(role: string): number {
    let n = 0;
    for (const info of this.clients.values()) {
      if (info.role === role) {
        n++;
      }
    }
    return n;
  }

  /** One 'vscode' slot: a newer connection replaces an older dead one. */
  private replaceRoleClient(ws: WebSocket, role: 'vscode' | 'mcp', label?: string): void {
    if (role === 'vscode') {
      for (const [w, info] of this.clients) {
        if (info.role === 'vscode') {
          w.close(4409, 'replaced by a newer VS Code session');
          this.clients.delete(w);
        }
      }
    }
    this.clients.set(ws, { role, label });
    ws.on('message', (d) => this.onClientMessage(ws, d));
    ws.on('close', () => this.clients.delete(ws));
    ws.send(JSON.stringify({ event: 'ready', payload: { role, companionConnected: this.companionConnected } }));
  }

  private onClientMessage(ws: WebSocket, data: unknown): void {
    let msg: Envelope | null = null;
    try {
      msg = JSON.parse(String(data)) as Envelope;
    } catch {
      return;
    }
    if (!msg) {
      return;
    }
    if (isEvent(msg) && msg.event === 'cancel') {
      // forward to companion + fail any pending command with those ids
      const ids: string[] = Array.isArray((msg.payload as { ids?: string[] })?.ids) ? (msg.payload as { ids: string[] }).ids : [];
      this.companion?.send(JSON.stringify({ event: 'cancel', payload: { ids } }));
      for (const id of ids) {
        const p = this.pending.get(id);
        if (p) {
          clearTimeout(p.timer);
          p.reject(new Error('cancelled'));
          this.pending.delete(id);
        }
      }
      return;
    }
    if (!isRequest(msg)) {
      return;
    }
    const info = this.clients.get(ws);
    if (!info) {
      return;
    }
    this.dispatchToCompanion(msg, info.role);
  }

  private onCompanionMessage(ws: WebSocket, data: unknown): void {
    if (this.companion !== ws) {
      return;
    }
    let msg: Envelope | null = null;
    try {
      msg = JSON.parse(String(data)) as Envelope;
    } catch {
      return;
    }
    if (!msg) {
      return;
    }
    if (isResponse(msg)) {
      const p = this.pending.get(msg.id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        p.resolve(msg);
      }
      if (this.inFlight && msg.id === this.inFlight.id) {
        this.inFlight = null;
        this.pumpQueue();
      }
      return;
    }
    if (isEvent(msg)) {
      // fan out frames/status/console to every connected client
      const line = JSON.stringify(msg);
      for (const client of this.clients.keys()) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(line);
        }
      }
    }
  }

  /** Enqueue a command; serialized so two tool calls never race one tab. */
  private dispatchToCompanion(req: RequestEnvelope, originRole: string): void {
    const noExecutor =
      'companion-not-connected: no browser is attached to the bridge. Open the sandbox browser (AI Browser: Open Browser), connect the companion extension in Chrome, or switch this client to sandbox mode.';
    if (!this.companion || this.companion.readyState !== WebSocket.OPEN) {
      const res: ResponseEnvelope = { id: req.id, ok: false, error: noExecutor };
      this.replyToOrigin(originRole, res);
      return;
    }
    const run = () => {
      if (!this.companion || this.companion.readyState !== WebSocket.OPEN) {
        this.inFlight = null;
        this.pumpQueue();
        this.replyToOrigin(originRole, { id: req.id, ok: false, error: noExecutor });
        return;
      }
      this.inFlight = req;
      this.companion.send(JSON.stringify(req));
    };
    if (this.inFlight === null) {
      run();
    } else {
      this.commandQueue.push(run);
    }
    // The timeout timer starts now (not when the command actually starts);
    // queued waits are part of the caller-visible latency.
    const timeoutMs = this.timeoutFor(req);
    const timer = setTimeout(() => {
      const p = this.pending.get(req.id);
      if (p) {
        this.pending.delete(req.id);
        p.reject(new Error(`timeout after ${timeoutMs}ms`));
      }
      if (this.inFlight?.id === req.id) {
        this.inFlight = null;
        this.pumpQueue();
      }
      this.companion?.send(JSON.stringify({ event: 'cancel', payload: { ids: [req.id] } }));
    }, timeoutMs);
    this.pending.set(req.id, {
      resolve: (r) => this.replyToOrigin(originRole, r),
      reject: (e) => this.replyToOrigin(originRole, { id: req.id, ok: false, error: e.message }),
      timer,
      originRole,
      type: req.type,
    });
  }

  private timeoutFor(req: RequestEnvelope): number {
    const t = (req.payload as { timeoutMs?: number } | undefined)?.timeoutMs;
    if (typeof t === 'number' && t > 0) {
      return Math.min(t + 5000, MAX_COMMAND_TIMEOUT_MS);
    }
    return DEFAULT_COMMAND_TIMEOUT_MS;
  }

  private replyToOrigin(role: string, res: ResponseEnvelope): void {
    const line = JSON.stringify(res);
    for (const [ws, info] of this.clients) {
      if (info.role === role && ws.readyState === WebSocket.OPEN) {
        ws.send(line);
        return;
      }
    }
  }

  private pumpQueue(): void {
    while (this.inFlight === null && this.commandQueue.length > 0) {
      const next = this.commandQueue.shift();
      next?.();
    }
  }

  /** Test/ops helper: cancel everything in flight. */
  cancelAll(): void {
    const ids = [...this.pending.keys()];
    if (ids.length === 0) {
      return;
    }
    this.companion?.send(JSON.stringify({ event: 'cancel', payload: { ids } }));
    for (const id of ids) {
      const p = this.pending.get(id);
      if (p) {
        clearTimeout(p.timer);
        p.reject(new Error('cancelled'));
      }
    }
    this.pending.clear();
    this.inFlight = null;
    this.pumpQueue();
  }

  /** Broadcast an event originated by the VS Code side (e.g. kill switch). */
  broadcastEvent(ev: EventEnvelope): void {
    const line = JSON.stringify(ev);
    this.companion?.send(line);
    for (const ws of this.clients.keys()) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(line);
      }
    }
  }
}

export function newCommandId(): string {
  return crypto.randomBytes(8).toString('hex');
}
