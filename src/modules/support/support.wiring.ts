import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { GeminiClient } from './llm.gemini.js';
import { runSupportAgent } from './support.agent.js';
import { verifyAnswer } from './support.guard.js';
import type { SupportDeps } from './support.service.js';

let override: SupportDeps | undefined;
let cached: SupportDeps | undefined;

/** Lets tests replace the AI. Pass undefined to go back to the real configuration. */
export function setSupportDeps(deps: SupportDeps | undefined): void {
  override = deps;
}

export function createDeps(client: ConstructorParameters<typeof GeminiClient>[0]): SupportDeps {
  const llm = new GeminiClient(client);
  return {
    generate: async ({ customerId, question, facts }) => {
      const output = await runSupportAgent({ llm, customerId, question, orderId: facts.orderId });
      return { text: output.text, toolsUsed: output.toolsUsed, toolResults: output.toolResults };
    },
    verify: (generated, facts, question) =>
      verifyAnswer({ answer: generated.text, question, facts, toolResults: generated.toolResults }),
  };
}

/** The AI is used only when a provider and a key are configured. Otherwise answers come from the database. */
export function getSupportDeps(): SupportDeps {
  if (override) return override;
  if (cached) return cached;

  if (env.LLM_PROVIDER === 'gemini' && env.LLM_API_KEY) {
    cached = createDeps({ apiKey: env.LLM_API_KEY, model: env.LLM_MODEL, timeoutMs: env.LLM_TIMEOUT_MS });
    logger.info({ model: env.LLM_MODEL }, 'Support assistant: Gemini enabled');
  } else {
    cached = {};
    logger.info('Support assistant: no LLM configured, answering from the database only');
  }
  return cached;
}