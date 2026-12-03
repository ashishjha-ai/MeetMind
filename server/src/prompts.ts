/** Prompt builders + strict output parsers. No HTTP here; shared by all providers. */
import type { ChatMessage } from './providers/types';

export type TaskName = 'summary' | 'actions' | 'notes' | 'learn' | 'ocr_explain';
export const TASKS: TaskName[] = ['summary', 'actions', 'notes', 'learn', 'ocr_explain'];
export const MAX_TASK_TEXT = 24000;

const RULES = `Use ONLY the supplied text. Never invent names, owners, deadlines, decisions or quotes. If something is not stated, write "not stated". Reply in the language of the text unless told otherwise.`;

export function taskMessages(task: TaskName, text: string, opts: { lang?: string; mode?: string } = {}): ChatMessage[] {
  const t = text.slice(-MAX_TASK_TEXT);
  const wrap = (instr: string): ChatMessage[] => [
    { role: 'system', content: `You are MeetMind AI. ${RULES}` },
    { role: 'user', content: `${instr}\n\n--- TEXT ---\n${t}\n--- END TEXT ---` },
  ];
  switch (task) {
    case 'summary': return wrap('Write a meeting summary in Markdown with these sections: Overview (2-3 sentences), Key points, Decisions (only decisions clearly agreed), Blockers & risks, Unresolved questions. Use "None stated" for empty sections. Keep timestamps like [03:12] where they help.');
    case 'notes': return wrap('Create timestamped video/meeting notes in Markdown. Group into chapters: "## [mm:ss] Chapter title" followed by 1-3 bullet points. Use only timestamps that appear in the text.');
    case 'ocr_explain': {
      const m = opts.mode === 'translate' ? `Translate the text to ${opts.lang || 'English'}.` : opts.mode === 'summarize' ? 'Summarize the text in 3-5 bullet points.' : 'Explain what this text means in simple words.';
      return wrap(`The text below was extracted by OCR and may contain recognition errors. ${m}`);
    }
    case 'actions': return wrap(`Extract action items. Output ONLY a JSON array (no prose, no code fences). Each item: {"title": string, "assignee": string|null, "deadline": string|null, "priority": "low"|"medium"|"high"|null, "timestamp": "mm:ss"|null, "quote": string|null, "kind": "explicit"|"inferred"}.
Rules: "assignee" only if a person is clearly given the task, else null. "deadline" copied as said (e.g. "Friday"), else null. "priority" only if stated, else null. "quote" is a short exact excerpt (max 25 words). "kind" is "explicit" if someone is clearly asked or commits to do it, "inferred" otherwise. Do not turn decisions or completed work into tasks. If there are none, output [].`);
    case 'learn': return wrap(`Create study material. Output ONLY JSON (no prose, no code fences): {"notes": string[], "flashcards": [{"q": string, "a": string}], "quiz": [{"q": string, "options": [string,string,string,string], "answer": 0|1|2|3}]}. 5-8 notes, 5-8 flashcards, 4-6 quiz questions. Base everything strictly on the text.`);
  }
}

