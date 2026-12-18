/**
 * Meeting sessions: save a finished meeting on this computer, reopen it later,
 * bookmark important moments, search the transcript and export a clean report.
 * Everything here is local (chrome.storage.local) — nothing leaves the PC.
 */
import type { Segment } from '../types';
import { fmtTime, type TranslationMap } from './storage';

export interface Bookmark { id: string; atMs: number; label: string; segmentId?: string }

export interface MeetingSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  durationMs: number;
  segments: Segment[];
  translations: TranslationMap;
  bookmarks: Bookmark[];
  summary: string;
  /** Action items as they were when the meeting was saved (for past-meeting Q&A). */
  tasks?: { title: string; assignee: string; deadline: string; status: string }[];
}

const KEY_SESSIONS = 'mm_sessions';
const KEY_PREFS = 'mm_meeting_prefs';
const MAX_SESSIONS = 50; // keep storage lean; oldest meetings drop off first

export const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

const isSegment = (x: unknown): x is Segment =>
  !!x && typeof x === 'object' && typeof (x as Segment).id === 'string'
  && typeof (x as Segment).text === 'string' && typeof (x as Segment).startMs === 'number';

const isBookmark = (x: unknown): x is Bookmark =>
  !!x && typeof x === 'object' && typeof (x as Bookmark).id === 'string' && typeof (x as Bookmark).atMs === 'number';

/** Old or corrupted storage must never crash the panel, so every field is checked. */
function cleanSession(raw: unknown): MeetingSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Partial<MeetingSession>;
  if (typeof s.id !== 'string' || !Array.isArray(s.segments)) return null;
  return {
    id: s.id,
    title: typeof s.title === 'string' && s.title.trim() ? s.title : 'Untitled meeting',
    createdAt: typeof s.createdAt === 'number' ? s.createdAt : Date.now(),
    updatedAt: typeof s.updatedAt === 'number' ? s.updatedAt : Date.now(),
    durationMs: typeof s.durationMs === 'number' ? s.durationMs : 0,
    segments: s.segments.filter(isSegment),
    translations: s.translations && typeof s.translations === 'object' && !Array.isArray(s.translations) ? s.translations : {},
    bookmarks: Array.isArray(s.bookmarks) ? s.bookmarks.filter(isBookmark) : [],
    summary: typeof s.summary === 'string' ? s.summary : '',
    tasks: Array.isArray(s.tasks)
      ? s.tasks.filter((t): t is NonNullable<MeetingSession['tasks']>[number] =>
        !!t && typeof t === 'object' && typeof (t as { title?: unknown }).title === 'string')
        .map((t) => ({ title: t.title, assignee: t.assignee ?? '', deadline: t.deadline ?? '', status: t.status ?? '' }))
      : undefined,
  };
}

export async function loadSessions(): Promise<MeetingSession[]> {
  const v = (await chrome.storage.local.get(KEY_SESSIONS))[KEY_SESSIONS];
  const list = Array.isArray(v) ? v.map(cleanSession).filter((s): s is MeetingSession => !!s) : [];
  return list.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Insert or update one meeting, newest first, capped so storage stays small. */
export async function saveSession(session: MeetingSession): Promise<MeetingSession[]> {
  const rest = (await loadSessions()).filter((s) => s.id !== session.id);
  const next = [{ ...session, updatedAt: Date.now() }, ...rest].slice(0, MAX_SESSIONS);
  await chrome.storage.local.set({ [KEY_SESSIONS]: next });
  return next;
}

export async function deleteSession(id: string): Promise<MeetingSession[]> {
  const next = (await loadSessions()).filter((s) => s.id !== id);
  await chrome.storage.local.set({ [KEY_SESSIONS]: next });
  return next;
}

export interface MeetingPrefs { autoSummary: boolean }
export async function loadPrefs(): Promise<MeetingPrefs> {
  const v = (await chrome.storage.local.get(KEY_PREFS))[KEY_PREFS] as Partial<MeetingPrefs> | undefined;
  return { autoSummary: v?.autoSummary === true };
}
export async function savePrefs(p: MeetingPrefs) { await chrome.storage.local.set({ [KEY_PREFS]: p }); }

/** Honest numbers only: counted from the transcript itself, never estimated. */
export function meetingStats(segments: Segment[], durationMs: number, bookmarks: Bookmark[]) {
  const words = segments.reduce((n, s) => n + (s.text.trim() ? s.text.trim().split(/\s+/).length : 0), 0);
  const lastMs = segments.length ? Math.max(...segments.map((s) => s.startMs)) : 0;
  return { words, segments: segments.length, bookmarks: bookmarks.length, durationMs: Math.max(durationMs, lastMs) };
}

/** Segment ids whose text (or translation) contains the search words. */
export function searchSegments(segments: Segment[], query: string, translations: Record<string, string> = {}): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return segments.filter((s) => s.text.toLowerCase().includes(q) || (translations[s.id] ?? '').toLowerCase().includes(q)).map((s) => s.id);
}

