/**
 * The AI-facing tool set — identical in both modes. `inputSchema` is standard
 * JSON Schema so it can be handed to Anthropic, OpenAI and MCP verbatim.
 */
export type Risk = 'normal' | 'high';

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  risk: Risk;
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'navigate',
    description: 'Navigate the current tab to an http(s) URL and wait for the page to load. Returns the resulting URL and title.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Absolute http(s) URL' } },
      required: ['url'],
    },
    risk: 'normal',
  },
  {
    name: 'reload',
    description: 'Reload the current tab and wait for it to load.',
    inputSchema: { type: 'object', properties: {} },
    risk: 'normal',
  },
  {
    name: 'click',
    description:
      'Click an element. Prefer element (index from get_interactive_elements) or a CSS selector. Use x/y viewport coordinates only when no element matches. Returns info about what was clicked.',
    inputSchema: {
      type: 'object',
      properties: {
        element: { type: 'integer', description: 'Element index from get_interactive_elements' },
        selector: { type: 'string', description: 'CSS selector' },
        x: { type: 'number', description: 'Viewport X (pixel-level click via debugger)' },
        y: { type: 'number', description: 'Viewport Y' },
      },
    },
    risk: 'normal',
  },
  {
    name: 'type_text',
    description:
      'Type text into a text field (input/textarea/contenteditable). Set clear=false to append. For sites that need real key events (e.g. autocomplete), pass useKeystrokes=true. Sensitive fields (password/payment) require user confirmation and may be blocked.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        element: { type: 'integer' },
        selector: { type: 'string' },
        clear: { type: 'boolean', description: 'Replace existing text (default true)' },
        useKeystrokes: { type: 'boolean', description: 'Simulate real per-key events instead of setting the value' },
      },
      required: ['text'],
    },
    risk: 'normal',
  },
  {
    name: 'press_key',
    description: 'Press a key (or a sequence like "Tab", "Enter", "a", "Control+A" as separate presses). Dispatched as real keyboard events.',
    inputSchema: { type: 'object', properties: { key: { type: 'string', description: 'Key name, e.g. Enter, Tab, Escape, ArrowDown, a' } }, required: ['key'] },
    risk: 'normal',
  },
  {
    name: 'scroll',
    description: 'Scroll the page. Direction up/down/left/right, amount in pixels (default 600).',
    inputSchema: {
      type: 'object',
      properties: { direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'integer' } },
      required: ['direction'],
    },
    risk: 'normal',
  },
  {
    name: 'screenshot',
    description: 'Take a JPEG screenshot of the visible tab and return it as an image.',
    inputSchema: { type: 'object', properties: {} },
    risk: 'normal',
  },
  {
    name: 'get_page_text',
    description: 'Get the readable text content of the current page plus its URL and title.',
    inputSchema: { type: 'object', properties: {} },
    risk: 'normal',
  },
  {
    name: 'get_interactive_elements',
    description:
      'Get an outline of interactive elements (tag, role, text, aria-label, type, bounding box, sensitive flag) with stable indexes usable by click/type_text. Call this before interacting with a new page.',
    inputSchema: { type: 'object', properties: {} },
    risk: 'normal',
  },
  {
    name: 'find_element',
    description: 'Search the current page for elements matching a natural-language description ("search box", "sign in button") and return the best matches with their indexes.',
    inputSchema: { type: 'object', properties: { description: { type: 'string' } }, required: ['description'] },
    risk: 'normal',
  },
  {
    name: 'wait_for',
    description: 'Wait until a CSS selector appears, or for ms milliseconds (max 60000).',
    inputSchema: {
      type: 'object',
      properties: { selector: { type: 'string' }, ms: { type: 'integer', description: 'Milliseconds to wait (ignored if selector is given and appears earlier)' } },
    },
    risk: 'normal',
  },
  { name: 'go_back', description: 'Go back in the tab history.', inputSchema: { type: 'object', properties: {} }, risk: 'normal' },
  { name: 'go_forward', description: 'Go forward in the tab history.', inputSchema: { type: 'object', properties: {} }, risk: 'normal' },
  {
    name: 'new_tab',
    description: 'Open a new tab, optionally navigating to a URL, and make it the target of subsequent commands.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
    risk: 'normal',
  },
  {
    name: 'switch_tab',
    description: 'Switch to a tab by id (get ids from list_tabs).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    risk: 'normal',
  },
  { name: 'close_tab', description: 'Close a tab by id.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, risk: 'normal' },
  { name: 'list_tabs', description: 'List open tabs (id, title, url, active).', inputSchema: { type: 'object', properties: {} }, risk: 'normal' },
  {
    name: 'download_file',
    description: 'Download a file from an http(s) URL via the browser download manager.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    risk: 'normal',
  },
  {
    name: 'upload_file',
    description: 'Attach a local file to a file input. In Attach Mode the file must exist on the same machine as Chrome.',
    inputSchema: {
      type: 'object',
      properties: { element: { type: 'integer' }, selector: { type: 'string' }, path: { type: 'string', description: 'Absolute local file path' } },
      required: ['path'],
    },
    risk: 'normal',
  },
  {
    name: 'get_console_logs',
    description: 'Get recent console messages of the current tab (attaches the Chrome debugger on first use in Attach Mode).',
    inputSchema: { type: 'object', properties: {} },
    risk: 'normal',
  },
  {
    name: 'get_network_log',
    description: 'Get recent network requests (url, method, status) of the current tab.',
    inputSchema: { type: 'object', properties: {} },
    risk: 'normal',
  },
  {
    name: 'execute_js',
    description: 'HIGH RISK: evaluate arbitrary JavaScript in the page and return the JSON value. Disabled unless the user enabled it in settings.',
    inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
    risk: 'high',
  },
  {
    name: 'request_permission',
    description: 'Ask the user for permission before doing something sensitive or destructive. Describe exactly what you want to do and why. Returns granted true/false.',
    inputSchema: { type: 'object', properties: { reason: { type: 'string', description: 'What you want to do and why' } }, required: ['reason'] },
    risk: 'normal',
  },
];

export const TOOL_MAP: Map<string, ToolDefinition> = new Map(TOOL_DEFINITIONS.map((t) => [t.name, t]));
