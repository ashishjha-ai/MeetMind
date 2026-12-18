import type { AiProvider, ChatMessage, ProviderConfig, ProviderId } from './types';
import { NvidiaProvider, NVIDIA_DEFAULT_MODEL } from './nvidia';
import { OllamaProvider } from './ollama';
import { ProviderError } from './errors';
export * from './types'; export { ProviderError } from './errors';
export { NvidiaProvider, NVIDIA_DEFAULT_MODEL } from './nvidia'; export { OllamaProvider } from './ollama';

type Headers = Record<string, string | string[] | undefined>;
const one = (h: Headers, k: string) => { const v = h[k]; return (Array.isArray(v) ? v[0] : v)?.trim() || ''; };
/** Model IDs are plain names like "meta/llama-3.1-8b-instruct"; reject anything else (header injection / path tricks). */
const MODEL_RE = /^[A-Za-z0-9._:/-]{1,120}$/;

/**
 * Provider settings come from the per-request headers the extension sends (the key lives on the user's device and is
 * only forwarded for that request). Server env only supplies defaults for the non-secret parts.
 */
export function resolveConfig(h: Headers, env: NodeJS.ProcessEnv = process.env): ProviderConfig {
  const asked = one(h, 'x-mm-provider') || env.AI_PROVIDER || 'ollama';
  const provider: ProviderId = asked === 'nvidia' ? 'nvidia' : 'ollama';
  const reqModel = one(h, 'x-mm-model');
  if (reqModel && !MODEL_RE.test(reqModel)) throw new ProviderError('bad_request', 'Invalid model name.', 400);
  if (provider === 'nvidia') return { provider, model: reqModel || env.NVIDIA_MODEL || NVIDIA_DEFAULT_MODEL, apiKey: one(h, 'x-mm-key') };
  return { provider, model: reqModel || env.OLLAMA_MODEL || 'qwen2.5:3b' };
}

export function createProvider(cfg: ProviderConfig): AiProvider {
  return cfg.provider === 'nvidia' ? new NvidiaProvider(cfg.model, cfg.apiKey ?? '') : new OllamaProvider(cfg.model);
}

const SYSTEM = `You are MeetMind AI, an assistant inside a meeting-recording browser extension.
Answer clearly and concisely. If the user attached a transcript, page text or other context, ground your answer in it and say so when the context does not contain the answer. Never invent names, deadlines, decisions or quotes. If no context is attached, answer from general knowledge. Reply in the language the user writes in (Hinglish if they write Hinglish).`;
export const MAX_CONTEXT = 24000;
export function buildMessages(messages: { role: string; content: string }[], context?: string | null): ChatMessage[] {
  const sys = typeof context === 'string' && context ? `${SYSTEM}\n\n--- USER-ATTACHED CONTEXT (may be truncated) ---\n${context.slice(-MAX_CONTEXT)}\n--- END CONTEXT ---` : SYSTEM;
  const hist = (Array.isArray(messages) ? messages : []).filter((m) => !!m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string').slice(-20) as ChatMessage[];
  return [{ role: 'system', content: sys }, ...hist];
}
