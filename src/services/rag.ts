/**
 * "Past meetings se sawal-jawab" — Ask AI across every saved meeting.
 *
 * How it works (all on this computer, no extra downloads):
 *  1. Saved meetings are cut into small chunks (a few transcript lines each,
 *     plus summary lines, bookmarks and action items).
 *  2. A question is matched against the chunks with BM25 keyword scoring —
 *     the same family of ranking search engines use. English, Hinglish
 *     (Roman Hindi) and Hindi (Devanagari) words all work, and a small
 *     bridge dictionary links them (budget <-> बजट, decide <-> तय ...).
 *  3. Only the best-matching chunks are sent to the AI, which must answer
 *     from those excerpts and cite meeting + timestamp. If nothing matches,
 *     we say so ourselves instead of letting the model guess.
 *
 * History never leaves the browser storage; only the retrieved excerpts go
 * to the AI provider the user already configured (same as Ask AI).
 */
import type { MeetingSession } from './meetings';
import { fmtTime } from './storage';

export interface RagLine { segmentId?: string; atMs: number; text: string }
export interface RagChunk {
  id: string;
  meetingId: string;
  title: string;
  dateMs: number;
  kind: 'transcript' | 'summary' | 'bookmark' | 'action';
  atMs: number;
  lines: RagLine[];
  /** Everything searchable for this chunk (original + translation + title). */
  searchText: string;
}
export interface RagHit {
  chunk: RagChunk;
  score: number;
  /** The single best line in the chunk — the exact quote shown as citation. */
  quote: RagLine;
}
export interface Citation {
  meetingId: string;
  title: string;
  dateMs: number;
  atMs: number;
  segmentId?: string;
  quote: string;
  kind: RagChunk['kind'];
}

export type QuestionLang = 'hindi' | 'hinglish' | 'english';

// ---- tokenising ------------------------------------------------------------

/** Question filler that carries no topic, in English, Hinglish and Hindi. */
const STOP = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'what', 'when', 'where', 'who', 'why', 'how',
  'did', 'do', 'does', 'in', 'on', 'of', 'to', 'for', 'and', 'or', 'about', 'tell', 'me',
  'please', 'last', 'previous', 'recent', 'meeting', 'meetings', 'happened', 'said', 'say',
  'kya', 'kab', 'kahan', 'kaun', 'kyun', 'kaise', 'kitna', 'kitni', 'kitne', 'tha', 'thi', 'the',
  'hai', 'hain', 'hua', 'hui', 'hue', 'mein', 'me', 'ka', 'ki', 'ke', 'ko', 'se', 'aur', 'bhi',
  'pichli', 'pichle', 'pichla', 'batao', 'bata', 'bataiye', 'wala', 'wali', 'wale', 'us', 'is',
  'क्या', 'कब', 'कहाँ', 'कौन', 'क्यों', 'कैसे', 'कितना', 'कितनी', 'कितने', 'था', 'थी', 'थे',
  'है', 'हैं', 'हुआ', 'हुई', 'में', 'का', 'की', 'के', 'को', 'से', 'और', 'भी', 'पिछली', 'पिछले',
  'बताओ', 'बताइए', 'वाला', 'वाली', 'मीटिंग', 'बैठक',
]);

/**
 * Small bridge so a Hinglish/Hindi question can find an English line (and the
 * other way round). Each group lists the same idea in the three scripts.
 */
