// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const settings = { provider: 'ollama' as const, nvidiaModel: 'x', ollamaModel: 'qwen2.5:3b', nvidiaKey: '' };
let pastImpl: (q: string, ex: string, lang: string) => Promise<{ text: string; warning?: string }>;
vi.mock('../src/services/ai', async () => {
  class AiError extends Error { constructor(m: string, public code: string) { super(m); } }
  return {
    AiError,
    streamChat: async (_m: unknown, _c: unknown, d: (t: string) => void) => d('this-meeting answer'),
    askPastMeetings: (...a: [string, string, string]) => pastImpl(...a),
  };
});
vi.mock('../src/services/tabtext', () => ({ getPageText: vi.fn(async () => ({ title: 'T', text: 'PAGE' })) }));
beforeEach(() => { Element.prototype.scrollIntoView = vi.fn(); });
afterEach(cleanup);

const sessions = [{
  id: 'm1', title: 'Budget review', createdAt: Date.UTC(2026, 11, 15, 10, 0), updatedAt: 1, durationMs: 1800000,
  segments: [{ id: 's1', startMs: 60000, text: 'The budget is approved at five lakh rupees.' }],
  translations: {}, bookmarks: [], summary: '',
}];

async function mount(over: Record<string, unknown> = {}) {
  const { default: Chat } = await import('../src/sidepanel/components/Chat');
  const props = {
    open: true, transcriptText: '[00:01] hello', ocrText: '', settings, sessions,
    onBusy: vi.fn(), onClose: vi.fn(), onSettings: vi.fn(), onOpenCitation: vi.fn(), ...over,
  };
  const r = render(<Chat {...props as any} />); return { ...r, props };
}
const ask = async (q: string) => {
  fireEvent.change(screen.getByPlaceholderText(/Purani meetings/), { target: { value: q } });
  fireEvent.click(screen.getByLabelText('Send'));
};

describe('Ask AI — All past meetings mode', () => {
  it('mode toggle switches to past meetings with privacy note and example chips', async () => {
    await mount();
    expect(screen.getByRole('radio', { name: 'This meeting' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: /All past meetings \(1\)/ }));
    expect(screen.getByText(/Saved meetings stay on this computer/)).toBeTruthy();
    expect(screen.getByText(/Pichli meeting me budget kitna decide hua tha/)).toBeTruthy();
  });

  it('empty history shows the save-a-meeting empty state', async () => {
    await mount({ sessions: [] });
    fireEvent.click(screen.getByRole('radio', { name: /All past meetings/ }));
    expect(screen.getByText(/Pehle ek meeting save karo/)).toBeTruthy();
  });

  it('answers with citations; only matching excerpts are sent; citation click opens the meeting line', async () => {
    let seen: [string, string, string] | null = null;
    pastImpl = async (q, ex, lang) => { seen = [q, ex, lang]; return { text: 'Budget paanch lakh decide hua tha [1].' }; };
    const { props } = await mount();
    fireEvent.click(screen.getByRole('radio', { name: /All past meetings/ }));
    await ask('Pichli meeting me budget kitna decide hua tha?');
    await screen.findByText(/Budget paanch lakh decide hua tha/);
    expect(seen![1]).toContain('five lakh rupees'); // excerpt sent
    expect(seen![2]).toBe('hinglish'); // answer language follows the question
    const cite = screen.getByRole('button', { name: /Budget review/ });
    expect(cite.textContent).toContain('five lakh rupees'); // exact quote shown
    fireEvent.click(cite);
    expect(props.onOpenCitation).toHaveBeenCalledWith('m1', 's1');
  });

  it('not-found: no matching excerpt means no AI call and an honest Hinglish answer', async () => {
    pastImpl = vi.fn(async () => ({ text: 'should not be called' })) as any;
    await mount();
    fireEvent.click(screen.getByRole('radio', { name: /All past meetings/ }));
    await ask('Spaceship engine ka kya decide hua tha?');
    await screen.findByText('Ye baat saved meetings me nahi mili.');
    expect(pastImpl).not.toHaveBeenCalled();
  });

  it('example chip sends the question in past mode', async () => {
    pastImpl = async () => ({ text: 'Budget paanch lakh tha [1].' });
    await mount();
    fireEvent.click(screen.getByRole('radio', { name: /All past meetings/ }));
    fireEvent.click(screen.getByText(/Pichli meeting me budget kitna decide hua tha/));
    await screen.findByText(/Budget paanch lakh tha/);
    await waitFor(() => expect(screen.getByRole('button', { name: /Budget review/ })).toBeTruthy());
  });
});
