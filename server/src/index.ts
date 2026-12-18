import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import {
  ProviderError, NvidiaProvider, buildMessages, createProvider, resolveConfig, type AiProvider,
} from './providers/index';
import {
  TASKS, MAX_TASK_TEXT, TRANSLATE_MAX_CHARS, TRANSLATE_MAX_SEGMENTS, taskMessages, parseActions, parseLearn,
  translateMessages, parseTranslation, isHindiTarget, hindiScriptProblem, pastMeetingsMessages, type PastLang, type TaskName,
} from './prompts';

// Minimal .env loader (server/.env) so no extra dependency is needed. Secrets are never required here: user keys arrive per request.
const envPath = new URL('../.env', import.meta.url);
if (existsSync(envPath)) for (const l of readFileSync(envPath, 'utf8').split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}

const SIDECAR_URL = process.env.SIDECAR_URL || 'http://127.0.0.1:8788';
const PORT = Number(process.env.PORT || 8787);
const EXTRA_ORIGINS = (process.env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
const ERR_MARK = '\u0000MM_ERR:'; // trailer the client looks for when a stream fails after it already started

const send = (res: http.ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body));
};
const sendErr = (res: http.ServerResponse, e: unknown) => {
  if (e instanceof ProviderError) return send(res, e.status, { error: e.message, code: e.code });
  throw e;
};
const readBody = (req: http.IncomingMessage, limit: number) => new Promise<Buffer>((ok, bad) => {
  const parts: Buffer[] = []; let n = 0; let over = false;
  // On overflow keep draining (discarding) instead of destroying the socket,
  // so the client actually receives the 413 response instead of a network error.
  req.on('data', (c: Buffer) => { n += c.length; if (n > limit) { over = true; parts.length = 0; } else if (!over) parts.push(c); });
  req.on('end', () => (over ? bad(new Error('too_large')) : ok(Buffer.concat(parts)))); req.on('error', bad);
});
async function readJson<T>(req: http.IncomingMessage, limit: number): Promise<T> {
  const raw = (await readBody(req, limit)).toString('utf8');
  try { return JSON.parse(raw || '{}') as T; } catch { throw new ProviderError('bad_request', 'Request body is not valid JSON.', 400); }
}
/** Aborts upstream work when the extension cancels (closes the connection). */
const abortOnClose = (res: http.ServerResponse) => { const c = new AbortController(); res.on('close', () => { if (!res.writableEnded) c.abort(); }); return c.signal; };