const BRIDGE: string[][] = [
  ['budget', 'बजट'], ['decide', 'decided', 'decision', 'तय', 'फैसला', 'निर्णय'],
  ['approved', 'approve', 'मंज़ूर', 'मंजूर'],
  ['deadline', 'डेडलाइन', 'आखिरी', 'तारीख'], ['launch', 'लॉन्च'], ['price', 'cost', 'कीमत', 'दाम'],
  ['money', 'पैसा', 'पैसे', 'रुपये', 'रुपए', 'amount', 'रकम'], ['work', 'task', 'काम', 'कार्य'],
  ['tomorrow', 'कल'], ['today', 'आज'], ['friday', 'शुक्रवार'], ['monday', 'सोमवार'],
  ['team', 'टीम'], ['client', 'क्लाइंट', 'ग्राहक'], ['project', 'प्रोजेक्ट', 'परियोजना'],
  ['report', 'रिपोर्ट'], ['summary', 'सारांश'], ['problem', 'issue', 'समस्या', 'दिक्कत'],
  ['plan', 'योजना', 'प्लान'], ['date', 'तारीख', 'दिनांक'], ['time', 'समय', 'वक्त'],
  ['name', 'नाम'], ['send', 'sent', 'भेजना', 'भेजा', 'भेजेगा', 'भेजेंगे'],
  ['finish', 'finished', 'complete', 'खत्म', 'पूरा', 'पूरी'], ['start', 'शुरू'],
  ['next', 'अगली', 'अगला', 'अगले'], ['week', 'हफ्ता', 'सप्ताह'], ['month', 'महीना', 'माह'],
];
const bridgeOf = new Map<string, string[]>();
for (const group of BRIDGE) for (const w of group) bridgeOf.set(w, group.filter((x) => x !== w));

/** Words of a text, lower-cased. Devanagari combining marks stay with their letter. */
const stem = (w: string) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).map(stem).filter((w) => w.length > 1 && !STOP.has(w));
}

/** Words so common in meetings that matching only them proves nothing. */
const GENERIC = new Set(['decide', 'decided', 'decision', 'तय', 'फैसला', 'निर्णय', 'approved', 'approve', 'मंज़ूर', 'मंजूर', 'discuss', 'discussed', 'बात']);

/** Query words plus their bridge equivalents (slightly lower weight). */
function queryTerms(question: string): { term: string; weight: number; generic: boolean }[] {
  const seen = new Map<string, number>();
  for (const w of tokenize(question)) {
    seen.set(w, Math.max(seen.get(w) ?? 0, GENERIC.has(w) ? 0.4 : 1));
    for (const eq of bridgeOf.get(w) ?? []) if (!seen.has(eq)) seen.set(eq, GENERIC.has(eq) ? 0.3 : 0.7);
  }
  return [...seen].map(([term, weight]) => ({ term, weight, generic: GENERIC.has(term) }));
}

const HINGLISH_MARKERS = new Set(['kya', 'kab', 'kahan', 'kaun', 'kyun', 'kaise', 'kitna', 'kitni', 'tha', 'thi', 'hua', 'hui', 'pichli', 'pichle', 'batao', 'bata', 'mera', 'meri', 'hamara', 'karenge', 'karega', 'hoga', 'hogi', 'chahiye', 'wala', 'wali', 'aaj', 'kal', 'abhi', 'phir', 'fir', 'toh', 'na', 'bhai', 'yaar']);
/** Which language the answer should come back in. */
export function detectQuestionLang(question: string): QuestionLang {
  const devanagari = (question.match(/[\u0900-\u097F]/g) ?? []).length;
  const latin = (question.match(/[A-Za-z]/g) ?? []).length;
  if (devanagari > 0 && devanagari >= latin * 0.4) return 'hindi';
  const words = question.toLowerCase().match(/[a-z]+/g) ?? [];
  if (words.some((w) => HINGLISH_MARKERS.has(w))) return 'hinglish';
  return 'english';
}

export const notFoundMessage = (lang: QuestionLang): string =>
  lang === 'hindi' ? 'ये बात saved meetings में नहीं मिली।'
    : lang === 'hinglish' ? 'Ye baat saved meetings me nahi mili.'
      : 'I could not find this in your saved meetings.';

// ---- chunking --------------------------------------------------------------

const MAX_CHUNK_CHARS = 520;

