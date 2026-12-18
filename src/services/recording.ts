import { getBackendUrl } from './storage';

// ── Shared types ──────────────────────────────────────────────────────────────

/** Where the audio comes from. Each source is independent: there is NO automatic fallback between them. */
export type AudioSource = 'tab' | 'system' | 'mic';
export const SOURCE_LABELS: Record<AudioSource, string> = {
  tab: 'Browser Tab Audio',
  system: 'Computer Audio (Windows)',
  mic: 'Microphone',
};

export type RecErrorCode =
  | 'denied' | 'no-device' | 'unsupported' | 'no-audio'
  | 'not-invoked' | 'busy' | 'ended' | 'server' | 'other';
export type RecError = { code: RecErrorCode; message: string };

export const CHUNK_MS = 8000;
/** A WebM chunk smaller than this holds headers only (no audio) and is discarded instead of being sent to Whisper. */
export const MIN_CHUNK_BYTES = 800;

const recErr = (code: RecErrorCode, message: string): RecError => ({ code, message });
export const errorMessage = (e: unknown): string =>
  (e && typeof e === 'object' && 'message' in e && typeof (e as { message: unknown }).message === 'string')
    ? (e as { message: string }).message : String(e);

// ── Chunked MediaStream recorder (shared by tab audio and the optional mic) ───

/**
 * One full-length recorder (for the download) + short self-contained chunks (for transcription).
 * Subclasses only decide HOW the MediaStream is obtained (`acquire`). A subclass can never silently
 * swap to another source: if acquire() fails, start() fails.
 */
export abstract class StreamRecorder {
  abstract readonly source: AudioSource;
  /** Route the captured stream to the speakers (tab capture mutes the tab locally otherwise). */
  protected playback = false;
  protected abstract acquire(): Promise<MediaStream>;
  /** Message used when the stream has no audio track. */
  protected noAudioMessage() { return 'No audio track was captured, so nothing can be recorded.'; }

  private stream: MediaStream | null = null;
  private full: MediaRecorder | null = null;
  private chunk: MediaRecorder | null = null;
  private fullParts: Blob[] = [];
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private active = false;
  private elapsedBase = 0;
  private resumedAt = 0;
  private stopping: Promise<Blob | null> | null = null;
  private failed = false;
  /** Number of chunks dropped because they contained no audio data. */
  discardedChunks = 0;

  constructor(
    protected onChunk: (blob: Blob, startMs: number) => void,
    protected onError?: (e: RecError, partial?: Blob | null) => void,
    /** Called when tab audio is recording but cannot be played back to the speakers. */
    protected onPlaybackWarning?: (msg: string | null) => void,
  ) {}

  static mime(): string | undefined {
    if (typeof MediaRecorder === 'undefined') return undefined;
    return ['audio/webm;codecs=opus', 'audio/webm'].find((m) => MediaRecorder.isTypeSupported(m));
  }
  elapsed() { return this.elapsedBase + (this.active ? performance.now() - this.resumedAt : 0); }
  isActive() { return this.active; }

  async start(): Promise<void> {
    const mime = StreamRecorder.mime();
    if (!mime) throw recErr('unsupported', 'Audio recording (MediaRecorder with WebM) is not supported in this browser.');
    this.stopping = null; this.failed = false; this.discardedChunks = 0;

    // Create + resume the AudioContext NOW, synchronously inside the Start
    // click. Creating it after the async tabCapture call loses the user
    // gesture, so Brave/Chrome leaves it "suspended": the tab is captured
    // (and muted locally) but nothing reaches the speakers — recording
    // happens in silence. That was the v0.5.1 bug.
    if (this.playback) {
      try {
        this.ctx = new AudioContext();
        if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => {});
      } catch { this.ctx = null; }
    }

