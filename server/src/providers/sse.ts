/** Parses an OpenAI-compatible SSE body into text deltas. Yields {delta} and a final {finish}. */
export interface SseEvent { delta?: string; finish?: string }
export async function* parseSse(body: AsyncIterable<Uint8Array>): AsyncGenerator<SseEvent, void, void> {
  const dec = new TextDecoder(); let buf = '';
  const handle = (line: string): SseEvent | 'done' | null => {
    const l = line.trim();
    if (!l.startsWith('data:')) return null;
    const data = l.slice(5).trim();
    if (data === '[DONE]') return 'done';
    try {
      const j = JSON.parse(data) as { choices?: { delta?: { content?: string }; finish_reason?: string | null }[] };
      const c = j.choices?.[0]; if (!c) return null;
      const ev: SseEvent = {};
      if (typeof c.delta?.content === 'string' && c.delta.content) ev.delta = c.delta.content;
      if (c.finish_reason) ev.finish = c.finish_reason;
      return ev.delta || ev.finish ? ev : null;
    } catch { return null; } // partial / keep-alive line
  };
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop() ?? '';
    for (const line of lines) { const r = handle(line); if (r === 'done') return; if (r) yield r; }
  }
  if (buf) { const r = handle(buf); if (r && r !== 'done') yield r; }
}
