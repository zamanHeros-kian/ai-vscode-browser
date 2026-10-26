/**
 * The AI tool-calling loop: sends the task + tool schema to the configured
 * provider, executes every tool_use through the guarded ToolExecutor, feeds
 * results back, and stops when the model stops calling tools, hits the step
 * budget, or the user pauses/stops.
 */
import { ChatMessage, ChatProvider, ProviderResponse } from './types';
import { ToolExecutor, RunContext } from '../tools/executor';
import { Bus } from '../bus';
import { ToolExecutionResult } from '../drivers/types';

export const SYSTEM_PROMPT = `You are an AI browsing assistant operating a real web browser on the user's behalf from VS Code.

Rules:
- Look at get_interactive_elements (or find_element) before clicking or typing so you act on real elements by index.
- Read pages with get_page_text; use screenshot when layout matters.
- Prefer element indexes over CSS selectors; use x/y only as a last resort.
- After clicking, re-read the page (URL/text/elements) before deciding the next step.
- wait_for is useful right after navigate or click when content loads asynchronously.
- The user's guardrails may block domains or sensitive fields; if an action is denied or blocked, do NOT retry it — adapt or finish.
- Never try to bypass security prompts, rate limits or the block list.
- Use request_permission when you are about to do something the user might not expect.
- When the task is complete, reply with a short summary. When you cannot proceed, say what blocked you.`;

export interface TaskRunResult {
  summary: string;
  steps: number;
  stopped: boolean;
  usage: { inputTokens: number; outputTokens: number };
}

export class TaskLoop {
  constructor(
    private deps: {
      provider: ChatProvider;
      executor: ToolExecutor;
      bus: Bus;
      maxSteps: number;
      model: string;
      gate: { waitIfPaused(signal: AbortSignal): Promise<void> };
    }
  ) {}

  async run(task: string, signal: AbortSignal): Promise<TaskRunResult> {
    const { provider, executor, bus, gate } = this.deps;
    const messages: ChatMessage[] = [{ role: 'user', content: task }];
    const usage = { inputTokens: 0, outputTokens: 0 };
    let finalText = '';

    for (let step = 1; step <= this.deps.maxSteps; step++) {
      if (signal.aborted) {
        bus.setStatus({ state: 'stopped', detail: 'Stopped by you.' });
        return { summary: finalText || 'Stopped by the user.', steps: step - 1, stopped: true, usage };
      }
      await gate.waitIfPaused(signal);
      if (signal.aborted) {
        bus.setStatus({ state: 'stopped', detail: 'Stopped by you.' });
        return { summary: finalText || 'Stopped by the user.', steps: step - 1, stopped: true, usage };
      }

      bus.setStatus({ state: 'browsing', detail: `Thinking (step ${step}/${this.deps.maxSteps})…` });
      let res: ProviderResponse;
      try {
        res = await provider.complete(
          { system: SYSTEM_PROMPT, messages, tools: executor.definitionsForModel(), model: this.deps.model },
          signal
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        bus.log({ kind: 'error', text: `LLM error: ${msg}` });
        bus.setStatus({ state: 'paused', detail: `LLM error: ${msg}` });
        return { summary: `LLM error: ${msg}`, steps: step - 1, stopped: true, usage };
      }
      usage.inputTokens += res.usage?.inputTokens ?? 0;
      usage.outputTokens += res.usage?.outputTokens ?? 0;

      if (res.text) {
        finalText = res.text;
        bus.log({ kind: 'info', text: res.text.length > 400 ? res.text.slice(0, 400) + '…' : res.text });
      }

      if (res.toolCalls.length === 0) {
        bus.setStatus({ state: 'connected', detail: 'Task finished.' });
        return { summary: finalText || 'Task finished (no response text).', steps: step, stopped: false, usage };
      }

      messages.push({ role: 'assistant', content: res.text ?? '', toolCalls: res.toolCalls });

      for (const call of res.toolCalls) {
        if (signal.aborted) {
          messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: 'cancelled', isError: true });
          continue;
        }
        await gate.waitIfPaused(signal);
        if (signal.aborted) {
          messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: 'cancelled', isError: true });
          continue;
        }
        let args: unknown = {};
        try {
          args = call.arguments ? JSON.parse(call.arguments) : {};
        } catch {
          messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: 'Invalid JSON arguments.', isError: true });
          continue;
        }

        const ctx: RunContext = { signal, actor: 'ai' };
        let result: ToolExecutionResult;
        try {
          result = await executor.run(call.name, args, ctx);
        } catch (e) {
          result = { ok: false, error: e instanceof Error ? e.message : String(e) };
        }

        const payload: Record<string, unknown> = { ok: result.ok };
        if (result.error) {
          payload.error = result.error;
        }
        if (result.data !== undefined) {
          payload.data = result.data;
        }
        let content = JSON.stringify(payload);
        if (content.length > 32_000) {
          content = content.slice(0, 32_000) + '…[truncated]';
        }
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          content,
          isError: !result.ok,
          // show the model the current screenshot only when it asked for one
          jpegBase64: call.name === 'screenshot' && result.screenshotBase64 ? result.screenshotBase64 : undefined,
        });
      }
    }

    bus.setStatus({ state: 'paused', detail: `Step budget (${this.deps.maxSteps}) reached.` });
    return {
      summary: finalText || `Stopped after ${this.deps.maxSteps} steps without finishing the task.`,
      steps: this.deps.maxSteps,
      stopped: true,
      usage,
    };
  }
}
