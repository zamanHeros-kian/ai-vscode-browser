/**
 * Pluggable LLM providers, plain fetch — no SDKs. Supported:
 *  - anthropic          (api.anthropic.com/v1/messages)
 *  - openai             (api.openai.com/v1/chat/completions)
 *  - openai-compatible  (any OpenAI-style gateway; set llm.baseUrl)
 *  - ollama             (127.0.0.1:11434/api/chat)
 */
import { ProviderError, ChatMessage, ChatProvider, ProviderRequest, ProviderResponse } from './types';
import { ToolDefinition } from '../tools/schema';

const DEFAULT_TIMEOUT_MS = 120_000;

async function postJson(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal): Promise<any> {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  signal.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new ProviderError(`LLM API error ${res.status}: ${text.slice(0, 400)}`, res.status);
    }
    return await res.json();
  } catch (e) {
    if (signal.aborted) {
      throw new ProviderError('cancelled');
    }
    if (e instanceof ProviderError) {
      throw e;
    }
    throw new ProviderError(`LLM request failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onOuterAbort);
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + `\n…[truncated ${text.length - max} chars]` : text;
}

// ---------------------------------------------------------------- Anthropic

export class AnthropicProvider implements ChatProvider {
  readonly name = 'anthropic';
  constructor(private apiKey: string, private baseUrl: string) {}

  async complete(req: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse> {
    const messages: unknown[] = [];
    const pendingToolResults: unknown[] = [];
    const flushToolResults = () => {
      if (pendingToolResults.length > 0) {
        messages.push({ role: 'user', content: pendingToolResults.splice(0) });
      }
    };
    for (const m of req.messages) {
      if (m.role === 'system') {
        continue; // handled via top-level system
      }
      if (m.role === 'user') {
        flushToolResults();
        messages.push({ role: 'user', content: m.content });
      } else if (m.role === 'assistant') {
        flushToolResults();
        const blocks: unknown[] = [];
        if (m.content) {
          blocks.push({ type: 'text', text: m.content });
        }
        for (const tc of m.toolCalls ?? []) {
          let input: unknown = {};
          try {
            input = JSON.parse(tc.arguments || '{}');
          } catch {
            input = {};
          }
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
        }
        messages.push({ role: 'assistant', content: blocks });
      } else {
        // tool result; Anthropic wants tool_result blocks inside a user message
        const content: unknown[] = [{ type: 'text', text: truncate(m.content, 32_000) }];
        if (m.jpegBase64) {
          content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: m.jpegBase64 } });
        }
        pendingToolResults.push({
          type: 'tool_result',
          tool_use_id: m.toolCallId,
          content,
          is_error: m.isError === true,
        });
      }
    }
    flushToolResults();

    const tools = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }));

    const body = {
      model: req.model,
      max_tokens: req.maxTokens ?? 8192,
      system: req.system,
      messages,
      tools,
    };
    const json = await postJson(`${this.baseUrl || 'https://api.anthropic.com'}/v1/messages`, {
      'x-api-key': this.apiKey,
      'anthropic-version': '2023-06-01',
    }, body, signal);

    let text: string | undefined;
    const toolCalls: ProviderResponse['toolCalls'] = [];
    for (const block of json.content ?? []) {
      if (block.type === 'text') {
        text = (text ? text + '\n' : '') + block.text;
      } else if (block.type === 'tool_use') {
        toolCalls.push({ id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) });
      }
    }
    return {
      text,
      toolCalls,
      usage: { inputTokens: json.usage?.input_tokens, outputTokens: json.usage?.output_tokens },
      stopReason: json.stop_reason,
    };
  }
}

// ---------------------------------------------------------------- OpenAI (+ compatible)

export class OpenAIProvider implements ChatProvider {
  readonly name: string;
  constructor(private apiKey: string, private baseUrl: string, name = 'openai') {
    this.name = name;
  }

  async complete(req: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse> {
    const messages: unknown[] = [{ role: 'system', content: req.system }];
    for (const m of req.messages) {
      if (m.role === 'system') {
        continue;
      }
      if (m.role === 'user') {
        messages.push({ role: 'user', content: m.content });
      } else if (m.role === 'assistant') {
        messages.push({
          role: 'assistant',
          content: m.content || null,
          ...(m.toolCalls && m.toolCalls.length > 0
            ? {
                tool_calls: m.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: tc.arguments || '{}' },
                })),
              }
            : {}),
        });
      } else {
        if (m.jpegBase64) {
          messages.push({
            role: 'tool',
            tool_call_id: m.toolCallId,
            content: [
              { type: 'text', text: truncate(m.content, 32_000) },
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${m.jpegBase64}` } },
            ],
          });
        } else {
          messages.push({ role: 'tool', tool_call_id: m.toolCallId, content: truncate(m.content, 32_000) });
        }
      }
    }
    const tools = req.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    const body = { model: req.model, messages, tools, max_tokens: req.maxTokens ?? 8192 };
    const json = await postJson(`${this.baseUrl || 'https://api.openai.com/v1'}/chat/completions`, {
      authorization: `Bearer ${this.apiKey}`,
    }, body, signal);
    const msg = json.choices?.[0]?.message ?? {};
    const toolCalls = (msg.tool_calls ?? []).map((tc: any, i: number) => ({
      id: tc.id || `call_${i}`,
      name: tc.function?.name ?? '',
      arguments: tc.function?.arguments ?? '{}',
    }));
    return {
      text: typeof msg.content === 'string' ? msg.content : undefined,
      toolCalls,
      usage: { inputTokens: json.usage?.prompt_tokens, outputTokens: json.usage?.completion_tokens },
      stopReason: json.choices?.[0]?.finish_reason,
    };
  }
}

