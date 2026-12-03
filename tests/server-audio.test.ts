/** Node server: transcription forwarding, loopback proxy (incl. query string), OCR image forwarding. */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';

let base = ''; let srv: any; const real = globalThis.fetch;
let sidecarCalls: { url: string; method?: string; headers?: any; body?: any }[] = [];
const sidecar = (handler: (u: string, init: any) => Response | Promise<Response>) => {
  sidecarCalls = [];
  globalThis.fetch = vi.fn(async (u: any, init: any) => {
    if (String(u).includes(':8788')) { sidecarCalls.push({ url: String(u), method: init?.method, headers: init?.headers, body: init?.body }); return handler(String(u), init); }
    return real(u, init);
  }) as any;
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

beforeAll(async () => {
  process.env.NODE_ENV = 'test'; process.env.SIDECAR_URL = 'http://127.0.0.1:8788';
  srv = (await import('../server/src/index')).default;
  await new Promise<void>((r) => srv.listen(0, r)); base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => srv.close());
afterEach(() => { globalThis.fetch = real; });

describe('POST /api/transcribe', () => {
  it('forwards the audio bytes, content type (incl. codecs) and language to the sidecar and returns text + language', async () => {
    sidecar(() => json({ text: ' नमस्ते ', language: 'hi' }));
    const audio = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
    const r = await real(base + '/api/transcribe?language=hi', { method: 'POST', headers: { 'Content-Type': 'audio/webm;codecs=opus' }, body: audio });
    expect(await r.json()).toEqual({ text: ' नमस्ते ', language: 'hi' });
    expect(sidecarCalls[0].url).toBe('http://127.0.0.1:8788/transcribe?language=hi');
    expect(sidecarCalls[0].headers['Content-Type']).toBe('audio/webm;codecs=opus');
    expect([...new Uint8Array(sidecarCalls[0].body)]).toEqual([...audio]);
  });
  it('rejects an empty body with 400 and never calls the sidecar', async () => {
    sidecar(() => json({}));
    const r = await real(base + '/api/transcribe', { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: new Uint8Array() });
    expect(r.status).toBe(400); expect(sidecarCalls).toHaveLength(0);
  });
  it('propagates sidecar decode/model errors with their status', async () => {
    sidecar(() => json({ error: 'ffmpeg error: Invalid data' }, 500));
    const r = await real(base + '/api/transcribe', { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: new Uint8Array([1, 2]) });
    expect(r.status).toBe(500); expect((await r.json()).error).toMatch(/Invalid data/);
  });
  it('503 with a how-to-fix message when the sidecar is down', async () => {
    sidecar(() => { throw new TypeError('ECONNREFUSED'); });
    const r = await real(base + '/api/transcribe', { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: new Uint8Array([1, 2]) });
    expect(r.status).toBe(503); expect((await r.json()).error).toMatch(/sidecar\.py/);
  });
  it('answers the CORS preflight the extension sends for audio uploads', async () => {
    const r = await real(base + '/api/transcribe', { method: 'OPTIONS' });
    expect(r.status).toBe(204); expect(r.headers.get('access-control-allow-headers')).toMatch(/Content-Type/i);
  });
});

describe('/api/loopback/* proxy (Computer Audio)', () => {
  it('forwards GET /events WITH its query string (session + since cursor) and no body', async () => {
    sidecar(() => json({ session: 'S1', events: [{ seq: 3, startMs: 16000, text: 'hi' }], next: 3, recording: true }));
    const r = await real(base + '/api/loopback/events?session=S1&since=2');
    expect((await r.json()).events[0].text).toBe('hi');
    expect(sidecarCalls[0].url).toBe('http://127.0.0.1:8788/loopback/events?session=S1&since=2');
    expect(sidecarCalls[0].method).toBe('GET'); expect(sidecarCalls[0].body).toBeUndefined();
  });
  it.each(['start', 'pause', 'resume', 'stop'])('forwards POST /%s with its JSON body', async (op) => {
    sidecar(() => json({ ok: true }));
    await real(base + `/api/loopback/${op}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: 'Speakers', language: 'en' }) });
    expect(sidecarCalls[0].url).toBe(`http://127.0.0.1:8788/loopback/${op}`);
    expect(JSON.parse(String(sidecarCalls[0].body))).toEqual({ device: 'Speakers', language: 'en' });
  });
  it('keeps sidecar status codes (501 on non-Windows, 404 for an unknown device)', async () => {
    sidecar(() => json({ error: 'Windows only' }, 501));
    const r = await real(base + '/api/loopback/start', { method: 'POST', body: '{}' });
    expect(r.status).toBe(501); expect((await r.json()).error).toBe('Windows only');
  });
  it('status/devices pass through', async () => {
    sidecar(() => json({ supported: true, devices: [{ id: 'A', name: 'A', isDefault: true }] }));
    const r = await real(base + '/api/loopback/devices');
    expect((await r.json()).devices).toHaveLength(1); expect(sidecarCalls[0].url).toBe('http://127.0.0.1:8788/loopback/devices');
  });
  it('503 with a how-to-fix message when the sidecar is down', async () => {
    sidecar(() => { throw new TypeError('ECONNREFUSED'); });
    const r = await real(base + '/api/loopback/status');
    expect(r.status).toBe(503); expect((await r.json()).error).toMatch(/python server\/sidecar\.py/);
  });
});

describe('POST /api/ocr', () => {
  it('forwards a tab-screenshot data URL (several MB) as JSON', async () => {
    sidecar(() => json({ text: 'Agenda' }));
    const image = 'data:image/png;base64,' + 'A'.repeat(12_000_000);       // larger than the old 10 MB limit once wrapped in JSON
    const r = await real(base + '/api/ocr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image, lang: 'eng' }) });
    expect(await r.json()).toEqual({ text: 'Agenda' });
    expect(JSON.parse(String(sidecarCalls[0].body)).image).toBe(image);
  });
});
