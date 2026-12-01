import Anthropic from '@anthropic-ai/sdk';
import { logger } from '../../utils/logger';
import { AppError } from '../../middleware/errorHandler';

/* One forced tool call to Claude, returning the tool's structured input.
   Same models and fallback as Veda. */

const PRIMARY_MODEL = process.env.VEDA_MODEL || 'claude-sonnet-4-5';
const FALLBACK_MODEL = 'claude-haiku-4-5-20251001';

export type AiResult<T> = { data: T; model: string; usage: { input: number; output: number } };

export async function structured<T = any>(opts: {
  system: string; content: any[]; tool: { name: string; description: string; input_schema: any }; maxTokens?: number;
}): Promise<AiResult<T>> {
  if (!process.env.ANTHROPIC_API_KEY) throw new AppError(503, 'AI_UNAVAILABLE', 'AI features are not configured.');
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  let model = PRIMARY_MODEL;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp: any = await client.messages.create({
        model, max_tokens: opts.maxTokens || 4000, system: opts.system,
        messages: [{ role: 'user', content: opts.content }],
        tools: [opts.tool], tool_choice: { type: 'tool', name: opts.tool.name },
      } as any);
      const tu = (resp.content || []).find((b: any) => b.type === 'tool_use' && b.name === opts.tool.name);
      if (!tu) throw new Error('No structured answer returned');
      return { data: tu.input as T, model, usage: { input: resp.usage?.input_tokens || 0, output: resp.usage?.output_tokens || 0 } };
    } catch (e: any) {
      logger.error('AI structured call failed', { model, status: e?.status, message: e?.message, tool: opts.tool.name });
      if (model !== FALLBACK_MODEL && (e?.status === 404 || e?.status === 400 || e?.status === 529)) { model = FALLBACK_MODEL; continue; }
      if (e?.status === 429 || e?.status >= 500) { await new Promise(r => setTimeout(r, 1200 * (attempt + 1))); continue; }
      throw new AppError(503, 'AI_UNAVAILABLE', 'The AI service could not complete this right now. Please try again.');
    }
  }
  throw new AppError(503, 'AI_UNAVAILABLE', 'The AI service is busy. Please try again in a minute.');
}
