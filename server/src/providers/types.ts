export type ProviderId = 'ollama' | 'nvidia';
export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }
export interface ProviderConfig { provider: ProviderId; model: string; apiKey?: string }
export interface CallOptions { signal?: AbortSignal; timeoutMs?: number; maxTokens?: number; temperature?: number }
export interface Completion { text: string; truncated: boolean }
export interface TestResult { ok: boolean; provider: ProviderId; model: string; modelAvailable?: boolean; message: string }

/** Everything a provider must implement. Business logic (prompts, chunking) never touches HTTP details. */
export interface AiProvider {
  readonly id: ProviderId;
  readonly model: string;
  /** Streams plain text deltas. */
  stream(messages: ChatMessage[], opts?: CallOptions): AsyncGenerator<string, void, void>;
  /** One-shot completion; `truncated` is true when the model hit the token limit. */
  complete(messages: ChatMessage[], opts?: CallOptions): Promise<Completion>;
  test(signal?: AbortSignal): Promise<TestResult>;
}
