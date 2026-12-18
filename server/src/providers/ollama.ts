import type { AiProvider, CallOptions, ChatMessage, Completion, TestResult } from './types';
import { ProviderError, fromHttp, fromNetwork } from './errors';

export class OllamaProvider implements AiProvider {
  readonly id = 'ollama' as const;
  constructor(readonly model: string, private base = process.env.OLLAMA_URL || 'http://127.0.0.1:11434') {}
  private signal(o: CallOptions) { const t = AbortSignal.timeout(o.timeoutMs ?? 60_000); return o.signal ? AbortSignal.any([t, o.signal]) : t; }
  private async call(body: object, o: CallOptions): Promise<Response> {
    let res: Response;
    try { res = await fetch(`${this.base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: this.signal(o) }); }
    catch (e) { throw fromNetwork('ollama', e, !!o.signal?.aborted); }
    if (!res.ok) { const t = await res.json().catch(() => ({})) as { error?: string }; throw t.error ? new ProviderError(res.status === 404 ? 'model_unavailable' : 'upstream', `Ollama: ${t.error}`, res.status) : fromHttp('ollama', res.status); }
    return res;
  }
  private opts(o: CallOptions) { return { temperature: o.temperature ?? 0.4, num_predict: Math.min(o.maxTokens ?? 1024, 4096), num_ctx: 8192 }; }
  async *stream(messages: ChatMessage[], o: CallOptions = {}) {
    const res = await this.call({ model: this.model, stream: true, messages, options: this.opts(o) }, { timeoutMs: 120_000, ...o });
    const dec = new TextDecoder(); let buf = ''; let any = false;
    const take = (l: string): string => {
      if (!l.trim()) return '';
      try {
        const j = JSON.parse(l) as { message?: { content?: string }; error?: string };
        if (j.error) throw new ProviderError('upstream', `Ollama: ${j.error}`, 502);
        return j.message?.content ?? '';
      } catch (e) { if (e instanceof ProviderError) throw e; return ''; } // partial line
    };
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        const lines = buf.split('\n'); buf = lines.pop() ?? '';
        for (const l of lines) { const t = take(l); if (t) { any = true; yield t; } }
      }
      buf += dec.decode();
      const t = take(buf); if (t) { any = true; yield t; } // final line may have no trailing newline
    } catch (e) { if (e instanceof ProviderError) throw e; throw fromNetwork('ollama', e, !!o.signal?.aborted); }
    if (!any) throw new ProviderError('empty', 'The model returned an empty reply.');
  }
  async complete(messages: ChatMessage[], o: CallOptions = {}): Promise<Completion> {
    const res = await this.call({ model: this.model, stream: false, messages, options: this.opts(o) }, o);
    const j = await res.json().catch(() => null) as { message?: { content?: string }; done_reason?: string } | null;
    if (!j || typeof j.message?.content !== 'string') throw new ProviderError('malformed', 'Ollama sent a response in an unexpected format.');
    const text = j.message.content.trim();
    if (!text) throw new ProviderError('empty', 'The model returned an empty reply.');
    return { text, truncated: j.done_reason === 'length' };
  }
  async test(signal?: AbortSignal): Promise<TestResult> {
    const base = { provider: 'ollama' as const, model: this.model };
    let tags: Response;
    try { tags = await fetch(`${this.base}/api/tags`, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000) }); }
    catch (e) { throw fromNetwork('ollama', e, !!signal?.aborted); }
    if (!tags.ok) throw fromHttp('ollama', tags.status);
    const j = await tags.json().catch(() => ({})) as { models?: { name?: string }[] };
    const names = (j.models ?? []).map((m) => m.name);
    if (names.length && !names.some((n) => n === this.model || n === `${this.model}:latest`)) {
      return { ...base, ok: false, modelAvailable: false, message: `Ollama is running but model "${this.model}" is not installed. Run: ollama pull ${this.model}` };
    }
    return { ...base, ok: true, modelAvailable: true, message: `Ollama is running with "${this.model}".` };
  }
}
