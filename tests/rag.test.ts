import { describe, it, expect, beforeEach } from 'vitest';
import {
  buildChunks, citationLabel, citationsOf, clearIndexCache, detectQuestionLang,
  formatExcerpts, notFoundMessage, searchMeetings, tokenize,
} from '../src/services/rag';
import type { MeetingSession } from '../src/services/meetings';
import { pastMeetingsMessages, pastNotFound } from '../server/src/prompts';

const session = (over: Partial<MeetingSession>): MeetingSession => ({
  id: 'm1', title: 'Budget review', createdAt: Date.UTC(2026, 11, 15, 10, 0), updatedAt: 1,
  durationMs: 1800000, segments: [], translations: {}, bookmarks: [], summary: '', ...over,
});

const budget = session({
  segments: [
    { id: 's1', startMs: 60000, text: 'The budget is approved at five lakh rupees for the launch.' },
    { id: 's2', startMs: 120000, text: 'We will launch on Friday after testing.' },
  ],
  summary: '## Decisions\n- Budget approved: five lakh rupees.',
  bookmarks: [{ id: 'b1', atMs: 60000, label: 'Budget approved at five lakh', segmentId: 's1' }],
  tasks: [{ title: 'Send final deck', assignee: 'Ashish', deadline: 'Thursday', status: 'todo' }],
});
const hindi = session({
  id: 'm2', title: 'टीम मीटिंग', createdAt: Date.UTC(2026, 11, 16, 10, 0), updatedAt: 2,
  segments: [
    { id: 'h1', startMs: 30000, text: 'बजट पाँच लाख रुपये तय हुआ है।' },
    { id: 'h2', startMs: 90000, text: 'हम शुक्रवार को लॉन्च करेंगे।' },
  ],
});
const unrelated = session({
  id: 'm3', title: 'Lunch plan', createdAt: Date.UTC(2026, 11, 10, 10, 0), updatedAt: 3,
  segments: [{ id: 'u1', startMs: 10000, text: 'Pizza or burger for lunch today, team?' }],
});

beforeEach(() => clearIndexCache());

describe('past-meetings retrieval (BM25, local)', () => {
  it('ranks the relevant chunk above unrelated meetings', () => {
    const hits = searchMeetings([unrelated, budget], 'What budget was approved?');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].chunk.meetingId).toBe('m1');
    expect(hits[0].quote.text).toMatch(/five lakh/);
    expect(hits.some((h) => h.chunk.meetingId === 'm3')).toBe(false);
  });

  it('Hinglish question finds the English line (budget/decide bridge)', () => {
    const hits = searchMeetings([unrelated, budget], 'Pichli meeting me budget kitna decide hua tha?');
    expect(hits[0].chunk.meetingId).toBe('m1');
    expect(hits[0].quote.text).toMatch(/five lakh/);
  });

  it('Hindi Devanagari question matches Hindi transcript', () => {
    const hits = searchMeetings([unrelated, hindi], 'बजट कितना तय हुआ था?');
    expect(hits[0].chunk.meetingId).toBe('m2');
    expect(hits[0].quote.text).toContain('पाँच लाख');
  });

  it('Hindi question can also find the English budget line via the bridge', () => {
    const hits = searchMeetings([budget], 'बजट कितना था?');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].chunk.meetingId).toBe('m1');
  });

  it('indexes summary, bookmarks and action items, not just transcript', () => {
    const kinds = new Set(buildChunks([budget]).map((c) => c.kind));
    expect(kinds).toEqual(new Set(['transcript', 'summary', 'bookmark', 'action']));
    const hits = searchMeetings([budget], 'final deck deadline Thursday');
    expect(hits.some((h) => h.chunk.kind === 'action')).toBe(true);
  });

  it('returns nothing for a topic that was never saved (not-found path)', () => {
    expect(searchMeetings([budget, hindi], 'What was decided about the spaceship engine?')).toEqual([]);
    expect(searchMeetings([], 'budget?')).toEqual([]);
  });

  it('index rebuilds after a meeting is deleted (cache fingerprint)', () => {
    expect(searchMeetings([budget], 'budget approved').length).toBeGreaterThan(0);
    // Same cache, meeting removed: the deleted meeting must stop answering.
    expect(searchMeetings([], 'budget approved')).toEqual([]);
    expect(searchMeetings([unrelated], 'budget approved')).toEqual([]);
  });

  it('tokenizes Devanagari words whole and drops Hinglish filler', () => {
    expect(tokenize('बजट कितना तय हुआ था?')).toEqual(['बजट', 'तय']);
    expect(tokenize('Pichli meeting me budget kitna decide hua tha?')).toEqual(['budget', 'decide']);
  });
});

describe('citations + excerpts', () => {
  it('citation carries meeting title, date, timestamp and the exact quote', () => {
    const hits = searchMeetings([budget], 'budget approved five lakh');
    const [c] = citationsOf(hits);
    expect(c.title).toBe('Budget review');
    expect(c.quote).toContain('five lakh');
    expect(citationLabel(c)).toMatch(/Budget review · 15 Dec 2026/);
    expect(c.segmentId).toBeTruthy();
  });

  it('excerpts are numbered with meeting, date and timestamps for the AI', () => {
    const text = formatExcerpts(searchMeetings([budget], 'budget approved'));
    expect(text).toMatch(/\[1\] Meeting: "Budget review"/);
    expect(text).toMatch(/\[01:00\] The budget is approved/);
  });
});

describe('answer language', () => {
  it('detects Hindi, Hinglish and English questions', () => {
    expect(detectQuestionLang('बजट कितना तय हुआ था?')).toBe('hindi');
    expect(detectQuestionLang('Pichli meeting me budget kitna decide hua tha?')).toBe('hinglish');
    expect(detectQuestionLang('What budget was approved?')).toBe('english');
  });

  it('not-found line matches the question language', () => {
    expect(notFoundMessage('hinglish')).toBe('Ye baat saved meetings me nahi mili.');
    expect(notFoundMessage('hindi')).toContain('नहीं मिली');
    expect(notFoundMessage('english')).toContain('could not find');
  });

  it('server prompt forces excerpts-only answers with citations and the exact not-found line', () => {
    const msgs = pastMeetingsMessages('budget kitna tha?', '[1] Meeting: "Budget review"\n[01:00] Budget approved.', 'hinglish');
    expect(msgs[0].content).toContain('ONLY the numbered excerpts');
    expect(msgs[0].content).toContain('cite the excerpt');
    expect(msgs[0].content).toContain(pastNotFound('hinglish'));
    expect(msgs[0].content).toContain('Hinglish');
    expect(msgs[1].content).toContain('budget kitna tha?');
  });

  it('Hindi prompt demands Devanagari and forbids Roman/Urdu', () => {
    const msgs = pastMeetingsMessages('बजट कितना था?', '[1] x', 'hindi');
    expect(msgs[0].content).toMatch(/Devanagari script only/);
    expect(msgs[0].content).toContain(pastNotFound('hindi'));
  });
});
