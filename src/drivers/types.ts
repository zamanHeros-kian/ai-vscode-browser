/**
 * The BrowserDriver contract. Attach Mode (companion Chrome extension) and
 * Sandbox Mode (Playwright) both implement this, so the tool executor and the
 * LLM loop never need to know which one is active.
 */
import { FramePayload } from '../bridge/protocol';

export type DriverMode = 'attach' | 'sandbox';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface InteractiveElement {
  /** Stable index within one snapshot; usable as the `element` arg of click/type. */
  index: number;
  tag: string;
  role?: string;
  text?: string;
  ariaLabel?: string;
  placeholder?: string;
  value?: string;
  href?: string;
  inputType?: string;
  rect: Rect;
  visible: boolean;
  sensitive: boolean;
  sensitiveKind?: 'password' | 'payment';
  disabled?: boolean;
}

export interface TabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

export interface ToolExecutionResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  /** base64 JPEG, when the tool produced a screenshot */
  screenshotBase64?: string;
  /** driver-provided current URL for audit purposes */
  url?: string;
}

export type DriverEvent =
  | { kind: 'frame'; payload: FramePayload }
  | { kind: 'status'; payload: { url: string; title: string; tabId?: string; note?: string } }
  | { kind: 'console'; payload: { text: string; level?: string } }
  | { kind: 'closed'; payload?: { reason?: string } };

export interface TargetRef {
  /** index into the last get_interactive_elements snapshot */
  element?: number;
  selector?: string;
  x?: number;
  y?: number;
}

export interface TargetInfo {
  tag?: string;
  text?: string;
  inputType?: string;
  sensitive: boolean;
  sensitiveKind?: 'password' | 'payment';
  /** what a click on this target would do, e.g. "submit payment", "sign in" */
  action?: string;
  url?: string;
}

/** Raw user input forwarded from the interactive panel (NOT an AI tool call). */
export type PanelInputEvent =
  | { kind: 'click' | 'dblclick'; fx: number; fy: number }
  | { kind: 'wheel'; dx: number; dy: number }
  | { kind: 'key'; key: string }
  | { kind: 'text'; text: string };

export interface BrowserDriver {
  /** Raw user input forwarded from the interactive panel (NOT an AI tool call). */
  inputEvent?(evt: PanelInputEvent): Promise<void>;
  /** Bring the browser window to the front, if supported. */
  focus?(): Promise<void>;
  readonly mode: DriverMode;
  /** Bring the browser up (bridge socket / launch Chromium). Idempotent. */
  start(): Promise<void>;
  /** Tear everything down. */
  stop(): Promise<void>;
  isActive(): boolean;

  /** Execute one tool command. Must honour abortSignal at await boundaries. */
  execute(tool: string, args: Record<string, unknown>, abortSignal: AbortSignal): Promise<ToolExecutionResult>;

  /** Inspect a click/type target before it is acted on (guardrail input). */
  inspectTarget(target: TargetRef, currentUrl: string): Promise<TargetInfo | null>;

  currentUrl(): Promise<string>;

  /** Elements from the last get_interactive_elements call, by index. */
  getCachedElement(index: number): InteractiveElement | undefined;
  invalidateCache(): void;

  onEvent(cb: (e: DriverEvent) => void): { dispose(): void };
}

export class DriverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriverError';
  }
}
