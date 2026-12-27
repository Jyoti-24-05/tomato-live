import type { GeminiContent, LlmClient, LlmRequest } from '../../src/modules/support/llm.gemini.js';

type Step = (request: LlmRequest, index: number) => GeminiContent | Promise<GeminiContent>;

/** A scripted stand-in for the model: step N answers call N. Records every request it receives. */
export class ScriptedLlm implements LlmClient {
  readonly requests: LlmRequest[] = [];
  constructor(private readonly steps: Step[]) {}

  async generate(request: LlmRequest): Promise<GeminiContent> {
    // Keep a copy, because the conversation array keeps growing after this call.
    this.requests.push(JSON.parse(JSON.stringify(request)) as LlmRequest);
    const step = this.steps[this.requests.length - 1];
    if (!step) throw new Error('The scripted model ran out of steps');
    return step(request, this.requests.length - 1);
  }
}

export const callTool = (name: string, orderId: string, extra: Record<string, unknown> = {}): GeminiContent => ({
  role: 'model',
  parts: [{ functionCall: { name, args: { order_id: orderId, ...extra } } }],
});

export const say = (text: string): GeminiContent => ({ role: 'model', parts: [{ text }] });