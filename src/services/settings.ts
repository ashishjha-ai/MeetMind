/**
 * AI provider settings. STORAGE: chrome.storage.local on THIS device (profile of this browser).
 * It is NOT encrypted by Chrome and can be read by malware running as the user or by someone with access to the browser profile.
 * The key is sent only to the local MeetMind server (127.0.0.1) as a request header, which forwards it to NVIDIA for that request
 * and keeps nothing. It is never sent to any other service.
 */
export type ProviderId = 'nvidia' | 'ollama';
export interface AiSettings { provider: ProviderId; nvidiaModel: string; ollamaModel: string; nvidiaKey: string }
export const NVIDIA_DEFAULT_MODEL = 'meta/llama-3.1-8b-instruct';
export const OLLAMA_DEFAULT_MODEL = 'qwen2.5:3b';
const KEY = 'mm_ai_settings';
const DEFAULTS: AiSettings = { provider: 'ollama', nvidiaModel: NVIDIA_DEFAULT_MODEL, ollamaModel: OLLAMA_DEFAULT_MODEL, nvidiaKey: '' };

export async function loadAiSettings(): Promise<AiSettings> {
  const v = (await chrome.storage.local.get(KEY))[KEY] as Partial<AiSettings> | undefined;
  const provider: ProviderId = v?.provider === 'nvidia' ? 'nvidia' : 'ollama';
  return {
    provider,
    nvidiaModel: typeof v?.nvidiaModel === 'string' && v.nvidiaModel ? v.nvidiaModel : DEFAULTS.nvidiaModel,
    ollamaModel: typeof v?.ollamaModel === 'string' && v.ollamaModel ? v.ollamaModel : DEFAULTS.ollamaModel,
    nvidiaKey: typeof v?.nvidiaKey === 'string' ? v.nvidiaKey : '',
  };
}
export async function saveAiSettings(s: AiSettings) { await chrome.storage.local.set({ [KEY]: s }); }
/** Deletes the key from storage. With no key, NVIDIA calls are refused (client and server). */
export async function removeNvidiaKey(): Promise<AiSettings> {
  const next = { ...(await loadAiSettings()), nvidiaKey: '' };
  await saveAiSettings(next); return next;
}
export const activeModel = (s: AiSettings) => (s.provider === 'nvidia' ? s.nvidiaModel : s.ollamaModel);
export const keyLooksValid = (k: string) => /^nvapi-[A-Za-z0-9_-]{20,}$/.test(k.trim());

/** Headers for AI requests. The key header is only present for the NVIDIA provider and only when a key exists. */
export function headersFor(s: AiSettings): Record<string, string> {
  const h: Record<string, string> = { 'X-MM-Provider': s.provider, 'X-MM-Model': activeModel(s) };
  if (s.provider === 'nvidia' && s.nvidiaKey) h['X-MM-Key'] = s.nvidiaKey;
  return h;
}
