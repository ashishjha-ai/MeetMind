import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';

// ── Browser fakes ─────────────────────────────────────────────────────────────
class FakeTrack {
  kind = 'audio'; stopped = false; private l: Record<string, (() => void)[]> = {};
  addEventListener(t: string, f: () => void) { (this.l[t] ||= []).push(f); }
  stop() { this.stopped = true; }
  fireEnded() { this.l.ended?.forEach((f) => f()); }
}
class FakeStream {
  constructor(public tracks: FakeTrack[]) {}
  getAudioTracks() { return this.tracks.filter((t) => t.kind === 'audio'); }
  getTracks() { return this.tracks; }
}
class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static payload = 5000; // bytes delivered when a recorder stops
  static isTypeSupported() { return true; }
  state = 'inactive'; mimeType: string;
  ondataavailable: ((e: { data: Blob }) => void) | null = null; onstop: (() => void) | null = null;
  constructor(public stream: unknown, o?: { mimeType?: string }) { this.mimeType = o?.mimeType ?? 'audio/webm'; FakeMediaRecorder.instances.push(this); }
  start() { this.state = 'recording'; }
  pause() { this.state = 'paused'; } resume() { this.state = 'recording'; }
  stop() { if (this.state === 'inactive') return; this.state = 'inactive'; this.ondataavailable?.({ data: new Blob([new Uint8Array(FakeMediaRecorder.payload)]) }); this.onstop?.(); }
}
const ctxInstances: FakeAudioContext[] = [];
class FakeAudioContext {
  static initialState = 'running'; static resumeWorks = true;
  state = FakeAudioContext.initialState; closed = false; destination = { id: 'dest' }; connections: unknown[] = [];
  gains: { gain: { value: number } }[] = []; resumeCalls = 0;
  constructor() { ctxInstances.push(this); }
  createAnalyser() { return { fftSize: 0, frequencyBinCount: 4, getByteFrequencyData() {} }; }
  createMediaStreamSource() { const c = this.connections; return { connect: (n: unknown) => c.push(n) }; }
  createGain() { const c = this.connections; const g = { gain: { value: 0 }, connect: (n: unknown) => c.push(n) }; this.gains.push(g); return g; }
  resume() { this.resumeCalls++; if (FakeAudioContext.resumeWorks) this.state = 'running'; return Promise.resolve(); }
  close() { this.closed = true; return Promise.resolve(); }
}

let getUserMedia: ReturnType<typeof vi.fn>;
let chromeStub: any;
let storageData: Record<string, unknown>;

function setupChrome(over: Partial<{ capture: any; getMediaStreamId: any; query: any; noTabCapture: boolean }> = {}) {
  chromeStub = {
    runtime: { lastError: undefined as undefined | { message: string } },
    tabs: { query: over.query ?? vi.fn(async () => [{ id: 7, title: 'Lecture 1 - YouTube' }]) },
    tabCapture: over.noTabCapture ? undefined : {
      capture: over.capture ?? vi.fn((_o: unknown, cb: (s: unknown) => void) => cb(new FakeStream([new FakeTrack()]))),
      getMediaStreamId: over.getMediaStreamId ?? vi.fn((_o: unknown, cb: (id: string) => void) => cb('stream-id-1')),
    },
    storage: { local: { get: vi.fn(async (k: string) => ({ [k]: storageData[k] })), set: vi.fn(async (o: Record<string, unknown>) => { Object.assign(storageData, o); }) } },
  };
  vi.stubGlobal('chrome', chromeStub);
}
/** Makes a chrome callback API fail the way Chrome does (via runtime.lastError). */
const failWith = (msg: string) => vi.fn((_o: unknown, cb: (x?: unknown) => void) => { chromeStub.runtime.lastError = { message: msg }; cb(undefined); chromeStub.runtime.lastError = undefined; });

