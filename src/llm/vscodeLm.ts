/**
 * Zero-config LLM provider backed by VS Code's built-in Language Model API
 * (vscode.lm). Uses whatever chat models the workbench exposes — typically
 * GitHub Copilot Chat — with no API key. Text-only: screenshots attached to
 * tool results are replaced by a note pointing the model at get_page_text.
 */
import * as vscode from 'vscode';
import { ChatMessage, ChatProvider, ProviderRequest, ProviderResponse, ProviderError } from './types';

export class VscodeLmProvider implements ChatProvider {
  readonly name = 'vscode';

  async complete(req: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse> {
    // ---- model selection ----
    const models = await vscode.lm.selectChatModels({});
    if (models.length === 0) {
      throw new ProviderError(
        'No VS Code chat model is available. Enable GitHub Copilot Chat (or another language-model extension), or switch aiBrowserControl.llm.provider to anthropic/openai-compatible/ollama.'
      );
    }
    // A model hint from settings (llm.model) wins over the copilot default.
    let model: vscode.LanguageModelChat | undefined;
    const hint = req.model?.trim().toLowerCase();
    if (hint) {
      model = models.find((m) =>
        m.id.toLowerCase().includes(hint) ||
        m.family.toLowerCase().includes(hint) ||
        m.name.toLowerCase().includes(hint)
      );
    }
    model ??= models.find((m) => m.vendor === 'copilot') ?? models[0];

    // ---- message conversion (the LM API has no system role; prepend it as a user message) ----
    const messages: vscode.LanguageModelChatMessage[] = [
      vscode.LanguageModelChatMessage.User(req.system),
    ];
    for (const m of req.messages) {
      if (m.role === 'system') {
        continue;
      }
      if (m.role === 'user') {
        messages.push(vscode.LanguageModelChatMessage.User(m.content));
      } else if (m.role === 'assistant') {
        const parts: Array<vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart> = [];
        if (m.content) {
          parts.push(new vscode.LanguageModelTextPart(m.content));
        }
        for (const tc of m.toolCalls ?? []) {
          let input: object = {};
          try {
            const parsed: unknown = JSON.parse(tc.arguments || '{}');
            if (parsed !== null && typeof parsed === 'object') {
              input = parsed as object;
            }
          } catch {
            input = {};
          }
          parts.push(new vscode.LanguageModelToolCallPart(tc.id, tc.name, input));
        }
        messages.push(vscode.LanguageModelChatMessage.Assistant(parts));
      } else {
        // tool result — must arrive as a User message with a ToolResultPart
        let text = m.content;
        if (m.jpegBase64) {
          text += '\n[Screenshot captured — see the AI Browser panel; images are not supported by the VS Code LM API, describe what you need via get_page_text instead.]';
        }
        messages.push(
          vscode.LanguageModelChatMessage.User([
            new vscode.LanguageModelToolResultPart(m.toolCallId, [new vscode.LanguageModelTextPart(text)]),
          ])
        );
      }
    }

    const tools: vscode.LanguageModelChatTool[] = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as object,
    }));

    // ---- cancellation: bridge the outer AbortSignal into a CancellationTokenSource ----
    const cts = new vscode.CancellationTokenSource();
    const onOuterAbort = () => cts.cancel();
    signal.addEventListener('abort', onOuterAbort, { once: true });

    try {
      const res = await model.sendRequest(messages, {
        tools,
        justification: 'AI Browser Control needs the model to drive the browser tools for the user-requested task.',
      }, cts.token);

      let text = '';
      const toolCalls: ProviderResponse['toolCalls'] = [];
      for await (const part of res.stream) {
        if (part instanceof vscode.LanguageModelTextPart) {
          text += part.value;
        } else if (part instanceof vscode.LanguageModelToolCallPart) {
          toolCalls.push({ id: part.callId, name: part.name, arguments: JSON.stringify(part.input ?? {}) });
        }
      }
      return { text: text || undefined, toolCalls, usage: {}, stopReason: undefined };
    } catch (err) {
      if (signal.aborted) {
        throw new ProviderError('cancelled');
      }
      if (err instanceof vscode.LanguageModelError) {
        throw new ProviderError(`VS Code LM error (${err.code}): ${err.message}`);
      }
      throw new ProviderError(`VS Code LM request failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      signal.removeEventListener('abort', onOuterAbort);
      cts.dispose();
    }
  }
}

/** True when the workbench exposes at least one chat model (e.g. Copilot Chat is active). */
export async function vscodeLmAvailable(): Promise<boolean> {
  try {
    const models = await vscode.lm.selectChatModels({});
    return models.length >= 1;
  } catch {
    return false;
  }
}