    let stream: MediaStream;
    try { stream = await this.acquire(); }
    catch (e) { await this.ctx?.close().catch(() => {}); this.ctx = null; throw e; }
    const tracks = stream.getAudioTracks();
    if (!tracks.length) {
      stream.getTracks().forEach((t) => t.stop());
      await this.ctx?.close().catch(() => {}); this.ctx = null;
      throw recErr('no-audio', this.noAudioMessage());
    }
    this.stream = stream;
    try {
      tracks[0].addEventListener('ended', () => this.fail(recErr('ended',
        'Audio capture ended (the captured tab was closed, or capture was stopped from the browser).')));
      if (!this.ctx) this.ctx = new AudioContext();
      this.analyser = this.ctx.createAnalyser(); this.analyser.fftSize = 64;
      const src = this.ctx.createMediaStreamSource(stream);
      src.connect(this.analyser);
      if (this.playback) {
        // Passthrough at full volume so the user keeps hearing the tab.
        const gain = this.ctx.createGain(); gain.gain.value = 1.0;
        src.connect(gain); gain.connect(this.ctx.destination);
        await this.ensurePlayback();
      }
      this.fullParts = []; this.elapsedBase = 0;
      this.full = new MediaRecorder(stream, { mimeType: mime });
      this.full.ondataavailable = (e) => { if (e.data.size) this.fullParts.push(e.data); };
      this.full.start(1000);
      this.begin();
    } catch (e) {
      await this.release();
      throw recErr('other', `Could not start recording: ${errorMessage(e)}`);
    }
  }

  /**
   * Make sure the passthrough context is actually running. Retries on the
   * next click/keypress inside the panel (a fresh user gesture) and warns
   * visibly instead of recording in silence.
   */
  async ensurePlayback(): Promise<boolean> {
    if (!this.playback || !this.ctx) return true;
    if (this.ctx.state === 'suspended') await this.ctx.resume().catch(() => {});
    const running = this.ctx.state === 'running';
    if (running) { this.onPlaybackWarning?.(null); return true; }
    this.onPlaybackWarning?.('Recording is running, but the tab sound could not be played back (browser blocked audio). Click anywhere in the MeetMind panel to bring the sound back.');
    if (typeof document !== 'undefined') {
      const retry = () => { void this.ensurePlayback(); };
      document.addEventListener('pointerdown', retry, { once: true });
      document.addEventListener('keydown', retry, { once: true });
    }
    return false;
  }

  private begin() { this.active = true; this.resumedAt = performance.now(); this.startChunk(); }

  private startChunk() {
    if (!this.stream) return;
    const startMs = this.elapsed();
    const rec = new MediaRecorder(this.stream, { mimeType: StreamRecorder.mime() });
    const parts: Blob[] = [];
    rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
    rec.onstop = () => {
      const size = parts.reduce((n, p) => n + p.size, 0);
      if (size >= MIN_CHUNK_BYTES) this.onChunk(new Blob(parts, { type: rec.mimeType || 'audio/webm' }), startMs);
      else this.discardedChunks++; // empty/headers-only chunk: never sent to the server
    };
    rec.start(); this.chunk = rec;
    this.timer = setTimeout(() => { if (this.active) { if (rec.state !== 'inactive') rec.stop(); this.startChunk(); } }, CHUNK_MS);
  }
  private endChunk() {
    if (this.timer) clearTimeout(this.timer); this.timer = null;
    if (this.chunk && this.chunk.state !== 'inactive') this.chunk.stop();
    this.chunk = null;
  }

  pause() { if (!this.active) return; this.elapsedBase = this.elapsed(); this.active = false; this.endChunk(); if (this.full?.state === 'recording') this.full.pause(); }
  resume() { void this.ensurePlayback(); if (this.active || !this.stream) return; if (this.full?.state === 'paused') this.full.resume(); this.begin(); }

  /** Stops everything, releases every track, returns the full WebM recording (idempotent). */
  stop(): Promise<Blob | null> {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      this.elapsedBase = this.elapsed(); this.active = false; this.endChunk();
      const full = this.full;
      const done = new Promise<void>((res) => { if (!full || full.state === 'inactive') return res(); full.onstop = () => res(); });
      if (full && full.state !== 'inactive') full.stop();
      await done;
      const blob = this.fullParts.length ? new Blob(this.fullParts, { type: StreamRecorder.mime() }) : null;
      await this.release();
      return blob;
    })();
    return this.stopping;
  }

  private async release() {
    this.stream?.getTracks().forEach((t) => t.stop()); this.stream = null;
    this.onPlaybackWarning?.(null);
    await this.ctx?.close().catch(() => {}); this.ctx = null; this.analyser = null; this.full = null;
  }

  protected fail(err: RecError) {
    if (this.failed) return; this.failed = true;
    void this.stop().then((blob) => this.onError?.(err, blob));
  }

  level(): number {
    if (!this.analyser || !this.active) return 0;
    const d = new Uint8Array(this.analyser.frequencyBinCount); this.analyser.getByteFrequencyData(d);
    return d.reduce((a, b) => a + b, 0) / d.length / 255;
  }
}

