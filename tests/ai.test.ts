import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

let fetchMock: ReturnType<typeof vi.fn>;
const reply = (body: unknown, status = 200) => fetchMock.mockResolvedValueOnce(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

beforeEach(() => {
  vi.stubGlobal('chrome', { runtime: {}, storage: { local: { get: vi.fn(async () => ({})) } } });
  fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('transcribeChunk → POST /api/transcribe', () => {
  it('never sends an empty chunk', async () => {
    const { transcribeChunk } = await import('../src/services/ai');
    expect(await transcribeChunk(new Blob([]))).toEqual({ text: '' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the raw audio with its real content type and the language, and trims the reply', async () => {
    reply({ text: '  hello team  ', language: 'en' });
    const { transcribeChunk } = await import('../src/services/ai');
    const blob = new Blob([new Uint8Array(2000)], { type: 'audio/webm;codecs=opus' });
    const out = await transcribeChunk(blob, 'hi');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:8787/api/transcribe?language=hi');
    expect(init.method).toBe('POST'); expect(init.headers['Content-Type']).toBe('audio/webm;codecs=opus'); expect(init.body).toBe(blob);
    expect(out).toEqual({ text: 'hello team', detectedLang: 'en' });
  });

  it('omits ?language when auto-detecting', async () => {
    reply({ text: 'x' });
    const { transcribeChunk } = await import('../src/services/ai');
    await transcribeChunk(new Blob([new Uint8Array(10)], { type: 'audio/webm' }));
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:8787/api/transcribe');
  });

  it('tolerates missing / non-string text', async () => {
    reply({}); reply({ text: 42 });
    const { transcribeChunk } = await import('../src/services/ai');
    const b = new Blob([new Uint8Array(10)], { type: 'audio/webm' });
    expect((await transcribeChunk(b)).text).toBe(''); expect((await transcribeChunk(b)).text).toBe('');
  });

  it('turns an invalid JSON body into a visible error', async () => {
    reply('<html>oops</html>');
    const { transcribeChunk } = await import('../src/services/ai');
    await expect(transcribeChunk(new Blob([new Uint8Array(10)], { type: 'audio/webm' }))).rejects.toMatchObject({ code: 'server' });
  });

  it('maps the sidecar-down 503 to an actionable message', async () => {
    reply({ error: 'Cannot reach transcription sidecar at http://127.0.0.1:8788. Make sure sidecar.py is running (python server/sidecar.py).' }, 503);
    const { transcribeChunk } = await import('../src/services/ai');
    const err = await transcribeChunk(new Blob([new Uint8Array(10)], { type: 'audio/webm' })).catch((e) => e);
    expect(err.code).toBe('service'); expect(err.message).toMatch(/sidecar\.py/);
  });

  it('passes a sidecar error (e.g. decoder failure) through', async () => {
    reply({ error: 'ffmpeg error: Invalid data' }, 500);
    const { transcribeChunk } = await import('../src/services/ai');
    await expect(transcribeChunk(new Blob([new Uint8Array(10)], { type: 'audio/webm' }))).rejects.toThrow(/Invalid data/);
  });

  it('says the server is unreachable when fetch itself fails', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { transcribeChunk } = await import('../src/services/ai');
    const err = await transcribeChunk(new Blob([new Uint8Array(10)], { type: 'audio/webm' })).catch((e) => e);
    expect(err.code).toBe('network'); expect(err.message).toMatch(/npm run server/);
  });
});

describe('Capture Video Text (tab screenshot → OCR)', () => {
  it('ocrImage posts the image as JSON and returns trimmed text', async () => {
    reply({ text: ' Slide 3: Agenda \n' });
    const { ocrImage } = await import('../src/services/ai');
    expect(await ocrImage('data:image/png;base64,AAAA', 'hin+eng')).toBe('Slide 3: Agenda');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:8787/api/ocr');
    expect(JSON.parse(init.body)).toEqual({ image: 'data:image/png;base64,AAAA', lang: 'hin+eng' });
  });
  it('ocrImage rejects something that is not an image', async () => {
    const { ocrImage } = await import('../src/services/ai');
    await expect(ocrImage('hello')).rejects.toThrow(/not a valid image/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('captureVisibleTab uses the active tab screenshot API (no microphone, no getUserMedia)', async () => {
    const getUserMedia = vi.fn(); vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const captureVisibleTab = vi.fn((_o: unknown, cb: (d: string) => void) => cb('data:image/png;base64,ZZZ'));
    vi.stubGlobal('chrome', { runtime: {}, tabs: { captureVisibleTab }, storage: { local: { get: vi.fn(async () => ({})) } } });
    const { captureVisibleTab: cap } = await import('../src/services/tabtext');
    expect(await cap()).toBe('data:image/png;base64,ZZZ');
    expect(captureVisibleTab).toHaveBeenCalledWith({ format: 'png' }, expect.any(Function));
    expect(getUserMedia).not.toHaveBeenCalled();
  });
  it('captureVisibleTab explains how to grant access', async () => {
    const chromeStub: any = { runtime: { lastError: undefined }, storage: { local: { get: vi.fn(async () => ({})) } } };
    chromeStub.tabs = { captureVisibleTab: (_o: unknown, cb: (d?: string) => void) => { chromeStub.runtime.lastError = { message: "Either the '<all_urls>' or 'activeTab' permission is required." }; cb(undefined); } };
    vi.stubGlobal('chrome', chromeStub);
    const { captureVisibleTab } = await import('../src/services/tabtext');
    await expect(captureVisibleTab()).rejects.toThrow(/toolbar icon/);
  });
  it('captureVideoText chains screenshot → /api/ocr', async () => {
    vi.stubGlobal('chrome', { runtime: {}, tabs: { captureVisibleTab: (_o: unknown, cb: (d: string) => void) => cb('data:image/png;base64,QQ') }, storage: { local: { get: vi.fn(async () => ({})) } } });
    reply({ text: 'Quarterly results' });
    const { captureVideoText } = await import('../src/services/tabtext');
    expect(await captureVideoText()).toBe('Quarterly results');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).image).toBe('data:image/png;base64,QQ');
  });
});