beforeEach(() => {
  storageData = {}; FakeMediaRecorder.instances = []; FakeMediaRecorder.payload = 5000; ctxInstances.length = 0;
  FakeAudioContext.initialState = 'running'; FakeAudioContext.resumeWorks = true;
  getUserMedia = vi.fn(async () => new FakeStream([new FakeTrack()]));
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  setupChrome();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const load = () => import('../src/services/recording');

// ── Browser Tab Audio ─────────────────────────────────────────────────────────
describe('Browser Tab Audio (chrome.tabCapture)', () => {
  it('captures the active tab without any microphone request and keeps the tab audible', async () => {
    const { TabAudioRecorder } = await load();
    const r = new TabAudioRecorder(vi.fn());
    await r.start();
    expect(chromeStub.tabCapture.capture).toHaveBeenCalledWith({ audio: true, video: false }, expect.any(Function));
    expect(getUserMedia).not.toHaveBeenCalled();                      // ← no microphone API at all
    expect(r.source).toBe('tab'); expect(r.tabTitle).toBe('Lecture 1 - YouTube');
    const ctx = ctxInstances[0];
    expect(ctx.connections).toContain(ctx.destination);               // routed to the speakers → user still hears it
    await r.stop();
  });

  it('resumes a suspended AudioContext (created in the click) and passes tab audio at gain 1.0', async () => {
    FakeAudioContext.initialState = 'suspended';   // Brave autoplay policy in the overlay iframe
    const { TabAudioRecorder } = await load();
    const warn = vi.fn();
    const r = new TabAudioRecorder(vi.fn(), undefined, warn);
    await r.start();
    const ctx = ctxInstances[0];
    expect(ctx.resumeCalls).toBeGreaterThanOrEqual(1);
    expect(ctx.state).toBe('running');                       // sound reaches the speakers again
    expect(ctx.gains[0].gain.value).toBe(1.0);
    expect(ctx.connections).toContain(ctx.destination);
    expect(warn).toHaveBeenCalledWith(null);
    await r.stop();
  });

  it('warns visibly (instead of silent recording) when playback stays suspended', async () => {
    FakeAudioContext.initialState = 'suspended'; FakeAudioContext.resumeWorks = false;
    const { TabAudioRecorder } = await load();
    const warn = vi.fn();
    const r = new TabAudioRecorder(vi.fn(), undefined, warn);
    await r.start();
    expect(warn.mock.calls.some((c) => typeof c[0] === 'string' && /could not be played back/.test(c[0]))).toBe(true);
    expect(r.isActive()).toBe(true);                          // recording itself still runs
    await r.stop();
    expect(warn).toHaveBeenLastCalledWith(null);
  });

  it('emits valid chunks on the 8 s cadence with correct start times', async () => {
    const { TabAudioRecorder, CHUNK_MS } = await load();
    const onChunk = vi.fn();
    const r = new TabAudioRecorder(onChunk); await r.start();
    await vi.advanceTimersByTimeAsync(CHUNK_MS + 10);
    await vi.advanceTimersByTimeAsync(CHUNK_MS);
    expect(onChunk).toHaveBeenCalledTimes(2);
    const [blob, startMs] = onChunk.mock.calls[0];
    expect(blob.size).toBe(5000); expect(blob.type).toBe('audio/webm;codecs=opus'); expect(startMs).toBe(0);
    expect(onChunk.mock.calls[1][1]).toBeGreaterThanOrEqual(CHUNK_MS);
    await r.stop();
  });

  it('discards empty and headers-only chunks instead of sending them', async () => {
    const { TabAudioRecorder, CHUNK_MS } = await load();
    const onChunk = vi.fn();
    const r = new TabAudioRecorder(onChunk); await r.start();
    FakeMediaRecorder.payload = 0; await vi.advanceTimersByTimeAsync(CHUNK_MS + 10);
    FakeMediaRecorder.payload = 300; await vi.advanceTimersByTimeAsync(CHUNK_MS);
    expect(onChunk).not.toHaveBeenCalled();
    expect(r.discardedChunks).toBe(2);
    FakeMediaRecorder.payload = 5000; await vi.advanceTimersByTimeAsync(CHUNK_MS);
    expect(onChunk).toHaveBeenCalledTimes(1);
    await r.stop();
  });

  it('refuses to report success when the stream has no audio track, and releases it', async () => {
    const video = new FakeTrack(); video.kind = 'video';
    setupChrome({ capture: vi.fn((_o: unknown, cb: (s: unknown) => void) => cb(new FakeStream([video]))) });
    const { TabAudioRecorder } = await load();
    await expect(new TabAudioRecorder(vi.fn()).start()).rejects.toMatchObject({ code: 'no-audio' });
    expect(video.stopped).toBe(true);
  });

  it('explains how to grant access when Chrome says the extension was not invoked — and never says "No microphone"', async () => {
    setupChrome({ capture: failWith('Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.') });
    const { TabAudioRecorder } = await load();
    const err = await new TabAudioRecorder(vi.fn()).start().catch((e) => e);
    expect(err.code).toBe('not-invoked');
    expect(err.message).toMatch(/toolbar icon/i);
    expect(err.message).not.toMatch(/microphone/i);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('reports "already captured" clearly', async () => {
    setupChrome({ capture: failWith('Cannot capture a tab with an active stream.') });
    const { TabAudioRecorder } = await load();
    await expect(new TabAudioRecorder(vi.fn()).start()).rejects.toMatchObject({ code: 'busy' });
  });

  it('falls back to the documented stream-id route using a TAB source (never a device) if direct capture is unavailable', async () => {
    setupChrome({ capture: failWith('capture is not supported in this context') });
    const { TabAudioRecorder } = await load();
    const r = new TabAudioRecorder(vi.fn()); await r.start();
    expect(chromeStub.tabCapture.getMediaStreamId).toHaveBeenCalledWith({ targetTabId: 7 }, expect.any(Function));
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia.mock.calls[0][0]).toEqual({ audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: 'stream-id-1' } }, video: false });
    await r.stop();
  });

  it('when both routes fail the error is about tab capture, even if the browser says NotFoundError', async () => {
    setupChrome({ capture: failWith('boom') });
    getUserMedia.mockRejectedValue(Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' }));
    const { TabAudioRecorder } = await load();
    const err = await new TabAudioRecorder(vi.fn()).start().catch((e) => e);
    expect(err.message).toMatch(/Tab audio capture failed/);
    expect(err.message).not.toMatch(/No microphone found/);
  });

  it('is unsupported (not silently mic) when chrome.tabCapture does not exist', async () => {
    setupChrome({ noTabCapture: true });
    const { TabAudioRecorder } = await load();
    await expect(new TabAudioRecorder(vi.fn()).start()).rejects.toMatchObject({ code: 'unsupported' });
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('stop() stops every track, closes the AudioContext, returns the full recording, and is idempotent', async () => {
    const track = new FakeTrack();
    setupChrome({ capture: vi.fn((_o: unknown, cb: (s: unknown) => void) => cb(new FakeStream([track]))) });
    const { TabAudioRecorder } = await load();
    const r = new TabAudioRecorder(vi.fn()); await r.start();
    const blob = await r.stop();
    expect(blob?.size).toBeGreaterThan(0);
    expect(track.stopped).toBe(true); expect(ctxInstances[0].closed).toBe(true);
    expect(FakeMediaRecorder.instances.every((m) => m.state === 'inactive')).toBe(true);
    expect(await r.stop()).toBe(blob);
  });

  it('pause stops chunking; resume starts a new chunk', async () => {
    const { TabAudioRecorder, CHUNK_MS } = await load();
    const onChunk = vi.fn();
    const r = new TabAudioRecorder(onChunk); await r.start();
    await vi.advanceTimersByTimeAsync(3000);
    r.pause();                                              // flushes the 3 s heard so far
    expect(onChunk).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CHUNK_MS * 3);        // paused: nothing more
    expect(onChunk).toHaveBeenCalledTimes(1);
    r.resume();
    await vi.advanceTimersByTimeAsync(CHUNK_MS + 10);
    expect(onChunk).toHaveBeenCalledTimes(2);
    await r.stop();
  });

  it('reports an error (and hands over the partial recording) when the tab capture ends by itself', async () => {
    const track = new FakeTrack();
    setupChrome({ capture: vi.fn((_o: unknown, cb: (s: unknown) => void) => cb(new FakeStream([track]))) });
    const { TabAudioRecorder } = await load();
    const onError = vi.fn();
    const r = new TabAudioRecorder(vi.fn(), onError); await r.start();
    track.fireEnded();
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toMatchObject({ code: 'ended' });
    expect(onError.mock.calls[0][1]).toBeInstanceOf(Blob);
    expect(track.stopped).toBe(true);
  });
});

// ── Microphone is optional and explicit ───────────────────────────────────────
describe('Microphone (optional source)', () => {
  it('only the Microphone recorder calls getUserMedia, and its "No microphone found" points to the other sources', async () => {
    getUserMedia.mockRejectedValue(Object.assign(new Error('x'), { name: 'NotFoundError' }));
    const { MicRecorder } = await load();
    const err = await new MicRecorder(vi.fn()).start().catch((e) => e);
    expect(err).toMatchObject({ code: 'no-device' });
    expect(err.message).toMatch(/No microphone found/); expect(err.message).toMatch(/Browser Tab Audio/);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });
  it('maps a denied permission', async () => {
    getUserMedia.mockRejectedValue(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
    const { MicRecorder } = await load();
    await expect(new MicRecorder(vi.fn()).start()).rejects.toMatchObject({ code: 'denied' });
  });
});

// ── Source selection ──────────────────────────────────────────────────────────
describe('source selection', () => {
  it('defaults to Browser Tab Audio and only accepts known values', async () => {
    const { loadSource, saveSource } = await import('../src/services/storage');
    expect(await loadSource()).toBe('tab');
    await saveSource('system'); expect(await loadSource()).toBe('system');
    await saveSource('mic'); expect(await loadSource()).toBe('mic');
    storageData['mm_audio_source'] = 'garbage'; expect(await loadSource()).toBe('tab');
  });
  it('labels', async () => {
    const { SOURCE_LABELS } = await load();
    expect(SOURCE_LABELS).toEqual({ tab: 'Browser Tab Audio', system: 'Computer Audio (Windows)', mic: 'Microphone' });
  });
  it('App.tsx has no automatic microphone fallback: MicRecorder is created in exactly one place, the explicit "mic" branch', () => {
    const app = readFileSync('src/sidepanel/App.tsx', 'utf8');
    expect(app.match(/new MicRecorder\(/g)).toHaveLength(1);
    expect(app).not.toMatch(/fall(ing)? back to microphone/i);
    expect(app).toMatch(/else \{\s*const m = new MicRecorder/);   // the final `else` of the 'tab' / 'system' / 'mic' chain
    expect(readFileSync('src/services/recording.ts', 'utf8').match(/getUserMedia\(/g)).toHaveLength(2); // mic + tab stream-id route
  });
});

// ── Computer Audio client (polling the sidecar through Node) ──────────────────
describe('LoopbackRecorder (system audio client)', () => {
  type Route = (url: string, init?: RequestInit) => { status?: number; body: unknown } | Promise<never>;
  let calls: { url: string; init?: RequestInit }[];
  const mockFetch = (route: Route) => {
    calls = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string, init?: RequestInit) => {
      calls.push({ url: u, init });
      const r = await route(u, init) as { status?: number; body: unknown };
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    }));
  };
  const poll = (over: Record<string, unknown> = {}) => ({ session: 'S1', events: [], next: 0, recording: true, paused: false, level: 0.2, error: null, device: 'Speakers', ...over });

  it('start() sends device + language to /api/loopback/start and then delivers polled text with stable ids and a cursor', async () => {
    let n = 0;
    mockFetch((u) => {
      if (u.endsWith('/api/loopback/start')) return { body: { ok: true, session: 'S1', device: 'Speakers' } };
      n++;
      return { body: n === 1 ? poll({ events: [{ seq: 1, startMs: 0, text: 'hello', language: 'en' }, { seq: 2, startMs: 8000, text: 'world', language: 'en' }], next: 2 }) : poll({ next: 2 }) };
    });
    const { LoopbackRecorder } = await load();
    const got: any[] = [];
    const r = new LoopbackRecorder((s) => got.push(...s), vi.fn(), { device: 'Speakers', language: 'hi' });
    await r.start();
    expect(JSON.parse(String(calls[0].init!.body))).toEqual({ language: 'hi', device: 'Speakers' });
    await r.poll(); await r.poll();
    expect(got).toEqual([
      { id: 'lb-S1-1', startMs: 0, text: 'hello', language: 'en' },
      { id: 'lb-S1-2', startMs: 8000, text: 'world', language: 'en' },
    ]);
    expect(calls[1].url).toMatch(/\/api\/loopback\/events\?session=S1&since=0$/);
    expect(calls[2].url).toMatch(/since=2$/);                                  // cursor advanced
    expect(r.level()).toBe(0.2);
    await r.stop();
  });

  it('start() failure surfaces the sidecar message (e.g. not Windows) and never tries a microphone', async () => {
    mockFetch(() => ({ status: 501, body: { error: "Computer-audio capture is implemented for Windows (WASAPI loopback) only; this sidecar is running on 'linux'." } }));
    const { LoopbackRecorder } = await load();
    const err = await new LoopbackRecorder(vi.fn(), vi.fn()).start().catch((e) => e);
    expect(err.message).toMatch(/Windows/);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('start() with the server down gives an actionable message', async () => {
    mockFetch(() => Promise.reject(new TypeError('fetch failed')) as never);
    const { LoopbackRecorder } = await load();
    const err = await new LoopbackRecorder(vi.fn(), vi.fn()).start().catch((e) => e);
    expect(err).toMatchObject({ code: 'server' }); expect(err.message).toMatch(/python start.py/);
  });

  it('surfaces a device-lost error from the sidecar through onError (after delivering the last text)', async () => {
    mockFetch((u) => u.endsWith('/start') ? { body: { session: 'S1', device: 'Speakers' } }
      : { body: poll({ recording: false, error: "The audio output 'Speakers' stopped delivering audio (it was unplugged, disabled or changed). Press Start to capture again.", events: [{ seq: 1, startMs: 0, text: 'last words' }], next: 1 }) });
    const { LoopbackRecorder } = await load();
    const onSeg = vi.fn(), onErr = vi.fn();
    const r = new LoopbackRecorder(onSeg, onErr); await r.start(); await r.poll();
    expect(onSeg).toHaveBeenCalledTimes(1);
    expect(onErr).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Press Start') }));
    await r.stop();
  });

  it('detects a restarted sidecar (session id changed)', async () => {
    mockFetch((u) => u.endsWith('/start') ? { body: { session: 'S1', device: 'D' } } : { body: poll({ session: 'OTHER' }) });
    const { LoopbackRecorder } = await load();
    const onErr = vi.fn(); const r = new LoopbackRecorder(vi.fn(), onErr); await r.start(); await r.poll();
    expect(onErr).toHaveBeenCalledWith(expect.objectContaining({ code: 'ended' }));
  });

  it('tolerates a few failed polls but reports a lost server after four', async () => {
    mockFetch((u) => u.endsWith('/start') ? { body: { session: 'S1', device: 'D' } } : Promise.reject(new TypeError('down')) as never);
    const { LoopbackRecorder } = await load();
    const onErr = vi.fn(); const r = new LoopbackRecorder(vi.fn(), onErr); await r.start();
    for (let i = 0; i < 3; i++) await r.poll();
    expect(onErr).not.toHaveBeenCalled();
    await r.poll();
    expect(onErr).toHaveBeenCalledWith(expect.objectContaining({ code: 'server' }));
  });

  it('pause/resume are forwarded and the UI timer does not run while paused', async () => {
    mockFetch((u) => u.endsWith('/start') ? { body: { session: 'S1', device: 'D' } } : { body: { ok: true } });
    const { LoopbackRecorder } = await load();
    const r = new LoopbackRecorder(vi.fn(), vi.fn(), { pollMs: 1e9 }); await r.start();
    vi.advanceTimersByTime(2000); r.pause(); await vi.advanceTimersByTimeAsync(0);
    expect(calls.at(-1)!.url).toMatch(/\/api\/loopback\/pause$/);
    vi.advanceTimersByTime(5000); expect(Math.round(r.elapsed() / 1000)).toBe(2);
    r.resume(); await vi.advanceTimersByTimeAsync(0); expect(calls.at(-1)!.url).toMatch(/\/api\/loopback\/resume$/);
    vi.advanceTimersByTime(1000); expect(Math.round(r.elapsed() / 1000)).toBe(3);
    await r.stop();
  });

  it('stop() asks the sidecar to stop, then drains the final chunk text without raising an error', async () => {
    mockFetch((u) => {
      if (u.endsWith('/start')) return { body: { session: 'S1', device: 'D' } };
      if (u.endsWith('/stop')) return { body: { ok: true } };
      return { body: poll({ recording: false, events: [{ seq: 1, startMs: 0, text: 'tail' }], next: 1 }) };
    });
    const { LoopbackRecorder } = await load();
    const onSeg = vi.fn(), onErr = vi.fn();
    const r = new LoopbackRecorder(onSeg, onErr, { pollMs: 1e9 }); await r.start();
    expect(await r.stop()).toBeNull();
    expect(calls.some((c) => c.url.endsWith('/api/loopback/stop'))).toBe(true);
    expect(onSeg).toHaveBeenCalledWith([expect.objectContaining({ text: 'tail' })]);
    expect(onErr).not.toHaveBeenCalled();
  });

  it('status() never throws: unreachable server → unsupported with a reason', async () => {
    mockFetch(() => Promise.reject(new TypeError('down')) as never);
    const { LoopbackRecorder } = await load();
    const st = await LoopbackRecorder.status();
    expect(st.supported).toBe(false); expect(st.reason).toMatch(/Cannot reach/);
  });
  it('status() passes devices through', async () => {
    mockFetch(() => ({ body: { supported: true, recording: false, devices: [{ id: 'A', name: 'A', isDefault: true }], defaultDevice: 'A' } }));
    const { LoopbackRecorder } = await load();
    expect((await LoopbackRecorder.status()).devices).toHaveLength(1);
  });
});
