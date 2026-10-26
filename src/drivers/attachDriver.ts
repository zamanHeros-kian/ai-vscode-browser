/**
 * Attach Mode: drives the user's real Chrome through the companion extension
 * via the local bridge. All commands are `{ type, payload }` envelopes the
 * companion understands; screenshot frames and status arrive as events.
 */
import { BridgeClient } from '../bridge/client';
import { Bus } from '../bus';
import { DriverEvent, DriverMode, InteractiveElement, PanelInputEvent, TargetInfo, ToolExecutionResult, BrowserDriver } from './types';

export class AttachDriver implements BrowserDriver {
  readonly mode: DriverMode = 'attach';
  private eventHandlers = new Set<(e: DriverEvent) => void>();
  private elementCache = new Map<number, InteractiveElement>();

  constructor(
    private client: BridgeClient,
    private bus: Bus
  ) {}

  async start(): Promise<void> {
    if (!this.client.connected) {
      throw new Error('Bridge is not connected yet. Start the bridge and the companion extension, then retry.');
    }
  }

  async stop(): Promise<void> {
    this.elementCache.clear();
  }

  isActive(): boolean {
    return this.client.connected;
  }

  onEvent(cb: (e: DriverEvent) => void): { dispose(): void } {
    this.eventHandlers.add(cb);
    return { dispose: () => this.eventHandlers.delete(cb) };
  }

  private emit(e: DriverEvent): void {
    for (const cb of this.eventHandlers) {
      cb(e);
    }
  }

  /** Called by the extension host for every companion event. */
  injectEvent(ev: { event: string; payload?: unknown }): void {
    if (ev.event === 'frame') {
      const p = ev.payload as { jpeg: string; url?: string; title?: string; ts: number } | undefined;
      if (p?.jpeg) {
        this.emit({ kind: 'frame', payload: { jpeg: p.jpeg, url: p.url, title: p.title, ts: p.ts } });
      }
      return;
    }
    if (ev.event === 'status') {
      const p = ev.payload as { url: string; title: string; tabId?: string; note?: string } | undefined;
      if (p) {
        this.emit({ kind: 'status', payload: { url: p.url, title: p.title, tabId: p.tabId, note: p.note } });
      }
    }
  }

  /**
   * Forward raw panel input (click/scroll/keys) into the live page through the
   * companion. Best-effort: logs a warning and never throws, so a stale or
   * older companion never breaks the panel.
   */
  async inputEvent(evt: PanelInputEvent): Promise<void> {
    if (!this.client.connected) {
      return;
    }
    try {
      if (evt.kind === 'click' || evt.kind === 'dblclick') {
        const res = await this.client.sendCommand('viewport', {}, 8000);
        const vp = (res.ok ? res.result : undefined) as { innerWidth?: number; innerHeight?: number } | undefined;
        if (typeof vp?.innerWidth !== 'number' || typeof vp?.innerHeight !== 'number') {
          this.bus.log({ kind: 'warn', text: `Panel input failed: viewport query ${res.ok ? 'returned no dimensions' : (res.error ?? 'failed')}.` });
          return;
        }
        const x = Math.round(evt.fx * vp.innerWidth);
        const y = Math.round(evt.fy * vp.innerHeight);
        await this.sendInput('click', evt.kind === 'dblclick' ? { x, y, clickCount: 2 } : { x, y });
      } else if (evt.kind === 'wheel') {
        await this.sendInput('scroll_by', { dx: evt.dx, dy: evt.dy });
      } else if (evt.kind === 'key') {
        await this.sendInput('press_key', { key: evt.key });
      } else if (evt.kind === 'text') {
        await this.sendInput('type_raw', { text: evt.text });
      }
    } catch (e) {
      this.bus.log({ kind: 'warn', text: `Panel input failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  /** Fire-and-report an input command: failed responses surface as warnings. */
  private async sendInput(tool: string, payload: Record<string, unknown>): Promise<void> {
    const res = await this.client.sendCommand(tool, payload, 8000);
    if (!res.ok) {
      this.bus.log({ kind: 'warn', text: `Panel input '${tool}' failed: ${res.error ?? 'unknown bridge error'}` });
    }
  }

  private async command(tool: string, payload: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const timeoutMs = tool === 'wait_for' ? Math.min((Number(payload.ms) || 10000) + 5000, 65000) : tool === 'navigate' ? 25000 : 20000;
    const res = await this.client.sendCommand(tool, payload, timeoutMs, signal);
    if (!res.ok) {
      throw new Error(res.error ?? 'unknown bridge error');
    }
    return (res.result as Record<string, unknown>) ?? {};
  }

  async execute(tool: string, args: Record<string, unknown>, abortSignal: AbortSignal): Promise<ToolExecutionResult> {
    const result = await this.command(tool, args, abortSignal);
    const url = typeof result.url === 'string' ? result.url : undefined;

    let screenshotBase64: string | undefined;
    if (tool === 'screenshot' && typeof result.jpeg === 'string') {
      screenshotBase64 = result.jpeg;
    }
    if (tool === 'get_interactive_elements' && Array.isArray(result.elements)) {
      this.cacheElements(result.elements as InteractiveElement[]);
    }
    if (tool === 'find_element' && Array.isArray(result.elements)) {
      this.cacheElements(result.elements as InteractiveElement[], false);
    }
    if (tool === 'screenshot') {
      screenshotBase64 = screenshotBase64 ?? (result.jpeg as string | undefined);
    }
    return {
      ok: true,
      data: result,
      screenshotBase64,
      url,
    };
  }

  private cacheElements(elements: InteractiveElement[], replace = true): void {
    if (replace) {
      this.elementCache.clear();
    }
    for (const el of elements) {
      if (typeof el.index === 'number') {
        this.elementCache.set(el.index, el);
      }
    }
  }

  async inspectTarget(target: { element?: number; selector?: string; x?: number; y?: number }, _currentUrl: string): Promise<TargetInfo | null> {
    const cached = typeof target.element === 'number' ? this.elementCache.get(target.element) : undefined;
    if (cached) {
      return {
        tag: cached.tag,
        text: cached.text,
        inputType: cached.inputType,
        sensitive: cached.sensitive,
        sensitiveKind: cached.sensitiveKind,
      };
    }
    if (!this.client.connected) {
      return null;
    }
    try {
      const res = await this.client.sendCommand('inspect', target, 10000);
      if (!res.ok) {
        return null;
      }
      const t = (res.result as { target?: TargetInfo })?.target;
      return t ?? null;
    } catch {
      return null;
    }
  }

  async currentUrl(): Promise<string> {
    if (!this.client.connected) {
      return '';
    }
    try {
      const res = await this.client.sendCommand('status', {}, 8000);
      return res.ok ? String((res.result as { url?: string })?.url ?? '') : '';
    } catch {
      return '';
    }
  }

  getCachedElement(index: number): InteractiveElement | undefined {
    return this.elementCache.get(index);
  }

  invalidateCache(): void {
    this.elementCache.clear();
  }
}
