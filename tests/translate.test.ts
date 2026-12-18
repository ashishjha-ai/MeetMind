import { describe, it, expect, vi } from 'vitest';
import { chunkSegments, translateSegments, MAX_BATCH_SEGMENTS } from '../src/services/translate';
import { AiError } from '../src/services/ai';

const segs = (n: number, text = 'line') => Array.from({ length: n }, (_, i) => ({ id: `s${i}`, startMs: i * 5000, text: `${text} ${i}` }));
const echo = (suffix = ' (hi)') => vi.fn(async (b: { id: string; text: string }[], _target?: string) => ({ translations: b.map((x) => ({ id: x.id, text: x.text + suffix })), missing: [] as string[], truncated: false }));

describe('chunkSegments', () => {
  it('keeps order and respects segment and character limits', () => {
    const c = chunkSegments(segs(30)); expect(c.every((b) => b.length <= MAX_BATCH_SEGMENTS)).toBe(true); expect(c.flat().map((s) => s.id)).toEqual(segs(30).map((s) => s.id));
    const big = chunkSegments([{ text: 'a'.repeat(2000) }, { text: 'b'.repeat(2000) }, { text: 'c' }], 12, 3000); expect(big.map((b) => b.length)).toEqual([1, 2]);
  });
  it('one oversized segment still gets its own batch; empty input → no batches', () => {
    expect(chunkSegments([{ text: 'x'.repeat(9000) }])).toHaveLength(1); expect(chunkSegments([])).toEqual([]);
  });
});

describe('translateSegments', () => {
  it('translates in ordered batches, preserves ids, never mutates originals, reports progress', async () => {
    const input = segs(30); const snapshot = JSON.stringify(input); const batch = echo(); const prog: number[] = [];
    const r = await translateSegments(input, 'Hindi', { batch, onProgress: (d) => prog.push(d) });
    expect(Object.keys(r.translations)).toHaveLength(30); expect(r.translations.s7).toBe('line 7 (hi)'); expect(r.failed).toEqual([]);
    expect(JSON.stringify(input)).toBe(snapshot); // timestamps + text untouched
    expect(batch.mock.calls.length).toBe(Math.ceil(30 / MAX_BATCH_SEGMENTS)); expect(batch.mock.calls[0][1]).toBe('Hindi'); expect(prog.at(-1)).toBe(30);
  });
  it('skips blank segments', async () => {
    const r = await translateSegments([{ id: 'a', startMs: 0, text: '  ' }, { id: 'b', startMs: 1, text: 'x' }], 'French', { batch: echo() });
    expect(Object.keys(r.translations)).toEqual(['b']);
  });
  it('splits and retries when the model skips or truncates part of a batch', async () => {
    let calls = 0;
    const batch = vi.fn(async (b: { id: string; text: string }[]) => {
      calls++;
      if (b.length > 2) return { translations: b.slice(0, 2).map((x) => ({ id: x.id, text: 'T' + x.id })), missing: b.slice(2).map((x) => x.id), truncated: true };
      return { translations: b.map((x) => ({ id: x.id, text: 'T' + x.id })), missing: [], truncated: false };
    });
    const r = await translateSegments(segs(6), 'German', { batch });
    expect(r.failed).toEqual([]); expect(Object.keys(r.translations)).toHaveLength(6); expect(calls).toBeGreaterThan(1);
  });
  it('reports only the stubborn ids as failed (partial failure) while keeping the rest', async () => {
    const batch = vi.fn(async (b: { id: string; text: string }[]) => ({ translations: b.filter((x) => x.id !== 's1').map((x) => ({ id: x.id, text: 'T' })), missing: b.filter((x) => x.id === 's1').map((x) => x.id), truncated: false }));
    const r = await translateSegments(segs(3), 'Spanish', { batch });
    expect(r.failed).toEqual(['s1']); expect(Object.keys(r.translations).sort()).toEqual(['s0', 's2']);
  });
  it('a bad batch (malformed) does not stop later batches', async () => {
    let n = 0;
    const batch = vi.fn(async (b: { id: string; text: string }[]) => { if (n++ === 0) throw new AiError('unusable', 'malformed'); return { translations: b.map((x) => ({ id: x.id, text: 'T' })), missing: [], truncated: false }; });
    const r = await translateSegments(segs(30), 'French', { batch });
    expect(r.failed).toHaveLength(MAX_BATCH_SEGMENTS); expect(Object.keys(r.translations)).toHaveLength(30 - MAX_BATCH_SEGMENTS);
  });
  it('an invalid key / rate limit stops immediately instead of hammering the API', async () => {
    const batch = vi.fn(async () => { throw new AiError('The API key was rejected (401).', 'auth'); });
    const r = await translateSegments(segs(40), 'French', { batch });
    expect(batch).toHaveBeenCalledTimes(1); expect(r.error).toMatch(/rejected/); expect(r.failed).toHaveLength(40);
  });
  it('cancel keeps finished work and marks the rest failed/cancelled', async () => {
    const ac = new AbortController(); let n = 0;
    const batch = vi.fn(async (b: { id: string; text: string }[]) => { if (++n === 2) ac.abort(); return { translations: b.map((x) => ({ id: x.id, text: 'T' })), missing: [], truncated: false }; });
    const r = await translateSegments(segs(40), 'French', { batch, signal: ac.signal });
    expect(r.cancelled).toBe(true); expect(Object.keys(r.translations).length).toBe(2 * MAX_BATCH_SEGMENTS); expect(r.failed.length).toBe(40 - 2 * MAX_BATCH_SEGMENTS);
  });
  it('empty transcript → nothing translated, no provider call', async () => {
    const batch = echo(); const r = await translateSegments([], 'French', { batch });
    expect(r).toMatchObject({ translations: {}, failed: [], cancelled: false }); expect(batch).not.toHaveBeenCalled();
  });
});

describe('Hindi translation through the client pipeline (mocked provider)', () => {
  it('strips [en]/[OCR] markers before sending and stores Devanagari by segment id', async () => {
    const seen: string[] = [];
    const batch = async (b: { id: string; text: string }[]) => {
      seen.push(...b.map((x) => x.text));
      return { translations: b.map((x) => ({ id: x.id, text: 'हिन्दी: ' + x.text })), missing: [] as string[], truncated: false };
    };
    const r = await translateSegments(
      [{ id: 'a', startMs: 0, text: 'We will finish tomorrow [en]' }, { id: 'b', startMs: 8000, text: '[OCR] Agenda for today' }],
      'Hindi', { batch });
    expect(seen).toEqual(['We will finish tomorrow', 'Agenda for today']);
    expect(r.translations.a).toContain('हिन्दी');
    expect(r.failed).toEqual([]);
  });
});
