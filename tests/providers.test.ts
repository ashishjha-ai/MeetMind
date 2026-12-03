import { describe, it, expect, vi, afterEach } from 'vitest';
import { NvidiaProvider, OllamaProvider, ProviderError, resolveConfig, createProvider, buildMessages } from '../server/src/providers/index';
import { parseSse } from '../server/src/providers/sse';

const KEY = ['nvapi', 'TESTKEY_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'].join('-'); // fake value, assembled at runtime
const real = globalThis.fetch;
afterEach(() => { globalThis.fetch = real; });
const sse = (...events: (object | string)[]) => new Response(new ReadableStream({ start(c) { const e = new TextEncoder(); for (const ev of events) c.enqueue(e.encode(typeof ev === 'string' ? ev : `data: ${JSON.stringify(ev)}\n\n`)); c.close(); } }), { status: 200 });
const delta = (t: string, finish?: string) => ({ choices: [{ delta: { content: t }, finish_reason: finish ?? null }] });
const mockFetch = (fn: (u: string, init: any) => Response | Promise<Response>) => { const m = vi.fn(async (u: any, init: any) => fn(String(u), init)); globalThis.fetch = m as any; return m; };
async function collect(g: AsyncGenerator<string>) { let o = ''; for await (const d of g) o += d; return o; }

describe('resolveConfig / provider switching', () => {
  it('defaults to Ollama with the env model', () => { expect(resolveConfig({}, { OLLAMA_MODEL: 'm1' } as any)).toEqual({ provider: 'ollama', model: 'm1' }); });
  it('honours env AI_PROVIDER and request headers (headers win)', () => {
    expect(resolveConfig({}, { AI_PROVIDER: 'nvidia' } as any).provider).toBe('nvidia');
    expect(resolveConfig({ 'x-mm-provider': 'ollama' }, { AI_PROVIDER: 'nvidia' } as any).provider).toBe('ollama');
  });
  it('NVIDIA config carries the per-request key and the default model', () => {
    const c = resolveConfig({ 'x-mm-provider': 'nvidia', 'x-mm-key': KEY }, {} as any);
    expect(c).toEqual({ provider: 'nvidia', model: 'meta/llama-3.1-8b-instruct', apiKey: KEY });
  });
  it('rejects malformed model names (no injection through headers)', () => {
    expect(() => resolveConfig({ 'x-mm-model': 'a b;rm' }, {} as any)).toThrow(ProviderError);
  });
  it('NVIDIA without a key refuses to build a provider; Ollama needs no key', () => {
    expect(() => createProvider({ provider: 'nvidia', model: 'x' })).toThrowError(/API key/);
    expect(createProvider({ provider: 'ollama', model: 'x' }).id).toBe('ollama');
  });
  it('buildMessages keeps the last 20 turns and attaches context', () => {
    const m = buildMessages(Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: String(i) })), 'CTX');
    expect(m).toHaveLength(21); expect(m[0].content).toContain('CTX');
  });
});

describe('NvidiaProvider request construction', () => {
  it('POSTs to the hosted OpenAI-compatible endpoint with a Bearer key and clamps max_tokens', async () => {
    const f = mockFetch(() => new Response(JSON.stringify({ choices: [{ message: { content: ' hi ' }, finish_reason: 'stop' }] })));
    const r = await new NvidiaProvider('meta/llama-3.1-8b-instruct', KEY).complete([{ role: 'user', content: 'x' }], { maxTokens: 999999 });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('https://integrate.api.nvidia.com/v1/chat/completions');
    expect(init.method).toBe('POST'); expect(init.headers.Authorization).toBe(`Bearer ${KEY}`);
    const b = JSON.parse(init.body); expect(b.model).toBe('meta/llama-3.1-8b-instruct'); expect(b.stream).toBe(false); expect(b.max_tokens).toBe(4096);
    expect(r).toEqual({ text: 'hi', truncated: false });
  });
  it('flags truncated replies (finish_reason=length)', async () => {
    mockFetch(() => new Response(JSON.stringify({ choices: [{ message: { content: 'partial' }, finish_reason: 'length' }] })));
    expect((await new NvidiaProvider('m', KEY).complete([{ role: 'user', content: 'x' }])).truncated).toBe(true);
  });
  it.each([[401, 'auth'], [403, 'forbidden'], [404, 'model_unavailable'], [429, 'rate_limit'], [500, 'upstream']])('maps HTTP %i to %s without leaking the key', async (status, code) => {
    mockFetch(() => new Response(`{"detail":"bad key ${KEY}"}`, { status }));
    const e = await new NvidiaProvider('m', KEY).complete([{ role: 'user', content: 'x' }]).catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError); expect(e.code).toBe(code); expect(e.message).not.toContain(KEY); expect(e.message).not.toMatch(/nvapi-/);
  });
  it('a 400 hint has any key-like text redacted', async () => {
    mockFetch(() => new Response(`unknown field ${KEY}`, { status: 400 }));
    const e = await new NvidiaProvider('m', KEY).complete([{ role: 'user', content: 'x' }]).catch((x) => x);
    expect(e.code).toBe('bad_request'); expect(e.message).not.toContain(KEY);
  });
  it('malformed JSON, missing choices and empty text are normalised errors', async () => {
    mockFetch(() => new Response('<html>')); expect(await new NvidiaProvider('m', KEY).complete([{ role: 'user', content: 'x' }]).catch((x) => x.code)).toBe('malformed');
    mockFetch(() => new Response(JSON.stringify({ choices: [] }))); expect(await new NvidiaProvider('m', KEY).complete([{ role: 'user', content: 'x' }]).catch((x) => x.code)).toBe('malformed');
    mockFetch(() => new Response(JSON.stringify({ choices: [{ message: { content: '  ' } }] }))); expect(await new NvidiaProvider('m', KEY).complete([{ role: 'user', content: 'x' }]).catch((x) => x.code)).toBe('empty');
  });
  it('network failure → unreachable; abort → cancelled', async () => {
    mockFetch(() => { throw new TypeError('fetch failed'); });
    expect(await new NvidiaProvider('m', KEY).complete([{ role: 'user', content: 'x' }]).catch((x) => x.code)).toBe('unreachable');
    const ac = new AbortController(); ac.abort();
    mockFetch((_u, init) => { if (init.signal.aborted) { const e = new Error('x'); e.name = 'AbortError'; throw e; } return new Response('{}'); });
    expect(await new NvidiaProvider('m', KEY).complete([{ role: 'user', content: 'x' }], { signal: ac.signal }).catch((x) => x.code)).toBe('cancelled');
  });
});

