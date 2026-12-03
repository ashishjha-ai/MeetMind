import type { AiProvider, CallOptions, ChatMessage, Completion, TestResult } from './types';
import { ProviderError, fromHttp, fromNetwork } from './errors';
import { parseSse } from './sse';

/** Hosted NVIDIA API Catalog endpoint (OpenAI-compatible: POST /chat/completions, GET /models, Bearer nvapi-… key). */
export const NVIDIA_BASE = 'https://integrate.api.nvidia.com/v1';
export const NVIDIA_DEFAULT_MODEL = 'meta/llama-3.1-8b-instruct';
const DEFAULT_MAX_TOKENS = 1024;
const HARD_MAX_TOKENS = 4096; // response-size limit

export class NvidiaProvider implements AiProvider {
  readonly id = 'nvidia' as const;
  constructor(readonly model: string, private apiKey: string, private base = process.env.NVIDIA_BASE_URL || NVIDIA_BASE) {
    if (!apiKey) throw new ProviderError('no_key', 'No NVIDIA API key. Open AI Settings and add your key.', 401);
  }
  /** Key is only placed in this header, for this one request. Never logged, never stored. */
  private headers() { return { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` }; }
  private body(messages: ChatMessage[], o: CallOptions, stream: boolean) {
    return JSON.stringify({ model: this.model, messages, stream, temperature: o.temperature ?? 0.4, max_tokens: Math.min(o.maxTokens ?? DEFAULT_MAX_TOKENS, HARD_MAX_TOKENS) });
  }
  private signal(o: CallOptions) {
    const t = AbortSignal.timeout(o.timeoutMs ?? 60_000);
    return o.signal ? AbortSignal.any([t, o.signal]) : t;
  }
  private async call(path: string, init: RequestInit, o: CallOptions): Promise<Response> {
    let res: Response;
    try { res = await fetch(this.base + path, { ...init, signal: this.signal(o) }); }
    catch (e) { throw fromNetwork('nvidia', e, !!o.signal?.aborted); }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw fromHttp('nvidia', res.status, res.status === 400 || res.status === 422 ? t : '');
    }
    return res;
  }
  async *stream(messages: ChatMessage[], o: CallOptions = {}) {
    const res = await this.call('/chat/completions', { method: 'POST', headers: this.headers(), body: this.body(messages, o, true) }, { timeoutMs: 120_000, ...o });
    if (!res.body) throw new ProviderError('empty', 'NVIDIA returned no data.');
    let any = false;
    try {
      for await (const ev of parseSse(res.body as unknown as AsyncIterable<Uint8Array>)) {
        if (ev.delta) { any = true; yield ev.delta; }
        if (ev.finish === 'length') yield '\n\n[Reply cut off: token limit reached.]';
      }
    } catch (e) { if (e instanceof ProviderError) throw e; throw fromNetwork('nvidia', e, !!o.signal?.aborted); }
    if (!any) throw new ProviderError('empty', 'The model returned an empty reply.');
  }
  async complete(messages: ChatMessage[], o: CallOptions = {}): Promise<Completion> {
    const res = await this.call('/chat/completions', { method: 'POST', headers: this.headers(), body: this.body(messages, o, false) }, o);
    const j = await res.json().catch(() => null) as { choices?: { message?: { content?: string }; finish_reason?: string }[] } | null;
    const c = j?.choices?.[0];
    if (!c || typeof c.message?.content !== 'string') throw new ProviderError('malformed', 'NVIDIA sent a response in an unexpected format.');
    const text = c.message.content.trim();
    if (!text) throw new ProviderError('empty', 'The model returned an empty reply.');
    return { text, truncated: c.finish_reason === 'length' };
  }
  async test(signal?: AbortSignal): Promise<TestResult> {
    const base = { provider: 'nvidia' as const, model: this.model };
    // 1) authenticate + see which models this account can use
    const res = await this.call('/models', { method: 'GET', headers: this.headers() }, { timeoutMs: 15_000, signal });
    const j = await res.json().catch(() => null) as { data?: { id?: string }[] } | null;
    const ids = Array.isArray(j?.data) ? j!.data!.map((m) => m.id).filter((x): x is string => typeof x === 'string') : null;
    if (ids && ids.length && !ids.includes(this.model)) {
      return { ...base, ok: false, modelAvailable: false, message: `Key works, but model "${this.model}" is not in the list your account can use. Choose another model.` };
    }
    // 2) a 1-token chat request proves the model really answers chat completions
    await this.complete([{ role: 'user', content: 'Reply with: ok' }], { maxTokens: 8, timeoutMs: 30_000, signal });
    return { ...base, ok: true, modelAvailable: true, message: `Connected. Model "${this.model}" answered a test request.` };
  }
  /** Model IDs visible to this key (for the settings dropdown). */
  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await this.call('/models', { method: 'GET', headers: this.headers() }, { timeoutMs: 15_000, signal });
    const j = await res.json().catch(() => null) as { data?: { id?: string }[] } | null;
    return (j?.data ?? []).map((m) => m.id).filter((x): x is string => typeof x === 'string').sort();
  }
}