/** Only the extension (chrome-extension://…), tools without an Origin header, and explicit ALLOWED_ORIGIN entries may call this server. */
export function originAllowed(origin: string | undefined, host: string | undefined) {
  const hostOk = !host || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host); // blocks DNS-rebinding hostnames
  const originOk = !origin || origin.startsWith('chrome-extension://') || EXTRA_ORIGINS.includes(origin);
  return hostOk && originOk;
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin as string | undefined;
  if (!originAllowed(origin, req.headers.host)) return send(res, 403, { error: 'Origin not allowed.', code: 'forbidden' });
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-MM-Provider, X-MM-Model, X-MM-Key');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url || '/', 'http://x');
  try {
    if (url.pathname === '/api/health') {
      const cfg = resolveConfig(req.headers);
      let ollamaOk = false;
      if (cfg.provider === 'ollama' || process.env.OLLAMA_URL) {
        try { ollamaOk = (await fetch(`${process.env.OLLAMA_URL || 'http://127.0.0.1:11434'}/api/tags`, { signal: AbortSignal.timeout(2000) })).ok; } catch { /* not running */ }
      }
      let sidecarOk = false;
      try { sidecarOk = (await fetch(`${SIDECAR_URL}/health`, { signal: AbortSignal.timeout(2000) })).ok; } catch { /* not reachable */ }
      // For NVIDIA we do NOT call the upstream here (that would spend quota); use POST /api/ai/test for that.
      return send(res, 200, { ok: true, model: cfg.model, provider: cfg.provider, keyPresent: cfg.provider === 'nvidia' ? !!cfg.apiKey : undefined, ollama: ollamaOk, sidecar: SIDECAR_URL, sidecarOk });
    }

    // ── POST /api/ai/test → verifies key + model with the selected provider ──
    if (req.method === 'POST' && url.pathname === '/api/ai/test') {
      const cfg = resolveConfig(req.headers);
      try { return send(res, 200, await createProvider(cfg).test(abortOnClose(res))); } catch (e) { return sendErr(res, e); }
    }
    // ── GET /api/ai/models → model IDs the user's NVIDIA key can use ──
    if (req.method === 'GET' && url.pathname === '/api/ai/models') {
      const cfg = resolveConfig(req.headers);
      if (cfg.provider !== 'nvidia') return send(res, 400, { error: 'Model listing is only available for NVIDIA.', code: 'bad_request' });
      try { return send(res, 200, { models: await new NvidiaProvider(cfg.model, cfg.apiKey ?? '').listModels(abortOnClose(res)) }); } catch (e) { return sendErr(res, e); }
    }

    // ── POST /api/chat → selected provider (streaming plain text) ──
    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const { messages, context } = await readJson<{ messages?: { role: string; content: string }[]; context?: string | null }>(req, 2_000_000);
      if (!Array.isArray(messages) || !messages.length
        || messages.some((m) => !m || typeof m !== 'object' || typeof m.role !== 'string' || typeof m.content !== 'string')
        || (context !== undefined && context !== null && typeof context !== 'string')) {
        return send(res, 400, { error: 'messages must be a list of {role, content} text items.', code: 'bad_request' });
      }
      if (!messages.some((m) => m.role === 'user' && m.content.trim())) return send(res, 400, { error: 'Type a question first.', code: 'empty_input' });
      let provider: AiProvider;
      try { provider = createProvider(resolveConfig(req.headers)); } catch (e) { return sendErr(res, e); }
      const signal = abortOnClose(res);
      let started = false;
      try {
        for await (const d of provider.stream(buildMessages(messages, context), { signal })) {
          if (!started) { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-MM-Provider': provider.id }); started = true; }
          res.write(d);
        }
      } catch (e) {
        if (!(e instanceof ProviderError)) throw e;
        if (!started) return sendErr(res, e);
        res.write(`${ERR_MARK}${e.code}:${e.message}`);
      }
      return res.end();
    }

    // ── POST /api/ai/run → summary | actions | notes | learn | ocr_explain ──
    if (req.method === 'POST' && url.pathname === '/api/ai/run') {
      const b = await readJson<{ task?: string; text?: string; lang?: string; mode?: string }>(req, 1_000_000);
      if (!TASKS.includes(b.task as TaskName)) return send(res, 400, { error: 'Unknown task.', code: 'bad_request' });
      if (typeof b.text !== 'string' || !b.text.trim()) return send(res, 400, { error: 'There is no text to work on. Record or capture something first.', code: 'empty_input' });
      try {
        const provider = createProvider(resolveConfig(req.headers));
        const task = b.task as TaskName;
        const r = await provider.complete(taskMessages(task, b.text, { lang: b.lang, mode: b.mode }), { signal: abortOnClose(res), timeoutMs: 90_000, maxTokens: 2048, temperature: 0.2 });
        const meta = { provider: provider.id, model: provider.model, truncated: r.truncated, inputTruncated: b.text.length > MAX_TASK_TEXT };
        if (task === 'actions' || task === 'learn') {
          if (r.truncated) throw new ProviderError('malformed', 'The answer was cut off before it finished. Try a shorter transcript.', 502);
          try { return send(res, 200, task === 'actions' ? { ...parseActions(r.text), ...meta } : { ...parseLearn(r.text), ...meta }); }
          catch { throw new ProviderError('malformed', 'The model did not return a usable structured answer. Retry, or choose a stronger model in AI Settings.', 502); }
        }
        return send(res, 200, { text: r.text, ...meta });
      } catch (e) { return sendErr(res, e); }
    }

    // ── POST /api/ai/past-meetings → answer from retrieved saved-meeting excerpts only ──
    // The extension does the searching locally and sends ONLY the matching excerpts;
    // full history never leaves the browser storage.
    if (req.method === 'POST' && url.pathname === '/api/ai/past-meetings') {
      const b = await readJson<{ question?: string; excerpts?: string; lang?: string }>(req, 200_000);
      if (typeof b.question !== 'string' || !b.question.trim()) return send(res, 400, { error: 'Type a question first.', code: 'empty_input' });
      if (typeof b.excerpts !== 'string' || !b.excerpts.trim()) return send(res, 400, { error: 'No saved-meeting excerpts were sent.', code: 'empty_input' });
      const lang: PastLang = b.lang === 'hindi' || b.lang === 'hinglish' ? b.lang : 'english';
      try {
        const provider = createProvider(resolveConfig(req.headers));
        const excerpts = b.excerpts.slice(0, 16000);
        const ask = (strict: boolean) => provider.complete(
          pastMeetingsMessages(b.question!.trim().slice(0, 1000), excerpts, lang, strict),
          { signal: abortOnClose(res), timeoutMs: 90_000, maxTokens: 900, temperature: 0.1 });
        let r = await ask(false);
        let warning: string | undefined;
        if (lang === 'hindi' && hindiScriptProblem(r.text)) {
          // Same guard as translation: Hindi answers must be Devanagari, never Urdu/Roman.
          const retry = await ask(true);
          if (!hindiScriptProblem(retry.text)) r = retry;
          else warning = 'The model answered in Urdu or Roman (Hinglish) script instead of Hindi (Devanagari). Try again, or use a stronger model in AI Settings.';
        }
        return send(res, 200, { text: r.text.trim(), warning, provider: provider.id, model: provider.model });
      } catch (e) { return sendErr(res, e); }
    }

    // ── /api/transcribe → Python sidecar (faster-whisper) ──────────────────
    if (req.method === 'POST' && url.pathname === '/api/transcribe') {
      const audio = await readBody(req, 25 * 1024 * 1024);
      if (!audio.length) return send(res, 400, { error: 'empty audio', code: 'empty_input' });
      const lang = url.searchParams.get('language');
      const fwdUrl = `${SIDECAR_URL}/transcribe${lang ? `?language=${encodeURIComponent(lang)}` : ''}`;
      let up: Response;
      try {
        up = await fetch(fwdUrl, {
          method: 'POST',
          headers: { 'Content-Type': req.headers['content-type'] || 'audio/webm' },
          body: audio as unknown as BodyInit, // Buffer is a valid fetch body in Node
          signal: AbortSignal.timeout(90_000),
        });
      } catch (e) {
        return send(res, 503, { error: `Transcription service is not running (cannot reach ${SIDECAR_URL}). Start both MeetMind services with: python start.py`, code: 'unreachable' });
      }
      const j = await up.json().catch(() => ({})) as { text?: string; error?: string; language?: string };
      if (!up.ok) return send(res, up.status, { error: j.error || `Transcription service error (${up.status}).`, code: up.status >= 500 ? 'unreachable' : 'bad_request' });
      return send(res, 200, { text: j.text ?? '', language: j.language ?? '' });
    }

    // ── /api/ocr → proxy to Python sidecar ─────────────────────────────────
    if (req.method === 'POST' && url.pathname === '/api/ocr') {
      let up: Response;
      try {
        up = await fetch(`${SIDECAR_URL}/ocr`, {
          method: 'POST',
          headers: { 'Content-Type': req.headers['content-type'] || 'application/json' },
          body: (await readBody(req, 30_000_000)) as unknown as BodyInit, // tab screenshots arrive as base64 PNG data URLs
          signal: AbortSignal.timeout(60_000),
        });
      } catch (e) {
        return send(res, 503, { error: 'OCR service is not running. Start both MeetMind services with: python start.py', code: 'unreachable' });
      }
      const j = await up.json().catch(() => ({}));
      return send(res, up.status, j);
    }

    // ── /api/loopback/* → proxy to Python sidecar (Windows system-audio capture) ──
    // The extension may only call this Node server (port 8787, the only host in host_permissions), so
    // start/stop/pause/resume/status/devices AND the transcript poll (events?session=…&since=…) go through here.
    // The query string MUST be forwarded: the side panel polls /events with a cursor.
    if (url.pathname.startsWith('/api/loopback/')) {
      const sidecarPath = url.pathname.replace('/api/loopback/', '/loopback/') + url.search;
      const isPost = req.method === 'POST';
      let up: Response;
      try {
        up = await fetch(`${SIDECAR_URL}${sidecarPath}`, {
          method: req.method || 'GET',
          headers: isPost ? { 'Content-Type': req.headers['content-type'] || 'application/json' } : undefined,
          body: isPost ? ((await readBody(req, 1_000_000)) as unknown as BodyInit) : undefined,
          // stop waits for the sidecar to transcribe the last partial chunk, so it gets a longer budget
          signal: AbortSignal.timeout(url.pathname.endsWith('/stop') ? 45_000 : 10_000),
        });
      } catch (e) {
        return send(res, 503, { error: `Computer-audio service is not running (cannot reach ${SIDECAR_URL}). Start both MeetMind services with: python start.py`, code: 'unreachable' });
      }
      const j = await up.json().catch(() => ({ error: `Sidecar returned an invalid response (${up.status}).` }));
      return send(res, up.status, j);
    }

    // ── POST /api/translate → ordered batch, ids preserved ──
    // Body: { segments: [{id,text}], targetLang, sourceLang? }  (legacy { text, targetLang } still works)
    // Returns: { translations: [{id,text}], missing: string[], truncated: boolean }
    if (req.method === 'POST' && url.pathname === '/api/translate') {
      const b = await readJson<{ segments?: { id?: unknown; text?: unknown }[]; text?: string; targetLang?: string; sourceLang?: string }>(req, 500_000);
      const target = (b.targetLang || 'English').slice(0, 60); const source = b.sourceLang?.slice(0, 60);
      let segs: { id: string; text: string }[];
      if (Array.isArray(b.segments)) {
        segs = b.segments.filter((s) => typeof s.id === 'string' && /^[\w.-]{1,64}$/.test(s.id as string) && typeof s.text === 'string' && (s.text as string).trim()).map((s) => ({ id: s.id as string, text: (s.text as string).trim() }));
      } else if (typeof b.text === 'string' && b.text.trim()) segs = [{ id: 'all', text: b.text.trim() }];
      else segs = [];
      if (!segs.length) return send(res, 400, { error: 'Nothing to translate.', code: 'empty_input' });
      if (segs.length > TRANSLATE_MAX_SEGMENTS || segs.reduce((n, s) => n + s.text.length, 0) > TRANSLATE_MAX_CHARS) return send(res, 413, { error: 'Batch too large. Send smaller batches.', code: 'too_large' });
      try {
        const provider = createProvider(resolveConfig(req.headers));
        const chars = segs.reduce((n, s) => n + s.text.length, 0);
        const r = await provider.complete(translateMessages(segs, target, source), { signal: abortOnClose(res), timeoutMs: 90_000, temperature: 0.1, maxTokens: Math.min(4096, Math.max(768, chars + 400 + segs.length * 24)) }); // Devanagari output is token-heavy
        let p = parseTranslation(r.text, segs.map((s) => s.id));
        let warning: string | undefined;
        if (isHindiTarget(target) && p.translations.some((t) => hindiScriptProblem(t.text))) {
          // Small local models drift into Urdu script or Roman Hinglish for Hindi.
          // Retry once stronger; never silently show either when Hindi was asked for.
          const retry = await provider.complete(translateMessages(segs, target, source, true),
            { signal: abortOnClose(res), timeoutMs: 90_000, temperature: 0, maxTokens: Math.min(4096, Math.max(768, chars + 400 + segs.length * 24)) });
          const p2 = parseTranslation(retry.text, segs.map((s) => s.id));
          const good = new Map(p2.translations.filter((t) => !hindiScriptProblem(t.text)).map((t) => [t.id, t.text]));
          for (const t of p.translations) if (!hindiScriptProblem(t.text) && !good.has(t.id)) good.set(t.id, t.text);
          const ids = segs.map((x) => x.id);
          p = { translations: ids.filter((id) => good.has(id)).map((id) => ({ id, text: good.get(id)! })),
                missing: ids.filter((id) => !good.has(id)) };
          if (p.missing.length) warning = 'The model kept answering in Urdu or Roman (Hinglish) script instead of Hindi (Devanagari). Try again, or use a stronger model in AI Settings.';
        }
        // A truncated reply means later segments may be cut: they are reported as missing instead of silently shortened.
        return send(res, 200, { ...p, truncated: r.truncated, warning, provider: provider.id, model: provider.model, ...(b.segments ? {} : { translated: p.translations[0]?.text ?? '' }) });
      } catch (e) { return sendErr(res, e); }
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    if (e instanceof ProviderError && !res.headersSent) return sendErr(res, e);
    const m = (e as Error).message;
    if (!res.headersSent) send(res, m === 'too_large' ? 413 : 500, { error: m === 'too_large' ? 'Request too large.' : 'Internal server error.', code: m === 'too_large' ? 'too_large' : 'server' }); else res.end();
  }
});
if (process.env.NODE_ENV !== 'test') server.listen(PORT, '127.0.0.1', () => console.log(`MeetMind server on 127.0.0.1:${PORT} · default AI provider ${process.env.AI_PROVIDER || 'ollama'} · sidecar ${SIDECAR_URL}`));
export default server;