/** Cut every saved meeting into searchable chunks with citation metadata. */
export function buildChunks(sessions: MeetingSession[]): RagChunk[] {
  const chunks: RagChunk[] = [];
  for (const s of sessions) {
    const base = { meetingId: s.id, title: s.title, dateMs: s.createdAt };
    // Transcript: group neighbouring lines so the AI sees a little context,
    // but keep every line separate so the citation quote stays exact.
    let lines: RagLine[] = []; let chars = 0;
    const flush = () => {
      if (!lines.length) return;
      const extra = lines.map((l) => Object.values(s.translations).map((m) => (l.segmentId ? m[l.segmentId] : '')).filter(Boolean).join(' ')).join(' ');
      chunks.push({
        ...base, id: `${s.id}:t:${lines[0].segmentId ?? lines[0].atMs}`, kind: 'transcript',
        atMs: lines[0].atMs, lines,
        searchText: `${s.title} ${lines.map((l) => l.text).join(' ')} ${extra}`,
      });
      lines = []; chars = 0;
    };
    for (const seg of s.segments) {
      if (chars > 0 && chars + seg.text.length > MAX_CHUNK_CHARS) flush();
      lines.push({ segmentId: seg.id, atMs: seg.startMs, text: seg.text });
      chars += seg.text.length;
    }
    flush();
    // Summary lines (decisions/action items usually live here too).
    for (const [i, line] of s.summary.split('\n').map((x) => x.replace(/^[#>*\-\s]+/, '').trim()).filter((x) => x.length > 12).entries()) {
      chunks.push({ ...base, id: `${s.id}:s:${i}`, kind: 'summary', atMs: 0, lines: [{ atMs: 0, text: line }], searchText: `${s.title} summary ${line}` });
    }
    for (const b of s.bookmarks) {
      if (!b.label.trim()) continue;
      chunks.push({ ...base, id: `${s.id}:b:${b.id}`, kind: 'bookmark', atMs: b.atMs, lines: [{ segmentId: b.segmentId, atMs: b.atMs, text: b.label }], searchText: `${s.title} bookmark ${b.label}` });
    }
    for (const [i, t] of (s.tasks ?? []).entries()) {
      const text = [t.title, t.assignee && `owner: ${t.assignee}`, t.deadline && `deadline: ${t.deadline}`, t.status && `status: ${t.status}`].filter(Boolean).join(' · ');
      chunks.push({ ...base, id: `${s.id}:a:${i}`, kind: 'action', atMs: 0, lines: [{ atMs: 0, text }], searchText: `${s.title} action item task ${text}` });
    }
  }
  return chunks;
}

// ---- BM25 index (cached; rebuilt automatically when history changes) -------

export interface RagIndex { chunks: RagChunk[]; tf: Map<string, number>[]; df: Map<string, number>; avgLen: number; fingerprint: string }

const fingerprintOf = (sessions: MeetingSession[]) =>
  sessions.map((s) => `${s.id}:${s.updatedAt}:${s.segments.length}:${s.summary.length}:${s.bookmarks.length}:${s.tasks?.length ?? 0}`).join('|');

export function buildIndex(sessions: MeetingSession[]): RagIndex {
  const chunks = buildChunks(sessions);
  const tf: Map<string, number>[] = []; const df = new Map<string, number>(); let total = 0;
  for (const c of chunks) {
    const counts = new Map<string, number>();
    for (const w of tokenize(c.searchText)) counts.set(w, (counts.get(w) ?? 0) + 1);
    tf.push(counts); total += [...counts.values()].reduce((a, b) => a + b, 0);
    for (const w of counts.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  }
  return { chunks, tf, df, avgLen: chunks.length ? total / chunks.length : 0, fingerprint: fingerprintOf(sessions) };
}

let cache: RagIndex | null = null;
/** Cached index — saving/deleting a meeting changes the fingerprint, so the next question rebuilds it. */
export function getIndex(sessions: MeetingSession[]): RagIndex {
  if (!cache || cache.fingerprint !== fingerprintOf(sessions)) cache = buildIndex(sessions);
  return cache;
}
export function clearIndexCache() { cache = null; }

const RECENCY_WORDS = /pichli|pichle|last|previous|recent|पिछली|पिछले|कल/i;

/** Best chunks for a question. Empty result = nothing relevant was saved. */
export function searchMeetings(sessions: MeetingSession[], question: string, limit = 6): RagHit[] {
  const index = getIndex(sessions);
  const terms = queryTerms(question);
  if (!index.chunks.length || !terms.length) return [];
  const N = index.chunks.length; const k1 = 1.4; const b = 0.65;
  const newest = Math.max(...sessions.map((s) => s.createdAt), 0);
  const scored: RagHit[] = [];
  index.chunks.forEach((chunk, i) => {
    const counts = index.tf[i];
    const len = [...counts.values()].reduce((a, x) => a + x, 0) || 1;
    let score = 0; let matched = 0; let matchedReal = false;
    for (const { term, weight, generic } of terms) {
      const f = counts.get(term) ?? 0;
      if (!f) continue;
      matched++; if (!generic) matchedReal = true;
      const idf = Math.log(1 + (N - (index.df.get(term) ?? 0) + 0.5) / ((index.df.get(term) ?? 0) + 0.5));
      score += weight * idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * len) / (index.avgLen || 1))));
    }
    // One generic word ("decided") matching is not evidence; a real topic word is.
    if (score <= 0 || (!matchedReal && matched < 2)) return;
    // "Pichli meeting me..." — gently prefer the newest meetings.
    if (RECENCY_WORDS.test(question) && newest > 0) score *= 1 + 0.25 * (chunk.dateMs / newest);
    if (chunk.kind === 'bookmark' || chunk.kind === 'action') score *= 1.15; // marked moments matter more
    // The citation quote is the line inside the chunk that matches best.
    const quote = [...chunk.lines].sort((x, y) => lineScore(y.text, terms) - lineScore(x.text, terms))[0] ?? chunk.lines[0];
    scored.push({ chunk, score, quote });
  });
  scored.sort((a, z) => z.score - a.score);
  // Drop weak noise far below the best match so citations stay trustworthy.
  const floor = (scored[0]?.score ?? 0) * 0.18;
  for (let i = scored.length - 1; i >= 0; i--) if (scored[i].score < floor) scored.splice(i, 1);
  // Keep some variety: at most 3 chunks from one meeting.
  const perMeeting = new Map<string, number>(); const out: RagHit[] = [];
  for (const hit of scored) {
    const n = perMeeting.get(hit.chunk.meetingId) ?? 0;
    if (n >= 3) continue;
    perMeeting.set(hit.chunk.meetingId, n + 1); out.push(hit);
    if (out.length >= limit) break;
  }
  return out;
}

