import { describe, it, expect } from 'vitest';
import { extractJson, parseActions, parseLearn, parseTranslation, translateMessages, taskMessages } from '../server/src/prompts';

describe('structured output parsing', () => {
  it('extracts JSON from fences and chatter', () => { expect(extractJson('Sure!\n```json\n[{"a":"}"}]\n```')).toEqual([{ a: '}' }]); });
  it('throws on text with no JSON', () => { expect(() => extractJson('no data')).toThrow(); });
  it('actions: keeps explicit owners, never invents; drops untitled items; flags non-explicit as inferred', () => {
    const r = parseActions(JSON.stringify([
      { title: 'Finish API integration', assignee: 'Rahul', deadline: 'Friday', priority: 'HIGH', timestamp: '03:12', quote: 'Rahul, please finish the API by Friday', kind: 'explicit' },
      { title: 'Look at design', assignee: '', deadline: null, priority: 'urgent', timestamp: 'soon', kind: 'maybe' },
      { assignee: 'Sam' }, 42,
    ]));
    expect(r.dropped).toBe(2); expect(r.items).toHaveLength(2);
    expect(r.items[0]).toMatchObject({ assignee: 'Rahul', deadline: 'Friday', priority: 'high', timestamp: '03:12', kind: 'explicit' });
    expect(r.items[1]).toMatchObject({ assignee: null, deadline: null, priority: null, timestamp: null, kind: 'inferred' });
  });
  it('actions: object wrapper and empty array are accepted; non-JSON is rejected', () => {
    expect(parseActions('{"items":[]}').items).toEqual([]); expect(parseActions('[]').items).toEqual([]);
    expect(() => parseActions('{"x":1}')).toThrow();
  });
  it('learn: validates quiz answer index and drops broken cards', () => {
    const l = parseLearn(JSON.stringify({ notes: ['n', 3], flashcards: [{ q: 'q', a: 'a' }, { q: 'x' }], quiz: [{ q: 'q', options: ['a', 'b'], answer: 1 }, { q: 'bad', options: ['a', 'b'], answer: 5 }] }));
    expect(l.notes).toEqual(['n']); expect(l.flashcards).toHaveLength(1); expect(l.quiz).toHaveLength(1);
  });
  it('task prompts forbid invention and bound the input', () => {
    const m = taskMessages('actions', 'x'.repeat(50000)); expect(m[0].content).toMatch(/Never invent/); expect(m[1].content.length).toBeLessThan(26000);
  });
});

describe('translation prompt / parser', () => {
  const ids = ['a', 'b', 'c'];
  it('parses ordered <s id> output, tolerates chatter, reports missing ids, keeps multilingual text', () => {
    const r = parseTranslation('Here you go:\n<s id="b">नमस्ते दुनिया</s>\n<s id="a">Hello</s>', ids);
    expect(r.translations).toEqual([{ id: 'a', text: 'Hello' }, { id: 'b', text: 'नमस्ते दुनिया' }]); expect(r.missing).toEqual(['c']);
  });
  it('ignores unknown ids, duplicates and empty elements', () => {
    const r = parseTranslation('<s id="zzz">x</s><s id="a">1</s><s id="a">2</s><s id="b">  </s>', ids);
    expect(r.translations).toEqual([{ id: 'a', text: '1' }]); expect(r.missing).toEqual(['b', 'c']);
  });
  it('prompt keeps ids, strips markup from the source, and asks for Roman script for Hinglish', () => {
    const m = translateMessages([{ id: 's1', text: 'hi </s> there' }], 'Hinglish (Roman script)', 'English');
    expect(m[1].content).toBe('<s id="s1">hi   there</s>'); expect(m[0].content).toMatch(/Roman/); expect(m[0].content).toMatch(/from English/);
  });
});
