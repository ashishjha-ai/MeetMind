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

describe('Hindi translation (regression)', () => {
  it('Hindi prompt demands Devanagari, not Roman Hindi', () => {
    const m = translateMessages([{ id: 's1', text: 'We will finish this tomorrow.' }], 'Hindi', 'English');
    expect(m[0].content).toMatch(/Devanagari/);
    expect(m[0].content).toMatch(/Do not write Hindi in Roman/);
  });
  it('parses Devanagari output with single-quoted ids', () => {
    const r = parseTranslation("<s id='s1'>हम इसे कल खत्म करेंगे।</s>", ['s1']);
    expect(r.translations).toEqual([{ id: 's1', text: 'हम इसे कल खत्म करेंगे।' }]);
    expect(r.missing).toEqual([]);
  });
  it('accepts plain untagged Hindi for a single-segment batch (small model behaviour)', () => {
    const r = parseTranslation('हम इसे कल खत्म करेंगे।', ['s1']);
    expect(r.translations).toEqual([{ id: 's1', text: 'हम इसे कल खत्म करेंगे।' }]);
  });
  it('does not guess mapping for untagged multi-segment output', () => {
    const r = parseTranslation('पहली पंक्ति\nदूसरी पंक्ति', ['a', 'b']);
    expect(r.translations).toEqual([]); expect(r.missing).toEqual(['a', 'b']);
  });
});

describe('Roman Hinglish guard for Hindi mode (regression: Hindi selected, Hinglish came back)', () => {
  it('flags Roman sentences, allows Devanagari with technical terms/names', async () => {
    const { isMostlyRomanScript, hindiScriptProblem } = await import('../server/src/prompts');
    expect(isMostlyRomanScript('Hum ise kal khatam karenge.')).toBe(true);
    expect(isMostlyRomanScript('We will finish this tomorrow.')).toBe(true);
    expect(isMostlyRomanScript('हम इसे कल खत्म करेंगे।')).toBe(false);
    expect(isMostlyRomanScript('हम meeting कल खत्म करेंगे।')).toBe(false);
    expect(isMostlyRomanScript('Ashish')).toBe(false);
    expect(hindiScriptProblem('हम इसे कल खत्म करेंगे।')).toBe(false);
    expect(hindiScriptProblem('ہم اسے کل ختم کریں گے')).toBe(true);
  });
  it('Hindi prompt shows a Devanagari example and calls Roman Hinglish wrong', () => {
    const m = translateMessages([{ id: 's1', text: 'We will finish this tomorrow.' }], 'Hindi', 'English');
    expect(m[0].content).toContain('हम इसे कल खत्म करेंगे');
    expect(m[0].content).toMatch(/Roman Hinglish like .* is WRONG/);
  });
});

describe('Urdu-script guard for Hindi mode', () => {
  it('detects Urdu/Arabic script and not Devanagari', async () => {
    const { containsUrduScript, isHindiTarget } = await import('../server/src/prompts');
    expect(containsUrduScript('ہم اسے کل ختم کریں گے')).toBe(true);
    expect(containsUrduScript('हम इसे कल खत्म करेंगे')).toBe(false);
    expect(isHindiTarget('Hindi')).toBe(true);
    expect(isHindiTarget('Hinglish (Roman script)')).toBe(false);
  });
  it('strict retry prompt calls out the Urdu mistake; Hinglish stays Roman', () => {
    const strict = translateMessages([{ id: 's1', text: 'hello' }], 'Hindi', 'English', true);
    expect(strict[0].content).toMatch(/previous answer came back in Urdu or Roman/);
    expect(strict[0].content).toMatch(/Urdu language and Urdu\/Arabic script are strictly forbidden/);
    const hinglish = translateMessages([{ id: 's1', text: 'hello' }], 'Hinglish (Roman script)', 'English');
    expect(hinglish[0].content).toMatch(/Roman \(Latin\) script/);
    expect(hinglish[0].content).not.toMatch(/Devanagari script \(हिन्दी\) only/);
  });
});