// ── Browser Tab Audio (chrome.tabCapture — never touches a microphone) ────────

type TabInfo = { id?: number; title?: string };

function classifyTabCaptureError(raw: string): RecError {
  if (/not been invoked|activeTab|Chrome pages|cannot be captured/i.test(raw)) {
    return recErr('not-invoked',
      'Chrome has not given MeetMind access to this tab yet. Click the MeetMind toolbar icon while you are on the tab you want to capture (YouTube, Meet, etc.), then press Start again. Chrome internal pages (chrome://…) cannot be captured.');
  }
  if (/active stream|already.*captur/i.test(raw)) {
    return recErr('busy', 'This tab is already being captured (by MeetMind or another extension). Stop the other capture and try again.');
  }
  return recErr('other', `Tab audio capture failed: ${raw}`);
}

const lastErr = () => chrome.runtime.lastError?.message;

/**
 * Records the audio of the ACTIVE tab using chrome.tabCapture. No microphone permission is requested and
 * "No microphone found" can never come from this class. Must be started from a user click.
 */
export class TabAudioRecorder extends StreamRecorder {
  readonly source = 'tab' as const;
  protected playback = true;
  tabTitle = '';

  protected noAudioMessage() {
    return 'Chrome returned a stream with no audio track for this tab. Make sure the tab is playing sound and try again.';
  }

  private captureDirect(): Promise<MediaStream> {
    return new Promise((resolve, reject) => {
      chrome.tabCapture.capture({ audio: true, video: false }, (stream) => {
        const m = lastErr();
        if (m) return reject(classifyTabCaptureError(m));
        if (!stream) return reject(recErr('other', 'Tab audio capture returned no stream.'));
        resolve(stream);
      });
    });
  }

  /** Documented MV3 route: tabCapture.getMediaStreamId → media stream with a *tab* source id (not a device). */
  private captureViaStreamId(tabId: number): Promise<MediaStream> {
    return new Promise((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
        const m = lastErr();
        if (m || !id) return reject(classifyTabCaptureError(m || 'No stream id returned.'));
        navigator.mediaDevices.getUserMedia({
          audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: id } },
          video: false,
        } as unknown as MediaStreamConstraints).then(resolve, (e: unknown) =>
          reject(recErr('other', `Tab audio capture failed: ${errorMessage(e)}`)));
      });
    });
  }

  protected async acquire(): Promise<MediaStream> {
    if (typeof chrome === 'undefined' || !chrome.tabCapture) {
      throw recErr('unsupported', 'Tab audio capture needs the Chrome "tabCapture" API (Chrome/Brave/Edge). It is not available here.');
    }
    const [tab] = (await chrome.tabs.query({ active: true, currentWindow: true })) as TabInfo[];
    if (!tab?.id) throw recErr('other', 'No active tab found to capture.');
    this.tabTitle = tab.title ?? '';
    try {
      return await this.captureDirect();
    } catch (first) {
      const e = first as RecError;
      if (e.code === 'not-invoked' || e.code === 'busy') throw e;
      try { return await this.captureViaStreamId(tab.id); }
      catch (second) { throw recErr('other', `${e.message} / ${(second as RecError).message}`); }
    }
  }
}

