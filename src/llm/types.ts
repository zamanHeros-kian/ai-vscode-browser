import { ToolDefinition } from '../tools/schema';

export interface ToolCallReq {
  id: string;
  name: string;
  /** JSON-encoded arguments as produced by the provider */
  arguments: string;
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCallReq[] }
  | { role: 'tool'; toolCallId: string; toolName?: string; content: string; isError?: boolean; jpegBase64?: string };

export interface ProviderRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  model: string;
  maxTokens?: number;
}

export interface ProviderResponse {
  text?: string;
  toolCalls: ToolCallReq[];
  usage?: { inputTokens?: number; outputTokens?: number };
  stopReason?: string;
  raw?: unknown;
}

export interface ChatProvider {
  readonly name: string;
  complete(req: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse>;
}

export class ProviderError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
    this.name = 'ProviderError';
  }
}
