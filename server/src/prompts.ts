/** Prompt builders + strict output parsers. No HTTP here; shared by all providers. */
import type { ChatMessage } from './providers/types';

export type TaskName = 'summary' | 'actions' | 'notes' | 'learn' | 'ocr_explain' | 'email';
export const TASKS: TaskName[] = ['summary', 'actions', 'notes', 'learn', 'ocr_explain', 'email'];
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
      const m = opts.mode === 'translate'
        ? `Translate the text to ${opts.lang || 'English'}.` + (/^hindi$/i.test((opts.lang || '').trim())
          ? ' Write Hindi in Devanagari script only (like: हम इसे कल खत्म करेंगे।). Roman Hinglish and Urdu script are wrong here.'
          : /hinglish/i.test(opts.lang || '') ? ' Write Hindi in Roman (Latin) script, not Devanagari.' : '') : opts.mode === 'summarize' ? 'Summarize the text in 3-5 bullet points.' : 'Explain what this text means in simple words.';
      return wrap(`The text below was extracted by OCR and may contain recognition errors. ${m}`);
    }
    case 'actions': return wrap(`Extract action items. Output ONLY a JSON array (no prose, no code fences). Each item: {"title": string, "assignee": string|null, "deadline": string|null, "priority": "low"|"medium"|"high"|null, "timestamp": "mm:ss"|null, "quote": string|null, "kind": "explicit"|"inferred"}.
Rules: "assignee" only if a person is clearly given the task, else null. "deadline" copied as said (e.g. "Friday"), else null. "priority" only if stated, else null. "quote" is a short exact excerpt (max 25 words). "kind" is "explicit" if someone is clearly asked or commits to do it, "inferred" otherwise. Do not turn decisions or completed work into tasks. If there are none, output [].`);
    case 'email': return wrap('Write a short, polite follow-up email after this meeting, ready to copy and send. Start with "Subject: ..." then a greeting, 2-3 lines on what was discussed, a "Decisions" list (only decisions clearly agreed), an "Action items" list with owner and deadline only where stated, and a friendly closing line. Never invent names, deadlines or decisions; write "not stated" where needed. Keep it under 220 words.');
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
export const isHindiTarget = (target: string) => /^hindi$/i.test(target.trim());
/** Urdu/Arabic-script characters. Hindi must come back in Devanagari, never in this script. */
export const containsUrduScript = (text: string) => /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text);

/**
 * Hindi-mode output that is really Roman Hinglish (or left in English): mostly
 * Latin letters, little/no Devanagari. Names, numbers and a few technical terms
 * in Latin are fine ("हम meeting कल खत्म करेंगे" passes); a Roman sentence
 * ("Hum kal meeting khatam karenge") does not.
 */
export function isMostlyRomanScript(text: string): boolean {
  const devanagari = (text.match(/[\u0900-\u097F]/g) ?? []).length;
  const latinWords = text.match(/[A-Za-z]+/g) ?? [];
  const latin = latinWords.join('').length;
  if (!latin) return false;
  if (devanagari === 0) return latinWords.length >= 3 || latin >= 12;
  return latin >= 8 && latin > devanagari * 1.5;
}

/** Any script problem for Hindi mode: Urdu script OR Roman Hinglish. */
export const hindiScriptProblem = (text: string) => containsUrduScript(text) || isMostlyRomanScript(text);

