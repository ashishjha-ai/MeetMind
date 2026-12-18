/** Node server: provider routing, BYOK handling, origin protection, translation + task endpoints (provider traffic is mocked; live NVIDIA is NOT called). */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const KEY = ['nvapi', 'TESTKEY_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'].join('-'); // fake value, assembled at runtime
let base = ''; let port = 0; let srv: any; const real = globalThis.fetch;
let upstream: { url: string; init: any }[] = [];
const upstreamMock = (h: (u: string, init: any) => Response | Promise<Response>) => {
  upstream = [];
  globalThis.fetch = vi.fn(async (u: any, init: any) => {
    const s = String(u);
    if (s.includes('integrate.api.nvidia.com') || s.includes(':11434')) { upstream.push({ url: s, init }); return h(s, init); }
    return real(u, init);
  }) as any;
};
const nv = { 'Content-Type': 'application/json', 'X-MM-Provider': 'nvidia', 'X-MM-Key': KEY, 'X-MM-Model': 'meta/llama-3.1-8b-instruct' };
const completion = (t: string, finish = 'stop') => new Response(JSON.stringify({ choices: [{ message: { content: t }, finish_reason: finish }] }));
const sseBody = (...parts: string[]) => new Response(new ReadableStream({ start(c) { const e = new TextEncoder(); for (const p of parts) c.enqueue(e.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`)); c.enqueue(e.encode('data: [DONE]\n\n')); c.close(); } }));

beforeAll(async () => {
  process.env.NODE_ENV = 'test'; process.env.SIDECAR_URL = 'http://127.0.0.1:8788'; delete process.env.AI_PROVIDER;
  srv = (await import('../server/src/index')).default;
  await new Promise<void>((r) => srv.listen(0, r)); port = (srv.address() as AddressInfo).port; base = `http://127.0.0.1:${port}`;
});
afterAll(() => srv.close());
afterEach(() => { globalThis.fetch = real; });

describe('chat routing', () => {
  it('streams NVIDIA text through as plain UTF-8 and sends the user key only to NVIDIA', async () => {
    upstreamMock(() => sseBody('नमस्ते ', 'world'));
    const r = await real(base + '/api/chat', { method: 'POST', headers: nv, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], context: 'ctx' }) });
    expect(r.status).toBe(200); expect(r.headers.get('x-mm-provider')).toBe('nvidia'); expect(await r.text()).toBe('नमस्ते world');
    expect(upstream).toHaveLength(1); expect(upstream[0].url).toBe('https://integrate.api.nvidia.com/v1/chat/completions');
    expect(upstream[0].init.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(upstream[0].init.body).messages[0].content).toContain('ctx');
  });
  it('NVIDIA without a key → 401 no_key and NO upstream call (removing the key disables NVIDIA)', async () => {
    upstreamMock(() => completion('x'));
    const r = await real(base + '/api/chat', { method: 'POST', headers: { ...nv, 'X-MM-Key': '' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    expect(r.status).toBe(401); expect((await r.json()).code).toBe('no_key'); expect(upstream).toHaveLength(0);
  });
  it('maps upstream 401/429 to readable errors with the right status', async () => {
    upstreamMock(() => new Response('{}', { status: 429 }));
    const r = await real(base + '/api/chat', { method: 'POST', headers: nv, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    const j = await r.json(); expect(r.status).toBe(429); expect(j.code).toBe('rate_limit'); expect(JSON.stringify(j)).not.toContain(KEY);
  });
  it('switches to Ollama when asked, and never calls NVIDIA', async () => {
    upstreamMock(() => new Response('{"message":{"content":"local"}}\n'));
    const r = await real(base + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MM-Provider': 'ollama' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    expect(await r.text()).toBe('local'); expect(upstream[0].url).toContain(':11434/api/chat'); expect(upstream.some((u) => u.url.includes('nvidia'))).toBe(false);
  });
  it('Ollama down → 503 with an actionable message (NVIDIA mode does not need Ollama)', async () => {
    upstreamMock(() => { throw new TypeError('ECONNREFUSED'); });
    const r = await real(base + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MM-Provider': 'ollama' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    expect(r.status).toBe(503); expect((await r.json()).error).toMatch(/Ollama/);
  });
  it('a failure after streaming started is delivered as an error trailer, not as fake text', async () => {
    upstreamMock(() => new Response(new ReadableStream({ start(c) { const e = new TextEncoder(); c.enqueue(e.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'part' } }] })}\n\n`)); setTimeout(() => c.error(new TypeError('socket closed')), 30); } })));
    const r = await real(base + '/api/chat', { method: 'POST', headers: nv, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    const t = await r.text(); expect(t.startsWith('part')).toBe(true); expect(t).toContain('\u0000MM_ERR:');
  });
  it('400 for missing messages, JSON errors and oversize bodies', async () => {
    expect((await real(base + '/api/chat', { method: 'POST', headers: nv, body: '{}' })).status).toBe(400);
    expect((await real(base + '/api/chat', { method: 'POST', headers: nv, body: '{bad' })).status).toBe(400);
    const big = await real(base + '/api/chat', { method: 'POST', headers: nv, body: 'x'.repeat(2_100_000) }).catch(() => null);
    if (big) expect(big.status).toBe(413);
  });
});

describe('AI settings endpoints', () => {
  it('POST /api/ai/test verifies key + model via the provider', async () => {
    upstreamMock((u) => u.endsWith('/models') ? new Response(JSON.stringify({ data: [{ id: 'meta/llama-3.1-8b-instruct' }] })) : completion('ok'));
    const j = await (await real(base + '/api/ai/test', { method: 'POST', headers: nv })).json();
    expect(j).toMatchObject({ ok: true, provider: 'nvidia', modelAvailable: true });
  });
  it('invalid key → 401 auth', async () => {
    upstreamMock(() => new Response('{}', { status: 401 }));
    const r = await real(base + '/api/ai/test', { method: 'POST', headers: nv });
    expect(r.status).toBe(401); expect((await r.json()).code).toBe('auth');
  });
  it('GET /api/ai/models lists models for the key; refused for Ollama', async () => {
    upstreamMock(() => new Response(JSON.stringify({ data: [{ id: 'b/m' }, { id: 'a/m' }] })));
    expect((await (await real(base + '/api/ai/models', { headers: nv })).json()).models).toEqual(['a/m', 'b/m']);
    expect((await real(base + '/api/ai/models', { headers: { 'X-MM-Provider': 'ollama' } })).status).toBe(400);
  });
  it('/api/health reports the active provider and never spends NVIDIA quota', async () => {
    upstreamMock(() => new Response('{}'));
    const j = await (await real(base + '/api/health', { headers: nv })).json();
    expect(j).toMatchObject({ ok: true, provider: 'nvidia', keyPresent: true }); expect(upstream.some((u) => u.url.includes('nvidia'))).toBe(false); expect(JSON.stringify(j)).not.toContain(KEY);
  });
});

describe('origin / DNS-rebinding protection', () => {
  const req = (headers: Record<string, string>) => new Promise<number>((ok) => { const r = http.request({ host: '127.0.0.1', port, path: '/api/health', headers }, (res) => { res.resume(); ok(res.statusCode!); }); r.end(); });
  it('allows the extension origin and header-less tools', async () => { expect(await req({ Origin: 'chrome-extension://abcdef' })).toBe(200); expect(await req({})).toBe(200); });
  it('rejects arbitrary web pages and rebinding hostnames', async () => {
    expect(await req({ Origin: 'https://evil.example' })).toBe(403);
    expect(await req({ Host: 'evil.example' })).toBe(403);
  });
  it('echoes only the allowed origin and permits the BYOK headers in preflight', async () => {
    const r = await real(base + '/api/chat', { method: 'OPTIONS', headers: { Origin: 'chrome-extension://abcdef' } });
    expect(r.status).toBe(204); expect(r.headers.get('access-control-allow-origin')).toBe('chrome-extension://abcdef');
    expect(r.headers.get('access-control-allow-headers')).toMatch(/X-MM-Key/i);
  });
});

describe('POST /api/translate', () => {
  const post = (body: unknown) => real(base + '/api/translate', { method: 'POST', headers: nv, body: JSON.stringify(body) });
  it('returns ids in order, keeps UTF-8, reports ids the model skipped', async () => {
    upstreamMock(() => completion('<s id="s2">आप कैसे हैं?</s>\n<s id="s1">नमस्ते</s>'));
    const j = await (await post({ segments: [{ id: 's1', text: 'Hello' }, { id: 's2', text: 'How are you?' }, { id: 's3', text: 'Bye' }], targetLang: 'Hindi' })).json();
    expect(j.translations).toEqual([{ id: 's1', text: 'नमस्ते' }, { id: 's2', text: 'आप कैसे हैं?' }]); expect(j.missing).toEqual(['s3']); expect(j.truncated).toBe(false);
    expect(JSON.parse(upstream[0].init.body).messages[0].content).toContain('Hindi');
  });
  it('a truncated model reply is flagged, never silently shortened', async () => {
    upstreamMock(() => completion('<s id="a">one</s>', 'length'));
    const j = await (await post({ segments: [{ id: 'a', text: 'x' }, { id: 'b', text: 'y' }], targetLang: 'French' })).json();
    expect(j.truncated).toBe(true); expect(j.missing).toEqual(['b']);
  });
  it('rejects empty input (400) and oversized batches (413) without calling the provider', async () => {
    upstreamMock(() => completion('x'));
    expect((await post({ segments: [], targetLang: 'French' })).status).toBe(400);
    expect((await post({ segments: [{ id: 'a', text: 'x'.repeat(13000) }], targetLang: 'French' })).status).toBe(413);
    expect((await post({ segments: Array.from({ length: 41 }, (_, i) => ({ id: 'i' + i, text: 'x' })), targetLang: 'French' })).status).toBe(413);
    expect(upstream).toHaveLength(0);
  });
  it('legacy { text } requests still work', async () => {
    upstreamMock(() => completion('<s id="all">Hola</s>'));
    expect((await (await post({ text: 'Hello', targetLang: 'Spanish' })).json()).translated).toBe('Hola');
  });
});

describe('POST /api/ai/run', () => {
  const run = (body: unknown) => real(base + '/api/ai/run', { method: 'POST', headers: nv, body: JSON.stringify(body) });
  it('actions: validated structured items, owner/deadline only as stated', async () => {
    upstreamMock(() => completion('```json\n[{"title":"Finish API integration","assignee":"Rahul","deadline":"Friday","priority":null,"timestamp":"00:42","quote":"Rahul, please finish the API integration by Friday","kind":"explicit"}]\n```'));
    const j = await (await run({ task: 'actions', text: '[00:42] Rahul, please finish the API integration by Friday' })).json();
    expect(j.items[0]).toMatchObject({ assignee: 'Rahul', deadline: 'Friday', priority: null, kind: 'explicit' }); expect(j.provider).toBe('nvidia');
  });
  it('actions: unusable model output → 502 malformed (no fake tasks)', async () => {
    upstreamMock(() => completion('I could not find anything, sorry.'));
    const r = await run({ task: 'actions', text: 'x' }); expect(r.status).toBe(502); expect((await r.json()).code).toBe('malformed');
  });
  it('actions: a cut-off JSON answer is rejected rather than half-parsed', async () => {
    upstreamMock(() => completion('[{"title":"a"}', 'length'));
    expect((await run({ task: 'actions', text: 'x' })).status).toBe(502);
  });
  it('summary returns text; empty transcript → 400 empty_input; unknown task → 400', async () => {
    upstreamMock(() => completion('## Overview\nok'));
    expect((await (await run({ task: 'summary', text: 'hello' })).json()).text).toContain('Overview');
    const e = await run({ task: 'summary', text: '  ' }); expect(e.status).toBe(400); expect((await e.json()).code).toBe('empty_input');
    expect((await run({ task: 'nope', text: 'x' })).status).toBe(400);
  });
  it('learn returns validated flashcards and quiz', async () => {
    upstreamMock(() => completion('{"notes":["n"],"flashcards":[{"q":"a","a":"b"}],"quiz":[{"q":"q","options":["1","2","3","4"],"answer":2}]}'));
    const j = await (await run({ task: 'learn', text: 'x' })).json(); expect(j.quiz[0].answer).toBe(2);
  });
});

describe('chat input validation (regression: bad types used to 500)', () => {
  it('null message / numeric context -> 400, empty question -> 400', async () => {
    const post = (body: unknown) => real(base + '/api/chat', { method: 'POST', headers: nv, body: JSON.stringify(body) });
    expect((await post({ messages: [null], context: 123 })).status).toBe(400);
    expect((await post({ messages: [{ role: 'user', content: 42 }] })).status).toBe(400);
    expect((await post({ messages: [{ role: 'user', content: '   ' }] })).status).toBe(400);
  });
});

describe('Hindi translation script guard: Urdu + Roman Hinglish (mocked provider)', () => {
  const post = (body: unknown) => real(base + '/api/translate', { method: 'POST', headers: nv, body: JSON.stringify(body) });
  it('Urdu-script answer triggers one strict retry and returns Devanagari Hindi', async () => {
    let calls = 0;
    upstreamMock(() => completion(++calls === 1
      ? '<s id="a">ہم اسے کل ختم کریں گے۔</s>'
      : '<s id="a">हम इसे कल खत्म करेंगे।</s>'));
    const j = await (await post({ segments: [{ id: 'a', text: 'We will finish it tomorrow.' }], targetLang: 'Hindi', sourceLang: 'English' })).json();
    expect(calls).toBe(2);
    expect(j.translations).toEqual([{ id: 'a', text: 'हम इसे कल खत्म करेंगे।' }]);
    expect(j.missing).toEqual([]);
  });
  it('still Urdu after retry: segment is missing with a clear warning, Urdu is never returned', async () => {
    upstreamMock(() => completion('<s id="a">ہم اسے کل ختم کریں گے۔</s>'));
    const j = await (await post({ segments: [{ id: 'a', text: 'We will finish it tomorrow.' }], targetLang: 'Hindi' })).json();
    expect(j.translations).toEqual([]);
    expect(j.missing).toEqual(['a']);
    expect(j.warning).toMatch(/Urdu or Roman \(Hinglish\) script instead of Hindi/);
  });
  it('Roman Hinglish answer in Hindi mode triggers one strict retry and returns Devanagari', async () => {
    let calls = 0;
    upstreamMock(() => completion(++calls === 1
      ? '<s id="a">Hum ise kal khatam karenge.</s>'
      : '<s id="a">हम इसे कल खत्म करेंगे।</s>'));
    const j = await (await post({ segments: [{ id: 'a', text: 'We will finish it tomorrow.' }], targetLang: 'Hindi', sourceLang: 'English' })).json();
    expect(calls).toBe(2);
    expect(j.translations).toEqual([{ id: 'a', text: 'हम इसे कल खत्म करेंगे।' }]);
    expect(j.missing).toEqual([]);
  });
  it('still Roman after retry: segment missing with clear warning, Hinglish never shown as Hindi', async () => {
    upstreamMock(() => completion('<s id="a">Hum ise kal khatam karenge.</s>'));
    const j = await (await post({ segments: [{ id: 'a', text: 'We will finish it tomorrow.' }], targetLang: 'Hindi' })).json();
    expect(j.translations).toEqual([]);
    expect(j.missing).toEqual(['a']);
    expect(j.warning).toMatch(/Roman \(Hinglish\) script instead of Hindi/);
  });
  it('Hinglish mode: Roman output passes with no retry', async () => {
    let calls = 0;
    upstreamMock(() => { calls++; return completion('<s id="a">Hum ise kal khatam karenge.</s>'); });
    const j = await (await post({ segments: [{ id: 'a', text: 'We will finish it tomorrow.' }], targetLang: 'Hinglish (Roman script)' })).json();
    expect(calls).toBe(1);
    expect(j.translations).toEqual([{ id: 'a', text: 'Hum ise kal khatam karenge.' }]);
    expect(j.warning).toBeUndefined();
  });
  it('Devanagari with a technical term passes with no retry', async () => {
    let calls = 0;
    upstreamMock(() => { calls++; return completion('<s id="a">हम meeting कल खत्म करेंगे।</s>'); });
    const j = await (await post({ segments: [{ id: 'a', text: 'We will finish the meeting tomorrow.' }], targetLang: 'Hindi' })).json();
    expect(calls).toBe(1);
    expect(j.translations).toEqual([{ id: 'a', text: 'हम meeting कल खत्म करेंगे।' }]);
  });
});
