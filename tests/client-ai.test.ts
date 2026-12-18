import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const KEY = ['nvapi', 'TESTKEY_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'].join('-'); // fake value, assembled at runtime
let store: Record<string, unknown>; let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  store = {};
  vi.stubGlobal('chrome', { runtime: {}, storage: { local: {
    get: vi.fn(async (k: string) => (k in store ? { [k]: store[k] } : {})),
    set: vi.fn(async (o: Record<string, unknown>) => { Object.assign(store, o); }),
  } } });
  fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());
const stream = (...chunks: string[]) => new Response(new ReadableStream({ start(c) { const e = new TextEncoder(); chunks.forEach((x) => c.enqueue(e.encode(x))); c.close(); } }));

describe('AI settings storage', () => {
  it('defaults to Ollama with no key; headers carry provider+model only', async () => {
    const { loadAiSettings, headersFor } = await import('../src/services/settings');
    const s = await loadAiSettings(); expect(s).toMatchObject({ provider: 'ollama', nvidiaKey: '' });
    expect(headersFor(s)).toEqual({ 'X-MM-Provider': 'ollama', 'X-MM-Model': 'qwen2.5:3b' });
  });
  it('NVIDIA headers include the key only when one is saved; removing the key removes it everywhere', async () => {
    const { saveAiSettings, loadAiSettings, headersFor, removeNvidiaKey } = await import('../src/services/settings');
    await saveAiSettings({ provider: 'nvidia', nvidiaModel: 'meta/llama-3.1-8b-instruct', ollamaModel: 'q', nvidiaKey: KEY });
    expect(headersFor(await loadAiSettings())['X-MM-Key']).toBe(KEY);
    const after = await removeNvidiaKey();
    expect(after.nvidiaKey).toBe(''); expect(JSON.stringify(store)).not.toContain(KEY); expect(headersFor(after)['X-MM-Key']).toBeUndefined();
  });
  it('rejects garbage stored values and validates key shape', async () => {
    const { loadAiSettings, keyLooksValid } = await import('../src/services/settings');
    store.mm_ai_settings = { provider: 'evil', nvidiaModel: 5, nvidiaKey: 9 };
    expect(await loadAiSettings()).toMatchObject({ provider: 'ollama', nvidiaModel: 'meta/llama-3.1-8b-instruct', nvidiaKey: '' });
    expect(keyLooksValid(KEY)).toBe(true); expect(keyLooksValid('sk-123')).toBe(false); expect(keyLooksValid(KEY + ' x')).toBe(false);
  });
});

describe('streamChat', () => {
  it('sends provider headers + only the context the caller passes, to the local backend only', async () => {
    store.mm_ai_settings = { provider: 'nvidia', nvidiaModel: 'm/x', ollamaModel: 'q', nvidiaKey: KEY };
    fetchMock.mockResolvedValueOnce(stream('Hello'));
    const { streamChat } = await import('../src/services/ai'); let out = '';
    await streamChat([{ role: 'user', content: 'hi' }], 'TRANSCRIPT', (d) => (out += d));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:8787/api/chat'); expect(init.headers['X-MM-Key']).toBe(KEY); expect(init.headers['X-MM-Provider']).toBe('nvidia');
    expect(JSON.parse(init.body)).toEqual({ messages: [{ role: 'user', content: 'hi' }], context: 'TRANSCRIPT' }); expect(out).toBe('Hello');
  });
  it('does not attach AI headers (or the key) to transcription / OCR requests', async () => {
    store.mm_ai_settings = { provider: 'nvidia', nvidiaModel: 'm/x', ollamaModel: 'q', nvidiaKey: KEY };
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ text: 'x' })));
    const { transcribeChunk } = await import('../src/services/ai');
    await transcribeChunk(new Blob([new Uint8Array(5)], { type: 'audio/webm' }));
    expect(JSON.stringify(fetchMock.mock.calls[0][1])).not.toContain(KEY);
  });
  it('turns the server error trailer into an AiError (even when split across chunks) and never shows it as text', async () => {
    fetchMock.mockResolvedValueOnce(stream('part\u0000MM_', 'ERR:rate_limit:Quota reached (429).'));
    const { streamChat } = await import('../src/services/ai'); let out = '';
    const err = await streamChat([{ role: 'user', content: 'hi' }], null, (d) => (out += d)).catch((e) => e);
    expect(out).toBe('part'); expect(err.code).toBe('rate_limit'); expect(err.message).toBe('Quota reached (429).');
  });
  it.each([
    [401, { error: 'rejected', code: 'auth' }, 'auth'], [401, { code: 'no_key' }, 'no_key'], [429, { code: 'rate_limit' }, 'rate_limit'],
    [404, { code: 'model_unavailable' }, 'model_unavailable'], [503, { error: 'Cannot reach Ollama.' }, 'service'], [500, {}, 'server'],
  ])('maps HTTP %i %j to code %s', async (status, body, code) => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
    const { streamChat } = await import('../src/services/ai');
    await expect(streamChat([{ role: 'user', content: 'hi' }], null, () => {})).rejects.toMatchObject({ code });
  });
  it('server offline → readable network error', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { streamChat } = await import('../src/services/ai');
    await expect(streamChat([{ role: 'user', content: 'hi' }], null, () => {})).rejects.toMatchObject({ code: 'network', message: expect.stringMatching(/python start\.py/) });
  });
  it('cancel aborts the request and reports "Stopped."', async () => {
    fetchMock.mockImplementationOnce((_u: string, init: any) => new Promise((_ok, bad) => init.signal.addEventListener('abort', () => { const e = new Error('a'); e.name = 'AbortError'; bad(e); })));
    const { streamChat } = await import('../src/services/ai'); const ac = new AbortController();
    const p = streamChat([{ role: 'user', content: 'hi' }], null, () => {}, ac.signal); setTimeout(() => ac.abort(), 10);
    await expect(p).rejects.toMatchObject({ message: 'Stopped.' });
  });
});

describe('runTask / translateBatch / testConnection', () => {
  it('runTask refuses empty text without calling the server', async () => {
    const { runTask } = await import('../src/services/ai');
    await expect(runTask('summary', '  ')).rejects.toMatchObject({ code: 'empty' }); expect(fetchMock).not.toHaveBeenCalled();
  });
  it('translateBatch posts ids and returns missing/truncated flags; malformed reply is an error', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ translations: [{ id: 'a', text: 'x' }], missing: ['b'], truncated: true })));
    const { translateBatch } = await import('../src/services/ai');
    expect(await translateBatch([{ id: 'a', text: 'q' }, { id: 'b', text: 'w' }], 'Hindi', 'English')).toEqual({ translations: [{ id: 'a', text: 'x' }], missing: ['b'], truncated: true });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ targetLang: 'Hindi', sourceLang: 'English' });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ nope: 1 })));
    await expect(translateBatch([{ id: 'a', text: 'q' }], 'Hindi')).rejects.toMatchObject({ code: 'malformed' });
  });
  it('testConnection returns the server verdict', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, provider: 'nvidia', model: 'm', message: 'not available' })));
    const { testConnection } = await import('../src/services/ai'); expect((await testConnection()).ok).toBe(false);
  });
});