export function translateMessages(segs: { id: string; text: string }[], target: string, source?: string, strict = false): ChatMessage[] {
  const body = segs.map((s) => `<s id="${s.id}">${esc(s.text)}</s>`).join('\n');
  const extra = /hinglish/i.test(target)
    ? ' Write Hindi in Roman (Latin) script mixed naturally with English, as people text in India. Do not use Devanagari.'
    : /^hindi$/i.test(target.trim())
      ? ' Write the translation in Hindi using Devanagari script (हिन्दी) only. Example of correct output: हम इसे कल खत्म करेंगे। Roman Hinglish like "Hum ise kal khatam karenge" is WRONG here. Urdu language and Urdu/Arabic script are strictly forbidden. Do not write Hindi in Roman/Latin letters and do not leave sentences in English. If the input text is in Urdu/Arabic script or Roman Hinglish, convert it into Hindi in Devanagari script. Keep only names, numbers and technical terms as they are.'
        + (strict ? ' IMPORTANT: your previous answer came back in Urdu or Roman (Hinglish) script, which is wrong. Rewrite it fully in Hindi (Devanagari), like this: हम इसे कल खत्म करेंगे। Every Hindi word must be in Devanagari script, not Roman letters.' : '')
      : '';
  return [
    { role: 'system', content: `You are a precise translator. Translate each <s> element${source ? ` from ${source}` : ''} to ${target}.${extra} Keep every id unchanged and return exactly one <s id="..."> element per input, in the same order. Output ONLY the <s> elements: no notes, no quotes, no markdown. Keep names, numbers and timestamps as they are.` },
    { role: 'user', content: body },
  ];
}
export function parseTranslation(raw: string, expectedIds: string[]): { translations: { id: string; text: string }[]; missing: string[] } {
  const got = new Map<string, string>();
  const put = (id: string, text: string) => {
    const t = text.replace(/<\/?s\b[^>]*>/gi, '').trim();
    if (expectedIds.includes(id) && !got.has(id) && t) got.set(id, t);
  };
  // Preferred format: <s id="...">text</s> (single quotes / extra attributes tolerated,
  // because small local models often vary the markup).
  for (const m of raw.matchAll(/<s\s+[^>]*?id\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/s>/gi)) put(m[1], m[2]);
  if (!got.size) {
    // Fallback: "id: text" / "[id] text" lines.
    for (const line of raw.split('\n')) {
      const m = line.match(/^\s*\[?([\w.-]{1,64})\]?\s*[:\-]\s+(.+)$/);
      if (m) put(m[1], m[2]);
    }
  }
  if (!got.size && expectedIds.length === 1) {
    // Single-segment batch: a small model often answers with plain translated text
    // and no tags at all. Accept it instead of reporting the segment as failed.
    const plain = raw.replace(/```[a-z]*|```/gi, '').trim();
    if (plain && !/^\s*(here is|translation|translated)\b[^\n]*:\s*$/i.test(plain)) put(expectedIds[0], plain);
  }
  return { translations: expectedIds.filter((id) => got.has(id)).map((id) => ({ id, text: got.get(id)! })), missing: expectedIds.filter((id) => !got.has(id)) };
}

// ---- past-meetings Q&A (RAG over saved meeting history) ----
export type PastLang = 'hindi' | 'hinglish' | 'english';
export const pastNotFound = (lang: PastLang) =>
  lang === 'hindi' ? 'ये बात saved meetings में नहीं मिली।'
    : lang === 'hinglish' ? 'Ye baat saved meetings me nahi mili.'
      : 'I could not find this in your saved meetings.';

/**
 * The excerpts are the ONLY allowed source. Every claim needs a citation like
 * [1] (the numbered excerpt), and a missing answer must be admitted in the
 * user's own language instead of guessed.
 */
export function pastMeetingsMessages(question: string, excerpts: string, lang: PastLang, strict = false): ChatMessage[] {
  const langRule = lang === 'hindi'
    ? 'Answer in Hindi using Devanagari script only (like: बजट पाँच लाख तय हुआ था [1]।). Roman Hinglish and Urdu script are wrong here. Keep meeting titles, names and numbers as they are.'
      + (strict ? ' IMPORTANT: your previous answer was not in Devanagari Hindi. Rewrite it fully in Hindi (Devanagari).' : '')
    : lang === 'hinglish'
      ? 'Answer in Hinglish (Roman Hindi mixed with English, like people text in India). Do not use Devanagari.'
      : 'Answer in simple English.';
  return [
    {
      role: 'system',
      content: `You are MeetMind AI answering questions about the user's OWN past meetings.
Use ONLY the numbered excerpts below. Never invent names, numbers, dates, decisions or quotes, and never use outside knowledge.
After every fact, cite the excerpt it came from like [1] or [2].
If the excerpts do not contain the answer, reply with exactly this one line and nothing else: "${pastNotFound(lang)}"
Keep the answer short and clear. ${langRule}`,
    },
    { role: 'user', content: `--- SAVED MEETING EXCERPTS ---\n${excerpts}\n--- END EXCERPTS ---\n\nQuestion: ${question}` },
  ];
}
