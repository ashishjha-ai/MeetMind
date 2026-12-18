import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  loadSessions, saveSession, deleteSession, loadPrefs, savePrefs, meetingStats,
  searchSegments, highlightParts, meetingToMarkdown, meetingToHtml, exportFileName,
  type MeetingSession,
} from '../src/services/meetings';
import { taskMessages, TASKS } from '../server/src/prompts';

const store: Record<string, unknown> = {};
beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k];
  vi.stubGlobal('chrome', {
    storage: { local: {
      get: vi.fn(async (k: string) => (k in store ? { [k]: store[k] } : {})),
      set: vi.fn(async (o: Record<string, unknown>) => { Object.assign(store, o); }),
    } },
  });
});

const session = (id: string, title = 'Team sync'): MeetingSession => ({
  id, title, createdAt: 1000, updatedAt: 1000, durationMs: 125000,
  segments: [
    { id: 'a', startMs: 0, text: 'Hello team, budget approved' },
    { id: 'b', startMs: 65000, text: 'हम कल launch करेंगे' },
  ],
  translations: { Hindi: { a: 'नमस्ते टीम' } },
  bookmarks: [{ id: 'm1', atMs: 65000, label: 'launch date', segmentId: 'b' }],
  summary: 'Budget approved. Launch tomorrow.',
});

describe('meeting sessions (history)', () => {
  it('saves, loads newest first, updates in place and deletes', async () => {
    await saveSession(session('one'));
    await saveSession(session('two', 'Design review'));
    let list = await loadSessions();
    expect(list.map((s) => s.id)).toEqual(['two', 'one']);
    await saveSession({ ...session('one'), title: 'Team sync (updated)' });
    list = await loadSessions();
    expect(list).toHaveLength(2);
    expect(list[0].title).toBe('Team sync (updated)');
    list = await deleteSession('one');
    expect(list.map((s) => s.id)).toEqual(['two']);
  });
  it('tolerates corrupted storage instead of crashing', async () => {
    store.mm_sessions = [{ nope: true }, session('ok'), 'junk', { id: 'x', segments: 'bad' }];
    const list = await loadSessions();
    expect(list.map((s) => s.id)).toEqual(['ok']);
    store.mm_sessions = 'not an array';
    expect(await loadSessions()).toEqual([]);
  });
  it('auto-summary preference round-trips, default off', async () => {
    expect(await loadPrefs()).toEqual({ autoSummary: false });
    await savePrefs({ autoSummary: true });
    expect(await loadPrefs()).toEqual({ autoSummary: true });
  });
});

describe('stats, search, highlight (honest counts)', () => {
  it('counts words, segments, bookmarks and real duration', () => {
    const s = session('x');
    expect(meetingStats(s.segments, s.durationMs, s.bookmarks))
      .toEqual({ words: 8, segments: 2, bookmarks: 1, durationMs: 125000 });
    expect(meetingStats([], 0, [])).toEqual({ words: 0, segments: 0, bookmarks: 0, durationMs: 0 });
  });
  it('searches original and translated text, case-insensitive', () => {
    const s = session('x');
    expect(searchSegments(s.segments, 'BUDGET')).toEqual(['a']);
    expect(searchSegments(s.segments, 'नमस्ते', s.translations.Hindi)).toEqual(['a']);
    expect(searchSegments(s.segments, '  ')).toEqual([]);
    expect(searchSegments(s.segments, 'missing')).toEqual([]);
  });
  it('splits highlight hits without losing text', () => {
    const parts = highlightParts('Budget budget BUDGET', 'budget');
    expect(parts.filter((p) => p.hit)).toHaveLength(3);
    expect(parts.map((p) => p.text).join('')).toBe('Budget budget BUDGET');
    expect(highlightParts('hello', '')).toEqual([{ text: 'hello', hit: false }]);
  });
});

describe('export report', () => {
  const data = () => {
    const s = session('x');
    return {
      title: s.title, createdAt: s.createdAt, durationMs: s.durationMs,
      segments: s.segments, bookmarks: s.bookmarks, summary: s.summary,
      tasks: [{ title: 'Send deck', assignee: 'Ashish', deadline: 'Friday', status: 'todo' },
              { title: 'Book room', assignee: '', deadline: '', status: 'done' }],
    };
  };
  it('markdown has title, summary, bookmarks, tasks and transcript', () => {
    const md = meetingToMarkdown(data());
    expect(md).toContain('# Team sync');
    expect(md).toContain('## Summary');
    expect(md).toContain('⭐ Bookmarked moments');
    expect(md).toContain('- [ ] Send deck — Ashish (by Friday)');
    expect(md).toContain('- [x] Book room');
    expect(md).toContain('**[01:05]** हम कल launch करेंगे');
    expect(md).toContain('Made with MeetMind by Ashish.');
  });
  it('html escapes transcript text (no script injection from a meeting)', () => {
    const d = data();
    d.segments = [{ id: 'z', startMs: 0, text: '<script>alert(1)</script>' }];
    const html = meetingToHtml(d);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('@media print');
  });
  it('file names are safe slugs with the date', () => {
    expect(exportFileName('Team Sync!! Q&A', 'md')).toMatch(/^team-sync-q-a-\d{4}-\d{2}-\d{2}\.md$/);
    expect(exportFileName('', 'html')).toMatch(/^meeting-\d{4}-\d{2}-\d{2}\.html$/);
  });
});

describe('follow-up email task', () => {
  it('is a registered task with a no-invention prompt', () => {
    expect(TASKS).toContain('email');
    const msgs = taskMessages('email', '[00:01] Budget approved');
    expect(msgs[1].content).toContain('Subject:');
    expect(msgs[0].content).toContain('Never invent');
  });
});
