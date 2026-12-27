import { logger } from '../../config/logger.js';

/** The parts of a Gemini message that matter here. Unknown fields (such as thoughtSignature) are kept as they are. */
export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
  [key: string]: unknown;
}

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

export interface ToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmRequest {
  system: string;
  contents: GeminiContent[];
  tools: ToolDeclaration[];
  /** Require the model to call a tool in this turn instead of answering directly. */
  forceTool: boolean;
}

/** Anything that can take a conversation and return the model's next message. */
export interface LlmClient {
  generate(request: LlmRequest): Promise<GeminiContent>;
}

interface GeminiOptions {
  apiKey: string;
  model: string;
  timeoutMs: number;
  baseUrl?: string;
}

interface GeminiResponse {
  candidates?: { content?: GeminiContent; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
}

/** Talks to Google's Gemini API over plain HTTPS (generateContent with function calling). */
export class GeminiClient implements LlmClient {
  private readonly baseUrl: string;

  constructor(private readonly options: GeminiOptions) {
    this.baseUrl = (options.baseUrl ?? 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
  }

  async generate(request: LlmRequest): Promise<GeminiContent> {
    const url = `${this.baseUrl}/v1beta/models/${encodeURIComponent(this.options.model)}:generateContent`;

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.options.apiKey },
      signal: AbortSignal.timeout(this.options.timeoutMs),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: request.system }] },
        contents: request.contents,
        tools: [{ functionDeclarations: request.tools }],
        toolConfig: { functionCallingConfig: { mode: request.forceTool ? 'ANY' : 'AUTO' } },
        generationConfig: { temperature: 0, maxOutputTokens: 1024 },
      }),
    });

    if (!response.ok) {
      // The API key is in a header, never in the URL or body, so the response text is safe to log.
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      logger.warn({ status: response.status, detail }, 'Gemini request failed');
      throw new Error(`Gemini returned HTTP ${response.status}`);
    }

    const data = (await response.json()) as GeminiResponse;
    const candidate = data.candidates?.[0];
    if (!candidate?.content?.parts?.length) {
      throw new Error(
        `Gemini returned no content (${data.promptFeedback?.blockReason ?? candidate?.finishReason ?? 'unknown reason'})`,
      );
    }
    return { role: 'model', parts: candidate.content.parts };
  }
}