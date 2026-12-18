import type { Segment } from '../types';
import { AiError, translateBatch } from './ai';

export const MAX_BATCH_SEGMENTS = 8; // small local models drop segments in big batches
export const MAX_BATCH_CHARS = 2000;

/** Splits segments into ordered batches that stay under the segment and character limits. A single huge segment gets its own batch. */
export function chunkSegments<T extends { text: string }>(segs: T[], maxSegs = MAX_BATCH_SEGMENTS, maxChars = MAX_BATCH_CHARS): T[][] {
  const out: T[][] = []; let cur: T[] = []; let n = 0;
  for (const s of segs) {
    if (cur.length && (cur.length >= maxSegs || n + s.text.length > maxChars)) { out.push(cur); cur = []; n = 0; }
    cur.push(s); n += s.text.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

export interface TranslateResult { translations: Record<string, string>; failed: string[]; cancelled: boolean; error?: string }

/**
 * Translates segment-by-batch. Original segments are never modified; result maps segment id -> translated text
 * (ids and startMs stay with the original segment). If a batch comes back truncated or incomplete, it is split and retried;
 * ids that still fail are returned in `failed` so the UI can offer Retry for just those.
 */
export async function translateSegments(
  segs: Segment[], target: string,
  o: { source?: string; signal?: AbortSignal; onProgress?: (done: number, total: number, partial: Record<string, string>) => void; batch?: typeof translateBatch } = {},
): Promise<TranslateResult> {
  const call = o.batch ?? translateBatch;
  // Strip UI markers ([OCR], [Video text], trailing [en]) so the model only translates real speech.
  const clean = (t: string) => t.replace(/^\[(OCR|Video text)\]\s*/, '').replace(/\s\[[a-z]{2,3}\]$/, '').trim();
  const todo = segs.map((s) => ({ id: s.id, text: clean(s.text) })).filter((s) => s.text);
  const translations: Record<string, string> = {}; const failed: string[] = []; let done = 0; let error: string | undefined;
  const tick = () => o.onProgress?.(done, todo.length, { ...translations });

  async function run(batch: { id: string; text: string }[], depth = 0): Promise<void> {
    if (o.signal?.aborted) throw new AiError('Stopped.', 'cancelled');
    const r = await call(batch, target, o.source, o.signal);
    if ((r as { warning?: string }).warning) error = (r as { warning?: string }).warning;
    const ok = r.translations.filter((t) => t.text.trim() && batch.some((b) => b.id === t.id));
    for (const t of ok) translations[t.id] = t.text;
    const left = batch.filter((b) => !(b.id in translations));
    done += batch.length - left.length; tick();
    if (!left.length) return;
    if (left.length > 1 && depth < 3) { const mid = Math.ceil(left.length / 2); await run(left.slice(0, mid), depth + 1); await run(left.slice(mid), depth + 1); return; }
    if (depth < 3 && (r.truncated || r.missing.length)) { await run(left, depth + 1); return; }
    for (const l of left) failed.push(l.id); done += left.length; tick();
  }

  for (const batch of chunkSegments(todo)) {
    try { await run(batch); }
    catch (e) {
      const code = e instanceof AiError ? e.code : '';
      if (code === 'cancelled' || o.signal?.aborted) return { translations, failed: [...failed, ...todo.filter((t) => !(t.id in translations) && !failed.includes(t.id)).map((t) => t.id)], cancelled: true };
      // auth / quota / provider-down errors would fail every batch: stop and report instead of hammering the API
      if (['auth', 'no_key', 'rate_limit', 'service', 'network', 'model_unavailable'].includes(code)) {
        error = (e as Error).message;
        return { translations, failed: todo.filter((t) => !(t.id in translations)).map((t) => t.id), cancelled: false, error };
      }
      error = (e as Error).message;
      for (const b of batch) if (!(b.id in translations) && !failed.includes(b.id)) failed.push(b.id);
      done += batch.length; tick();
    }
  }
  return { translations, failed, cancelled: false, error };
}