function lineScore(text: string, terms: { term: string; weight: number; generic?: boolean }[]): number {
  const words = new Set(tokenize(text));
  return terms.reduce((n, t) => n + (words.has(t.term) ? t.weight : 0), 0);
}

// ---- citations + excerpts for the AI ---------------------------------------

export const citationsOf = (hits: RagHit[]): Citation[] => hits.map((h) => ({
  meetingId: h.chunk.meetingId, title: h.chunk.title, dateMs: h.chunk.dateMs,
  atMs: h.quote.atMs, segmentId: h.quote.segmentId, quote: h.quote.text, kind: h.chunk.kind,
}));

export const citationLabel = (c: Citation): string =>
  `${c.title} · ${new Date(c.dateMs).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}${c.atMs ? ` · ${fmtTime(c.atMs)}` : ''}`;

/** Numbered excerpts sent to the AI — only these lines may be used to answer. */
export function formatExcerpts(hits: RagHit[]): string {
  return hits.map((h, i) => {
    const when = new Date(h.chunk.dateMs).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
    const body = h.chunk.lines.map((l) => `[${fmtTime(l.atMs)}] ${l.text}`).join('\n');
    return `[${i + 1}] Meeting: "${h.chunk.title}" (${when}) — ${h.chunk.kind}\n${body}`;
  }).join('\n\n');
}
