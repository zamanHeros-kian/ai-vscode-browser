/**
 * Wire protocol shared by the bridge server, the VS Code side, the MCP side
 * and the companion Chrome extension. Everything is a JSON envelope of one of
 * three kinds:
 *
 *   request  { id, type, payload }          client -> companion (a tool command)
 *   response { id, ok, result?, error? }    companion -> origin client
 *   event    { event, payload }             companion -> everyone (frames, status)
 *
 * Handshake: the FIRST message on any socket must be
 *   { event: 'hello', payload: { role, token, label?, version? } }
 * The bridge closes the socket with 4401 if the token is wrong, 4409 if the
 * role slot is taken, and 4408 if hello never arrives.
 */

export const PROTOCOL_VERSION = 1;

export type Role = 'vscode' | 'companion' | 'mcp';

export interface HelloPayload {
  role: Role;
  token: string;
  label?: string;
  version?: number;
}

export interface RequestEnvelope {
  id: string;
  type: string;
  payload?: unknown;
}

export interface ResponseEnvelope {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface EventEnvelope {
  event: string;
  payload?: unknown;
}

export type Envelope = RequestEnvelope | ResponseEnvelope | EventEnvelope;

export function isRequest(e: Envelope): e is RequestEnvelope {
  return typeof (e as RequestEnvelope).id === 'string' && typeof (e as RequestEnvelope).type === 'string';
}
export function isResponse(e: Envelope): e is ResponseEnvelope {
  return typeof (e as ResponseEnvelope).id === 'string' && typeof (e as ResponseEnvelope).ok === 'boolean';
}
export function isEvent(e: Envelope): e is EventEnvelope {
  return typeof (e as EventEnvelope).event === 'string';
}

export interface FramePayload {
  /** base64-encoded JPEG of the visible tab */
  jpeg: string;
  url?: string;
  title?: string;
  tabId?: string;
  ts: number;
}

export interface TabStatusPayload {
  url: string;
  title: string;
  tabId?: string;
  connected: boolean;
  note?: string;
}

/** Tool names exposed to the model — identical in both modes. */
export const TOOL_NAMES = [
  'navigate',
  'reload',
  'click',
  'type_text',
  'press_key',
  'scroll',
  'screenshot',
  'get_page_text',
  'get_interactive_elements',
  'find_element',
  'wait_for',
  'go_back',
  'go_forward',
  'new_tab',
  'switch_tab',
  'close_tab',
  'list_tabs',
  'download_file',
  'upload_file',
  'get_console_logs',
  'get_network_log',
  'execute_js',
  'request_permission',
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const DEFAULT_COMMAND_TIMEOUT_MS = 20_000;
export const MAX_COMMAND_TIMEOUT_MS = 90_000;
