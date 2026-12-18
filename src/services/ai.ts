import type { ChatMsg } from '../types';
import { getBackendUrl } from './storage';
import { headersFor, loadAiSettings } from './settings';

export class AiError extends Error {
  constructor(message: string, public code: string) { super(message); }
}

const ERR_MARK = '\u0000MM_ERR:';
/** Server error codes → client codes. Messages from the server are already safe and readable. */
async function toError(res: Response): Promise<AiError> {
  let body: { error?: string; code?: string } = {};
  try { body = await res.json(); } catch { /* ignore */ }
  const m = body.error;
  switch (body.code) {
    case 'no_key': return new AiError(m || 'No NVIDIA API key. Open AI Settings and add your key.', 'no_key');
    case 'auth': return new AiError(m || 'The API key was rejected (401).', 'auth');
    case 'forbidden': return new AiError(m || 'Access refused (403).', 'auth');
    case 'rate_limit': return new AiError(m || 'Rate limit or quota reached (429). Try again shortly.', 'rate_limit');
    case 'model_unavailable': return new AiError(m || 'This model is not available. Pick another in AI Settings.', 'model_unavailable');
    case 'timeout': return new AiError(m || 'The provider timed out.', 'timeout');
    case 'unreachable': return new AiError(m || 'The AI provider is unreachable.', 'service');
    case 'empty_input': return new AiError(m || 'There is nothing to send.', 'empty');
    case 'malformed': return new AiError(m || 'The provider sent an unusable answer.', 'malformed');
    case 'bad_request': return new AiError(m || 'The request was rejected.', 'bad_request');
  }
  if (res.status === 401) return new AiError('Authentication error (401). Check your API key in AI Settings.', 'auth');
  if (res.status === 429) return new AiError('Rate limit or quota reached (429). Try again shortly.', 'rate_limit');
  if (res.status === 503) return new AiError(m || 'Service unavailable (503). Is the AI provider running?', 'service');
  if (res.status === 413) return new AiError('The request is too large.', 'too_large');
  return new AiError(m || `Server error (${res.status}).`, 'server');
}

async function post(path: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal, withAi = false) {
  const base = await getBackendUrl();
  const ctrl = new AbortController();
  if (withAi) init = { ...init, headers: { ...headersFor(await loadAiSettings()), ...(init.headers as Record<string, string> | undefined) } };
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  if (signal?.aborted) ctrl.abort(); else signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
  try {
    const res = await fetch(base + path, { ...init, signal: ctrl.signal });
    if (!res.ok) throw await toError(res);
    return res;
  } catch (e) {
    if (e instanceof AiError) throw e;
    if ((e as Error).name === 'AbortError') throw new AiError(signal?.aborted ? 'Stopped.' : 'Request timed out.', 'timeout');
    throw new AiError(`Cannot reach the MeetMind server at ${base}. Start both services with: python start.py`, 'network');
  } finally { clearTimeout(timer); }
}

/** Streams assistant text. `context` is optional user-selected transcript/OCR/page text. */
export async function streamChat(messages: ChatMsg[], context: string | null, onDelta: (t: string) => void, signal?: AbortSignal) {
  const res = await post('/api/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: messages.map(({ role, content }) => ({ role, content })), context }),
  }, 120000, signal, true);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let tail = ''; // holds a possible error trailer; never shown as text
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = tail + dec.decode(value, { stream: true }); tail = '';
      const i = chunk.indexOf(ERR_MARK);
      if (i >= 0) { if (i > 0) onDelta(chunk.slice(0, i)); tail = chunk.slice(i); continue; }
      // keep a partial marker (if the chunk ends in the middle of it) for the next read
      let keep = 0; for (let k = Math.min(ERR_MARK.length - 1, chunk.length); k > 0; k--) if (ERR_MARK.startsWith(chunk.slice(-k))) { keep = k; break; }
      if (chunk.length - keep > 0) onDelta(chunk.slice(0, chunk.length - keep)); tail = chunk.slice(chunk.length - keep);
    }
  } catch (e) {
    if ((e as Error).name === 'AbortError' || signal?.aborted) throw new AiError('Stopped.', 'cancelled');
    throw new AiError('The connection to the MeetMind server dropped.', 'network');
  }
  if (tail.startsWith(ERR_MARK)) {
    const [code, ...rest] = tail.slice(ERR_MARK.length).split(':');
    throw new AiError(rest.join(':') || 'The AI provider failed.', code || 'server');
  }
}

export interface TestResult { ok: boolean; provider: string; model: string; modelAvailable?: boolean; message: string }
/** Verifies the configured provider/key/model with a real (tiny) request. */
export async function testConnection(signal?: AbortSignal): Promise<TestResult> {
  const res = await post('/api/ai/test', { method: 'POST' }, 45000, signal, true);
  return (await res.json()) as TestResult;
}
export async function listNvidiaModels(signal?: AbortSignal): Promise<string[]> {
  // Always ask as NVIDIA: the user may still have Ollama selected while checking which models their key can use.
  const settings = { ...(await loadAiSettings()), provider: 'nvidia' as const };
  const res = await post('/api/ai/models', { method: 'GET', headers: headersFor(settings) }, 30000, signal);
  try { return ((await res.json()) as { models?: string[] }).models ?? []; }
  catch { throw new AiError('The server sent a response that is not valid JSON.', 'server'); }
}