// ── Microphone (OPTIONAL, only when the user explicitly picks "Microphone") ───

export class MicRecorder extends StreamRecorder {
  readonly source = 'mic' as const;
  protected async acquire(): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) throw recErr('unsupported', 'Microphone recording is not supported here.');
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      const n = (e as DOMException).name;
      if (n === 'NotAllowedError' || n === 'SecurityError') throw recErr('denied', 'Microphone permission was denied. Allow it in the site/extension settings and try again.');
      if (n === 'NotFoundError' || n === 'OverconstrainedError') throw recErr('no-device', 'No microphone found. Choose "Browser Tab Audio" or "Computer Audio" instead — they do not need a microphone.');
      throw recErr('other', errorMessage(e));
    }
  }
}
export { MicRecorder as Recorder };

// ── Computer / system audio (Windows WASAPI loopback in the Python sidecar) ───
//
// The extension only talks to the Node server (port 8787, the only host in host_permissions).
// Node proxies /api/loopback/* to the sidecar. The sidecar captures + transcribes and buffers the
// results; this class polls /api/loopback/events and hands new text segments to the UI.

export interface LoopbackDevice { id: string; name: string; isDefault: boolean }
export interface LoopbackStatus {
  supported: boolean; reason?: string; recording: boolean; paused?: boolean; device?: string; error?: string | null;
  devices: LoopbackDevice[]; defaultDevice?: string;
}
export interface LoopbackSegment { id: string; startMs: number; text: string; language?: string }
interface LoopbackEvent { seq: number; startMs: number; text: string; language?: string }
interface PollResponse {
  session: string; events: LoopbackEvent[]; next: number; recording: boolean; paused: boolean;
  level: number; error: string | null; warning?: string | null; sttError?: string | null; device: string;
}

async function loopFetch<T>(path: string, init: RequestInit | undefined, timeoutMs: number): Promise<{ ok: boolean; status: number; json: T & { error?: string } }> {
  const base = await getBackendUrl();
  let res: Response;
  try { res = await fetch(base + path, { ...init, signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) {
    throw recErr('server', `Cannot reach the MeetMind server at ${base}. Start both services with: python start.py`);
  }
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  return { ok: res.ok, status: res.status, json };
}
const postJson = (path: string, body: unknown, timeoutMs = 10000) =>
  loopFetch<Record<string, unknown>>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }, timeoutMs);

export class LoopbackRecorder {
  readonly source = 'system' as const;
  private active = false;
  private paused = false;
  private stopped = false;
  private elapsedBase = 0;
  private resumedAt = 0;
  private session = '';
  private since = 0;
  private failures = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private lvl = 0;
  private deviceName = '';

  constructor(
    private onSegments: (segs: LoopbackSegment[]) => void,
    private onError: (e: RecError) => void,
    private opts: { device?: string; language?: string; pollMs?: number; onWarning?: (msg: string | null) => void } = {},
  ) {}

  /** Sidecar capability + the list of output devices that can be captured. Never throws. */
  static async status(): Promise<LoopbackStatus> {
    try {
      const r = await loopFetch<Partial<LoopbackStatus>>('/api/loopback/status', undefined, 3000);
      if (!r.ok) return { supported: false, reason: r.json.error || `Server returned ${r.status}`, recording: false, devices: [] };
      return { supported: !!r.json.supported, reason: r.json.reason, recording: !!r.json.recording, paused: r.json.paused, device: r.json.device,
        error: r.json.error ?? null, devices: r.json.devices ?? [], defaultDevice: r.json.defaultDevice };
    } catch (e) {
      return { supported: false, reason: errorMessage(e), recording: false, devices: [] };
    }
  }

  elapsed() { return this.elapsedBase + (this.active && !this.paused ? performance.now() - this.resumedAt : 0); }
  level() { return this.active && !this.paused ? this.lvl : 0; }
  getDeviceName() { return this.deviceName; }