describe('streaming', () => {
  it('parses SSE deltas, handles lines split across chunks, stops at [DONE]', async () => {
    mockFetch(() => sse('data: {"choices":[{"delta":{"content":"Hel', 'lo"}}]}\n\n', delta(' नमस्ते'), 'data: [DONE]\n\n', delta('IGNORED')));
    const out = await collect(new NvidiaProvider('m', KEY).stream([{ role: 'user', content: 'x' }]));
    expect(out).toBe('Hello नमस्ते');
  });
  it('sends stream:true and tells the user when the reply was cut off', async () => {
    const f = mockFetch(() => sse(delta('abc'), delta('', 'length'), 'data: [DONE]\n\n'));
    const out = await collect(new NvidiaProvider('m', KEY).stream([{ role: 'user', content: 'x' }]));
    expect(JSON.parse(f.mock.calls[0][1].body).stream).toBe(true); expect(out).toMatch(/cut off/);
  });
  it('an empty stream is an error, not a blank answer', async () => {
    mockFetch(() => sse('data: [DONE]\n\n'));
    await expect(collect(new NvidiaProvider('m', KEY).stream([{ role: 'user', content: 'x' }]))).rejects.toMatchObject({ code: 'empty' });
  });
  it('401 before the first byte throws immediately', async () => {
    mockFetch(() => new Response('{}', { status: 401 }));
    await expect(collect(new NvidiaProvider('m', KEY).stream([{ role: 'user', content: 'x' }]))).rejects.toMatchObject({ code: 'auth' });
  });
  it('parseSse ignores keep-alive comments and garbage lines', async () => {
    const body = (async function* () { yield new TextEncoder().encode(': keep-alive\n\ndata: not-json\n\ndata: {"choices":[{"delta":{"content":"ok"}}]}\n\n'); })();
    const got: string[] = []; for await (const e of parseSse(body)) if (e.delta) got.push(e.delta);
    expect(got).toEqual(['ok']);
  });
});

describe('NvidiaProvider.test (Test Connection)', () => {
  it('reports a model the account cannot use without spending a chat request', async () => {
    const f = mockFetch((u) => new Response(JSON.stringify({ data: [{ id: 'other/model' }] })));
    const r = await new NvidiaProvider('meta/llama-3.1-8b-instruct', KEY).test();
    expect(r.ok).toBe(false); expect(r.modelAvailable).toBe(false); expect(f).toHaveBeenCalledTimes(1); expect(f.mock.calls[0][0]).toMatch(/\/models$/);
  });
  it('succeeds only after /models lists the model AND a chat request answers', async () => {
    const f = mockFetch((u) => u.endsWith('/models') ? new Response(JSON.stringify({ data: [{ id: 'm' }] })) : new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })));
    const r = await new NvidiaProvider('m', KEY).test(); expect(r.ok).toBe(true); expect(f).toHaveBeenCalledTimes(2);
  });
  it('invalid key → auth error', async () => {
    mockFetch(() => new Response('{}', { status: 401 }));
    await expect(new NvidiaProvider('m', KEY).test()).rejects.toMatchObject({ code: 'auth' });
  });
});

describe('OllamaProvider (optional)', () => {
  it('streams NDJSON and never needs a key', async () => {
    mockFetch(() => new Response('{"message":{"content":"a"}}\n{"message":{"content":"b"},"done":true}\n'));
    expect(await collect(new OllamaProvider('q').stream([{ role: 'user', content: 'x' }]))).toBe('ab');
  });
  it('down → unreachable with a hint to switch provider', async () => {
    mockFetch(() => { throw new TypeError('ECONNREFUSED'); });
    const e = await new OllamaProvider('q').complete([{ role: 'user', content: 'x' }]).catch((x) => x);
    expect(e.code).toBe('unreachable'); expect(e.message).toMatch(/NVIDIA/);
  });
  it('test() says when the model is not installed', async () => {
    mockFetch(() => new Response(JSON.stringify({ models: [{ name: 'llama3:latest' }] })));
    const r = await new OllamaProvider('qwen2.5:3b').test(); expect(r.ok).toBe(false); expect(r.message).toMatch(/ollama pull/);
  });
});