/** Health of the local services, for the status banner. Never throws. */
export interface Health { server: boolean; sidecar: boolean; ollama: boolean }
export async function checkHealth(): Promise<Health> {
  try {
    const base = await getBackendUrl();
    const res = await fetch(base + '/api/health', { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { server: false, sidecar: false, ollama: false };
    const j = (await res.json()) as { sidecarOk?: boolean; ollama?: boolean };
    return { server: true, sidecar: !!j.sidecarOk, ollama: !!j.ollama };
  } catch { return { server: false, sidecar: false, ollama: false }; }
}

export type TaskName = 'summary' | 'actions' | 'notes' | 'learn' | 'ocr_explain' | 'email';
export interface ActionItem { title: string; assignee: string | null; deadline: string | null; priority: 'low' | 'medium' | 'high' | null; timestamp: string | null; quote: string | null; kind: 'explicit' | 'inferred' }
export interface LearnPack { notes: string[]; flashcards: { q: string; a: string }[]; quiz: { q: string; options: string[]; answer: number }[] }
interface Meta { provider: string; model: string; truncated?: boolean; inputTruncated?: boolean }
export async function runTask(task: 'summary' | 'notes' | 'email', text: string, signal?: AbortSignal): Promise<{ text: string } & Meta>;
export async function runTask(task: 'ocr_explain', text: string, signal?: AbortSignal, o?: { mode?: string; lang?: string }): Promise<{ text: string } & Meta>;
export async function runTask(task: 'actions', text: string, signal?: AbortSignal): Promise<{ items: ActionItem[]; dropped: number } & Meta>;
export async function runTask(task: 'learn', text: string, signal?: AbortSignal): Promise<LearnPack & Meta>;
export async function runTask(task: TaskName, text: string, signal?: AbortSignal, o: { mode?: string; lang?: string } = {}): Promise<any> {
  if (!text.trim()) throw new AiError('There is no text to work on. Record or capture something first.', 'empty');
  const res = await post('/api/ai/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task, text, ...o }) }, 100000, signal, true);
  try { return await res.json(); } catch { throw new AiError('The server sent a response that is not valid JSON.', 'server'); }
}

/**
 * Sends one self-contained audio chunk (WebM/Opus or WAV) to POST /api/transcribe.
 * Empty blobs are never sent. Returns trimmed text ('' when nothing was recognised).
 */
export async function transcribeChunk(blob: Blob, language?: string): Promise<{ text: string; detectedLang?: string }> {
  if (!blob || blob.size === 0) return { text: '' };
  const q = language ? `?language=${encodeURIComponent(language)}` : '';
  const res = await post('/api/transcribe' + q, { method: 'POST', headers: { 'Content-Type': blob.type || 'audio/webm' }, body: blob }, 90000);
  let j: { text?: unknown; language?: unknown };
  try { j = (await res.json()) as typeof j; }
  catch { throw new AiError('The server sent a response that is not valid JSON.', 'server'); }
  const text = typeof j.text === 'string' ? j.text.trim() : '';
  return { text, detectedLang: typeof j.language === 'string' && j.language ? j.language : undefined };
}

/** OCR for an image the extension already has (e.g. a tab screenshot as a data: URL). */
export async function ocrImage(dataUrl: string, lang = 'eng'): Promise<string> {
  if (!dataUrl.startsWith('data:image/')) throw new AiError('Screenshot is not a valid image.', 'server');
  const res = await post('/api/ocr', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image: dataUrl, lang }),
  }, 60000);
  let j: { text?: unknown };
  try { j = (await res.json()) as typeof j; } catch { throw new AiError('The server sent a response that is not valid JSON.', 'server'); }
  return typeof j.text === 'string' ? j.text.trim() : '';
}

/** Captures the full screen (or a region) via the sidecar OCR endpoint.
 *  Returns extracted text, or throws AiError on failure.
 *  Region params (x,y,w,h) are optional; if omitted the full screen is used.
 */
export async function ocrRegion(region?: { x: number; y: number; w: number; h: number }, lang = 'eng'): Promise<string> {
  const res = await post('/api/ocr', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(region ? { ...region, lang } : { lang }),
  }, 30000);
  let j: { text?: string };
  try { j = (await res.json()) as typeof j; } catch { throw new AiError('The server sent a response that is not valid JSON.', 'server'); }
  return (j.text ?? '').trim();
}

/** One ordered batch of segments. Ids come back unchanged; ids the model did not return are listed in `missing`. */
export async function translateBatch(segments: { id: string; text: string }[], targetLang: string, sourceLang?: string, signal?: AbortSignal): Promise<{ translations: { id: string; text: string }[]; missing: string[]; truncated: boolean; warning?: string }> {
  const res = await post('/api/translate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ segments, targetLang, sourceLang }),
  }, 100000, signal, true);
  let j: { translations?: { id: string; text: string }[]; missing?: string[]; truncated?: boolean; warning?: string };
  try { j = (await res.json()) as typeof j; } catch { throw new AiError('The server sent a response that is not valid JSON.', 'server'); }
  if (!Array.isArray(j.translations)) throw new AiError('The server sent an unusable translation.', 'malformed');
  return { translations: j.translations, missing: j.missing ?? [], truncated: !!j.truncated, warning: j.warning };
}

/**
 * Past-meetings Q&A: the extension searches saved meetings locally and sends
 * only the matching excerpts. The server prompt forces cited answers from
 * those excerpts alone (or an honest "not found").
 */
export async function askPastMeetings(question: string, excerpts: string, lang: 'hindi' | 'hinglish' | 'english', signal?: AbortSignal): Promise<{ text: string; warning?: string }> {
  const res = await post('/api/ai/past-meetings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, excerpts, lang }),
  }, 100000, signal, true);
  let j: { text?: unknown; warning?: unknown };
  try { j = (await res.json()) as typeof j; } catch { throw new AiError('The server sent a response that is not valid JSON.', 'server'); }
  if (typeof j.text !== 'string' || !j.text.trim()) throw new AiError('The model returned an empty reply.', 'malformed');
  return { text: j.text.trim(), warning: typeof j.warning === 'string' ? j.warning : undefined };
}