/** Pulls the first balanced JSON value out of model output (handles ```json fences and chatter). */
export function extractJson(raw: string): unknown {
  const s = raw.replace(/```(?:json)?/gi, '');
  const start = s.search(/[\[{]/); if (start < 0) throw new Error('no json');
  const open = s[start], close = open === '[' ? ']' : '}';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true; else if (c === open) depth++; else if (c === close && --depth === 0) return JSON.parse(s.slice(start, i + 1));
  }
  throw new Error('unbalanced json');
}

export interface ActionItem { title: string; assignee: string | null; deadline: string | null; priority: 'low' | 'medium' | 'high' | null; timestamp: string | null; quote: string | null; kind: 'explicit' | 'inferred' }
const str = (v: unknown, max = 300) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
export function parseActions(raw: string): { items: ActionItem[]; dropped: number } {
  const j = extractJson(raw);
  const arr = Array.isArray(j) ? j : (j && typeof j === 'object' && Array.isArray((j as { items?: unknown }).items) ? (j as { items: unknown[] }).items : null);
  if (!arr) throw new Error('not an array');
  const items: ActionItem[] = []; let dropped = 0;
  for (const r of arr) {
    const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    const title = str(o.title, 160); if (!title) { dropped++; continue; }
    const ts = str(o.timestamp, 12);
    const pr = typeof o.priority === 'string' ? o.priority.toLowerCase() : '';
    items.push({
      title, assignee: str(o.assignee, 80), deadline: str(o.deadline, 80),
      priority: pr === 'low' || pr === 'medium' || pr === 'high' ? pr : null,
      timestamp: ts && /^\d{1,2}:\d{2}(:\d{2})?$/.test(ts) ? ts : null, quote: str(o.quote, 240),
      kind: o.kind === 'explicit' ? 'explicit' : 'inferred', // anything not clearly explicit is flagged for the user to confirm
    });
  }
  return { items, dropped };
}

export interface Learn { notes: string[]; flashcards: { q: string; a: string }[]; quiz: { q: string; options: string[]; answer: number }[] }
export function parseLearn(raw: string): Learn {
  const o = extractJson(raw) as Record<string, unknown>;
  if (!o || typeof o !== 'object') throw new Error('not an object');
  const arr = (v: unknown) => (Array.isArray(v) ? v : []);
  return {
    notes: arr(o.notes).filter((x): x is string => typeof x === 'string' && !!x.trim()),
    flashcards: arr(o.flashcards).map((f) => f as Record<string, unknown>).filter((f) => typeof f.q === 'string' && typeof f.a === 'string' && f.q && f.a).map((f) => ({ q: f.q as string, a: f.a as string })),
    quiz: arr(o.quiz).map((q) => q as Record<string, unknown>).filter((q) => typeof q.q === 'string' && Array.isArray(q.options) && q.options.length >= 2 && q.options.every((x) => typeof x === 'string') && Number.isInteger(q.answer) && (q.answer as number) >= 0 && (q.answer as number) < (q.options as unknown[]).length)
      .map((q) => ({ q: q.q as string, options: q.options as string[], answer: q.answer as number })),
  };
}

// ---- translation (ordered batches, ids preserved) ----
export const TRANSLATE_MAX_SEGMENTS = 40;
export const TRANSLATE_MAX_CHARS = 12000;
const esc = (t: string) => t.replace(/<\/?s\b[^>]*>/gi, ' ');
export function translateMessages(segs: { id: string; text: string }[], target: string, source?: string): ChatMessage[] {
  const body = segs.map((s) => `<s id="${s.id}">${esc(s.text)}</s>`).join('\n');
  const extra = /hinglish/i.test(target) ? ' Write Hindi in Roman (Latin) script mixed naturally with English, as people text in India. Do not use Devanagari.' : '';
  return [
    { role: 'system', content: `You are a precise translator. Translate each <s> element${source ? ` from ${source}` : ''} to ${target}.${extra} Keep every id unchanged and return exactly one <s id="..."> element per input, in the same order. Output ONLY the <s> elements: no notes, no quotes, no markdown. Keep names, numbers and timestamps as they are.` },
    { role: 'user', content: body },
  ];
}
export function parseTranslation(raw: string, expectedIds: string[]): { translations: { id: string; text: string }[]; missing: string[] } {
  const got = new Map<string, string>();
  for (const m of raw.matchAll(/<s\s+id="([^"]+)"\s*>([\s\S]*?)<\/s>/g)) if (expectedIds.includes(m[1]) && !got.has(m[1]) && m[2].trim()) got.set(m[1], m[2].trim());
  return { translations: expectedIds.filter((id) => got.has(id)).map((id) => ({ id, text: got.get(id)! })), missing: expectedIds.filter((id) => !got.has(id)) };
}