/** Split text around search hits so the UI can wrap hits in <mark>. Case-insensitive. */
export function highlightParts(text: string, query: string): { text: string; hit: boolean }[] {
  const q = query.trim();
  if (!q) return [{ text, hit: false }];
  const parts: { text: string; hit: boolean }[] = [];
  const lower = text.toLowerCase(); const needle = q.toLowerCase();
  let i = 0;
  for (;;) {
    const at = lower.indexOf(needle, i);
    if (at < 0) { if (i < text.length) parts.push({ text: text.slice(i), hit: false }); break; }
    if (at > i) parts.push({ text: text.slice(i, at), hit: false });
    parts.push({ text: text.slice(at, at + q.length), hit: true });
    i = at + q.length;
  }
  return parts.length ? parts : [{ text, hit: false }];
}

const escHtml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const dateLine = (ms: number) => new Date(ms).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

export interface ExportData {
  title: string; createdAt: number; durationMs: number;
  segments: Segment[]; bookmarks: Bookmark[]; summary: string;
  tasks: { title: string; assignee: string; deadline: string; status: string }[];
}

/** One clean Markdown report: summary, bookmarks, action items, full transcript. */
export function meetingToMarkdown(d: ExportData): string {
  const stats = meetingStats(d.segments, d.durationMs, d.bookmarks);
  const lines = [
    `# ${d.title || 'Untitled meeting'}`,
    '',
    `- Date: ${dateLine(d.createdAt)}`,
    `- Duration: ${fmtTime(stats.durationMs)} · ${stats.words} words · ${stats.segments} segments`,
    '',
  ];
  if (d.summary.trim()) lines.push('## Summary', '', d.summary.trim(), '');
  if (d.bookmarks.length) {
    lines.push('## ⭐ Bookmarked moments', '');
    for (const b of [...d.bookmarks].sort((a, b) => a.atMs - b.atMs)) lines.push(`- [${fmtTime(b.atMs)}] ${b.label || 'Important moment'}`);
    lines.push('');
  }
  if (d.tasks.length) {
    lines.push('## Action items', '');
    for (const t of d.tasks) lines.push(`- [${t.status === 'done' ? 'x' : ' '}] ${t.title}${t.assignee ? ` — ${t.assignee}` : ''}${t.deadline ? ` (by ${t.deadline})` : ''}`);
    lines.push('');
  }
  lines.push('## Transcript', '');
  for (const s of d.segments) lines.push(`**[${fmtTime(s.startMs)}]** ${s.text}`, '');
  lines.push('---', 'Made with MeetMind by Ashish.');
  return lines.join('\n');
}

/** Same report as a print-ready HTML page (open it, Ctrl+P → Save as PDF). */
export function meetingToHtml(d: ExportData): string {
  const stats = meetingStats(d.segments, d.durationMs, d.bookmarks);
  const seg = d.segments.map((s) => `<p><b>[${fmtTime(s.startMs)}]</b> ${escHtml(s.text)}</p>`).join('\n');
  const marks = d.bookmarks.length
    ? `<h2>⭐ Bookmarked moments</h2><ul>${[...d.bookmarks].sort((a, b) => a.atMs - b.atMs).map((b) => `<li><b>[${fmtTime(b.atMs)}]</b> ${escHtml(b.label || 'Important moment')}</li>`).join('')}</ul>` : '';
  const tasks = d.tasks.length
    ? `<h2>Action items</h2><ul>${d.tasks.map((t) => `<li>${t.status === 'done' ? '☑' : '☐'} ${escHtml(t.title)}${t.assignee ? ` — ${escHtml(t.assignee)}` : ''}${t.deadline ? ` (by ${escHtml(t.deadline)})` : ''}</li>`).join('')}</ul>` : '';
  const summary = d.summary.trim() ? `<h2>Summary</h2><div class="pre">${escHtml(d.summary.trim())}</div>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escHtml(d.title || 'MeetMind meeting')}</title>
<style>body{font:16px/1.65 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;color:#1c1e24}
h1{font-size:28px;margin-bottom:4px}h2{margin-top:32px}.meta{color:#5f6572}.pre{white-space:pre-wrap}
@media print{body{margin:0}}</style></head><body>
<h1>${escHtml(d.title || 'Untitled meeting')}</h1>
<p class="meta">${dateLine(d.createdAt)} · ${fmtTime(stats.durationMs)} · ${stats.words} words · ${stats.segments} segments</p>
${summary}${marks}${tasks}<h2>Transcript</h2>${seg}
<hr><p class="meta">Made with MeetMind by Ashish.</p></body></html>`;
}

/** Safe file name from the meeting title, e.g. "team-sync-2026-12-18.md". */
export function exportFileName(title: string, ext: string): string {
  const slug = (title || 'meeting').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'meeting';
  return `${slug}-${new Date().toISOString().slice(0, 10)}.${ext}`;
}
