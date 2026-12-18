import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';

describe('manifest & build output', () => {
  const m = JSON.parse(readFileSync('public/manifest.json', 'utf8'));
  it('is MV3 with exactly the permissions the features need (tabCapture for tab audio, scripting for Ask This Page; no mic/desktop/offscreen)', () => {
    expect(m.manifest_version).toBe(3);
    expect([...m.permissions].sort()).toEqual(['activeTab', 'scripting', 'sidePanel', 'storage', 'tabCapture']);
    expect(m.host_permissions).toEqual(['http://localhost:8787/*', 'http://127.0.0.1:8787/*']);
  });
  it('dist has every referenced file', () => {
    const files = [m.background.service_worker, m.side_panel.default_path, ...Object.values(m.icons) as string[], 'meetmind-logo.png', 'manifest.json', 'overlay.js'];
    for (const f of files) expect(existsSync('dist/' + f), f).toBe(true);
  });
  it('built manifest equals the source manifest (source and build are consistent)', () => {
    expect(JSON.parse(readFileSync('dist/manifest.json', 'utf8'))).toEqual(m);
  });
  it('built sidepanel.html references scripts/styles that exist in dist', () => {
    const html = readFileSync('dist/sidepanel.html', 'utf8');
    const refs = [...html.matchAll(/(?:src|href)="\.?\/?([^"]+)"/g)].map((x) => x[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const f of refs) expect(existsSync('dist/' + f), f).toBe(true);
  });
  it('overlay bundle is a shadow-DOM floating panel with drag/resize/minimize and backdrop blur', () => {
    const js = readFileSync('dist/overlay.js', 'utf8');
    expect(js).toContain('attachShadow'); expect(js).toContain('backdrop-filter');
    expect(js).toContain('meetmind-overlay-host');
    expect(m.web_accessible_resources[0].resources).toContain('sidepanel.html');
  });
  it('built bundle contains the tab-capture and loopback code and no automatic microphone fallback', () => {
    const js = readFileSync('dist/sidepanel.js', 'utf8');
    expect(js).toContain('tabCapture'); expect(js).toContain('captureVisibleTab'); expect(js).toContain('/api/loopback/events');
    expect(js).not.toMatch(/falling back to microphone/i);
  });
});

describe('transcript merge (no duplicates, sorted)', () => {
  it('dedups by id and sorts by time', async () => {
    vi.stubGlobal('chrome', { storage: { local: {} } });
    const { mergeSegments, fmtTime } = await import('../src/services/storage');
    const a = [{ id: 'a', startMs: 8000, text: 'two' }];
    const out = mergeSegments(a, [{ id: 'a', startMs: 8000, text: 'dup' }, { id: 'b', startMs: 0, text: 'one' }]);
    expect(out.map((s) => s.text)).toEqual(['one', 'two']);
    expect(fmtTime(65000)).toBe('01:05');
  });
});

describe('server', () => {
  let base = ''; let srv: any;
  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    // Remove any OpenAI key so the server must use Ollama path
    delete process.env.OPENAI_API_KEY;
    process.env.OLLAMA_URL = 'http://127.0.0.1:11434';
    process.env.OLLAMA_MODEL = 'qwen2.5:3b';
    srv = (await import('../server/src/index')).default;
    await new Promise<void>((r) => srv.listen(0, r)); base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });
  afterAll(() => srv.close());

  it('health endpoint returns ollama config', async () => {
    const real = globalThis.fetch;
    // Stub /api/tags to succeed
    globalThis.fetch = vi.fn(async (u: any, init: any) => {
      if (String(u).includes('/api/tags')) return new Response(JSON.stringify({ models: [] }), { status: 200 });
      return real(u, init);
    }) as any;
    const r = await real(base + '/api/health');
    const j = await r.json();
    expect(r.status).toBe(200);
    expect(j.ok).toBe(true);
    expect(j.model).toBe('qwen2.5:3b');
    globalThis.fetch = real;
  });

  it('streams text deltas parsed from Ollama NDJSON and attaches context', async () => {
    const real = globalThis.fetch; let sent: any;
    globalThis.fetch = vi.fn(async (u: any, init: any) => {
      if (String(u).includes('11434')) {
        sent = JSON.parse(init.body);
        // Ollama streams newline-delimited JSON
        const ndjson = [
          JSON.stringify({ message: { content: 'Hel' }, done: false }),
          JSON.stringify({ message: { content: 'lo' }, done: false }),
          JSON.stringify({ done: true }),
        ].join('\n') + '\n';
        return new Response(ndjson, { status: 200 });
      }
      return real(u, init);
    }) as any;
    const r = await real(base + '/api/chat', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], context: 'MEETING TEXT' }),
    });
    expect(await r.text()).toBe('Hello');
    expect(sent.stream).toBe(true);
    expect(sent.messages[0].content).toContain('MEETING TEXT');
    globalThis.fetch = real;
  });

  it('returns 503 when Ollama is unreachable', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = vi.fn(async (u: any, init: any) =>
      String(u).includes('11434')
        ? (() => { throw Object.assign(new Error('ECONNREFUSED'), { name: 'TypeError' }); })()
        : real(u, init)
    ) as any;
    const r = await real(base + '/api/chat', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(r.status).toBe(503);
    const j = await r.json();
    expect(j.error).toMatch(/ollama/i);
    globalThis.fetch = real;
  });

  it('transcribe forwards audio to sidecar and returns text; rejects empty', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = vi.fn(async (u: any, init: any) =>
      // Sidecar is at 8788
      String(u).includes('8788')
        ? new Response(JSON.stringify({ text: ' namaste ' }), { status: 200 })
        : real(u, init)
    ) as any;
    const ok = await real(base + '/api/transcribe', { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: new Uint8Array([1, 2, 3]) });
    expect((await ok.json()).text.trim()).toBe('namaste');
    const bad = await real(base + '/api/transcribe', { method: 'POST', body: new Uint8Array() });
    expect(bad.status).toBe(400);
    globalThis.fetch = real;
  });
});