// ---------------------------------------------------------------- Ollama

export class OllamaProvider implements ChatProvider {
  readonly name = 'ollama';
  constructor(private baseUrl: string) {}

  async complete(req: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse> {
    const messages: unknown[] = [{ role: 'system', content: req.system }];
    for (const m of req.messages) {
      if (m.role === 'system') {
        continue;
      }
      if (m.role === 'user') {
        messages.push({ role: 'user', content: m.content });
      } else if (m.role === 'assistant') {
        messages.push({
          role: 'assistant',
          content: m.content || '',
          ...(m.toolCalls && m.toolCalls.length > 0
            ? {
                tool_calls: m.toolCalls.map((tc) => {
                  let args: unknown = {};
                  try {
                    args = JSON.parse(tc.arguments || '{}');
                  } catch {
                    args = {};
                  }
                  return { function: { name: tc.name, arguments: args } };
                }),
              }
            : {}),
        });
      } else {
        messages.push({ role: 'tool', tool_name: m.toolName, tool_call_id: m.toolCallId, content: truncate(m.content, 32_000) });
      }
    }
    const tools = req.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    const body = { model: req.model, messages, tools, stream: false };
    const json = await postJson(`${this.baseUrl || 'http://127.0.0.1:11434'}/api/chat`, {}, body, signal);
    const msg = json.message ?? {};
    const toolCalls = (msg.tool_calls ?? []).map((tc: any, i: number) => ({
      id: `ollama_${i}`,
      name: tc.function?.name ?? '',
      arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
    }));
    return {
      text: typeof msg.content === 'string' && msg.content ? msg.content : undefined,
      toolCalls,
      usage: { inputTokens: json.prompt_eval_count, outputTokens: json.eval_count },
      stopReason: json.done ? 'stop' : undefined,
    };
  }
}

export function makeProvider(providerId: string, apiKey: string, baseUrl: string): ChatProvider {
  switch (providerId) {
    case 'anthropic':
      if (!apiKey) {
        throw new ProviderError('No API key set. Run "AI Browser: Set LLM API Key…" (Anthropic).');
      }
      return new AnthropicProvider(apiKey, baseUrl);
    case 'openai':
      if (!apiKey) {
        throw new ProviderError('No API key set. Run "AI Browser: Set LLM API Key…" (OpenAI).');
      }
      return new OpenAIProvider(apiKey, baseUrl || 'https://api.openai.com/v1');
    case 'openai-compatible':
      if (!baseUrl) {
        throw new ProviderError('openai-compatible needs "aiBrowserControl.llm.baseUrl".');
      }
      return new OpenAIProvider(apiKey || 'none', baseUrl, 'openai-compatible');
    case 'ollama':
      return new OllamaProvider(baseUrl);
    default:
      throw new ProviderError(`Unknown provider: ${providerId}`);
  }
}
