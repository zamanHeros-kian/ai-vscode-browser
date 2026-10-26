/**
 * Central status machine + event bus shared by the panel, the executor and the
 * LLM loop. Pure Node so it is testable outside the extension host.
 */
import { EventEmitter } from 'events';

export type ControlState =
  | 'idle' // not connected to a browser
  | 'connected' // bridge + browser ready, waiting for a task
  | 'browsing' // AI loop running
  | 'paused' // AI paused between steps, can resume
  | 'controlled' // human took control, AI blocked until resumed
  | 'stopped'; // last task aborted

export interface StatusSnapshot {
  state: ControlState;
  detail?: string;
  mode?: 'attach' | 'sandbox';
  url?: string;
  title?: string;
  companionConnected: boolean;
  /** Actual bound port of the bridge relay (may differ from the configured one). */
  bridgePort?: number;
}

export interface LogEntry {
  ts: number;
  kind: 'tool' | 'info' | 'warn' | 'error';
  text: string;
  detail?: string;
}

export interface BusEvents {
  status: StatusSnapshot;
  log: LogEntry;
  frame: { jpeg: string; url?: string; title?: string; ts: number };
}

export class Bus {
  private emitter = new EventEmitter();
  private _status: StatusSnapshot = { state: 'idle', companionConnected: false };
  private logs: LogEntry[] = [];

  constructor() {
    this.emitter.setMaxListeners(50);
  }

  get status(): StatusSnapshot {
    return { ...this._status };
  }

  setStatus(patch: Partial<StatusSnapshot>): void {
    this._status = { ...this._status, ...patch };
    this.emitter.emit('status', this.status);
  }

  log(entry: Omit<LogEntry, 'ts'>): void {
    const full: LogEntry = { ts: Date.now(), ...entry };
    this.logs.push(full);
    if (this.logs.length > 500) {
      this.logs.shift();
    }
    this.emitter.emit('log', full);
  }

  frame(payload: BusEvents['frame']): void {
    this.emitter.emit('frame', payload);
  }

  recentLogs(count = 100): LogEntry[] {
    return this.logs.slice(-count);
  }

  on<K extends keyof BusEvents>(ev: K, cb: (payload: BusEvents[K]) => void): { dispose(): void } {
    this.emitter.on(ev, cb);
    return { dispose: () => this.emitter.off(ev, cb) };
  }
}