  async start(): Promise<void> {
    const r = await postJson('/api/loopback/start', { language: this.opts.language || undefined, device: this.opts.device || undefined });
    if (!r.ok) throw recErr(r.status === 503 ? 'server' : 'no-device', r.json.error || 'Computer-audio capture could not be started.');
    this.session = String(r.json.session ?? ''); this.deviceName = String(r.json.device ?? '');
    this.since = 0; this.failures = 0; this.stopped = false; this.paused = false;
    this.active = true; this.elapsedBase = 0; this.resumedAt = performance.now();
    this.schedulePoll();
  }

  private schedulePoll() {
    if (this.stopped) return;
    this.pollTimer = setTimeout(() => { void this.poll().finally(() => this.schedulePoll()); }, this.opts.pollMs ?? 1500);
  }

  /** One polling round: fetch new text, surface errors. Exposed for tests. */
  async poll(drain = false): Promise<void> {
    if (this.stopped && !drain) return;
    let r;
    try { r = await loopFetch<PollResponse>(`/api/loopback/events?session=${encodeURIComponent(this.session)}&since=${this.since}`, undefined, 5000); }
    catch (e) {
      if (!drain && ++this.failures >= 4) this.fail(e as RecError);
      return;
    }
    if (!r.ok) {
      if (!drain && ++this.failures >= 4) this.fail(recErr('server', r.json.error || `Server returned ${r.status} while reading computer-audio text.`));
      return;
    }
    this.failures = 0;
    const j = r.json;
    if (j.session !== this.session) { if (!drain) this.fail(recErr('ended', 'The sidecar restarted, so the computer-audio session was lost. Press Start again.')); return; }
    this.lvl = j.level ?? 0;
    this.opts.onWarning?.(j.sttError || j.warning || null); // capture keeps running; the UI just shows why text may be missing
    if (j.events?.length) {
      this.since = Math.max(this.since, j.next ?? 0);
      this.onSegments(j.events.map((ev) => ({ id: `lb-${j.session}-${ev.seq}`, startMs: ev.startMs, text: ev.text, language: ev.language })));
    }
    if (!j.recording && !drain && !this.stopped) {
      this.fail(j.error ? recErr('other', j.error) : recErr('ended', 'Computer-audio capture stopped.'));
    }
  }

  private fail(err: RecError) {
    if (this.stopped) return;
    this.stopped = true; this.active = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.onError(err);
  }

  pause() {
    if (!this.active || this.paused) return;
    this.elapsedBase = this.elapsed(); this.paused = true;
    // A failed pause must not kill the whole session in the UI while capture keeps
    // running in the sidecar: revert local state and warn instead.
    void postJson('/api/loopback/pause', {}).then((r) => { if (!r.ok) throw new Error(r.json.error || 'Pause failed.'); })
      .catch((e) => { this.paused = false; this.resumedAt = performance.now(); this.opts.onWarning?.(`Pause did not reach the capture service (${errorMessage(e)}). Recording is still running.`); });
  }
  resume() {
    if (!this.active || !this.paused) return;
    this.paused = false; this.resumedAt = performance.now();
    void postJson('/api/loopback/resume', {}).then((r) => { if (!r.ok) throw new Error(r.json.error || 'Resume failed.'); })
      .catch((e) => { this.paused = true; this.opts.onWarning?.(`Resume did not reach the capture service (${errorMessage(e)}). Still paused.`); });
  }

  /** Stops capture, waits for the sidecar to transcribe the final partial chunk, drains the last text. */
  async stop(): Promise<Blob | null> {
    this.elapsedBase = this.elapsed(); this.active = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    const alreadyFailed = this.stopped;
    try { await postJson('/api/loopback/stop', {}, 45000); } catch { /* server gone: nothing more to do */ }
    if (!alreadyFailed && this.session) await this.poll(true); // pick up the final chunk's text
    this.stopped = true;
    return null; // system audio is transcribed in the sidecar; there is no WebM to download
  }
}
