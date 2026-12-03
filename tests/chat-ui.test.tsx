// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { readFileSync } from 'node:fs';

const settings = { provider: 'nvidia' as const, nvidiaModel: 'meta/llama-3.1-8b-instruct', ollamaModel: 'q', nvidiaKey: '' };
let streamImpl: (m: any, ctx: string | null, onDelta: (t: string) => void, sig?: AbortSignal) => Promise<void>;
vi.mock('../src/services/ai', async () => {
  class AiError extends Error { constructor(m: string, public code: string) { super(m); } }
  return { AiError, streamChat: (...a: any[]) => (streamImpl as any)(...a) };
});
vi.mock('../src/services/tabtext', () => ({ getPageText: vi.fn(async () => ({ title: 'T', text: 'PAGE BODY' })) }));
beforeEach(() => { Element.prototype.scrollIntoView = vi.fn(); });
afterEach(cleanup);

async function mount(over: Record<string, unknown> = {}) {
  const { default: Chat } = await import('../src/sidepanel/components/Chat');
  const props = { open: true, transcriptText: '[00:01] hello team', ocrText: '', settings, onBusy: vi.fn(), onClose: vi.fn(), onSettings: vi.fn(), ...over };
  const r = render(<Chat {...props as any} />); return { ...r, props };
}

describe('Chat panel', () => {
  it('shows the ACTIVE provider and model and opens AI Settings from the badge', async () => {
    const { props } = await mount(); fireEvent.click(screen.getByText(/NVIDIA · meta\/llama-3.1-8b-instruct/)); expect(props.onSettings).toHaveBeenCalled();
  });
  it('open state is a CSS class (animated), closed panel is hidden from assistive tech and keeps its history', async () => {
    streamImpl = async (_m, _c, d) => d('answer');
    const { container, rerender, props } = await mount();
    const panel = container.querySelector('.chat')!; expect(panel.classList.contains('open')).toBe(true);
    fireEvent.change(screen.getByPlaceholderText(/Message MeetMind/), { target: { value: 'hi' } }); fireEvent.click(screen.getByLabelText('Send'));
    await screen.findByText('answer');
    const { default: Chat } = await import('../src/sidepanel/components/Chat');
    rerender(<Chat {...props as any} open={false} />);
    expect(container.querySelector('.chat')!.classList.contains('open')).toBe(false); expect(container.querySelector('.chat')!.getAttribute('aria-hidden')).toBe('true');
    rerender(<Chat {...props as any} open />); expect(screen.getByText('answer')).toBeTruthy(); // history preserved
  });
  it('streams tokens, shows thinking dots first, and sends NO context unless chosen', async () => {
    let seen: any; let release!: () => void; const gate = new Promise<void>((r) => (release = r));
    streamImpl = async (m, ctx, d) => { seen = { m, ctx }; await gate; d('Hel'); d('lo'); };
    const { container } = await mount();
    fireEvent.change(screen.getByPlaceholderText(/Message MeetMind/), { target: { value: 'question' } }); fireEvent.click(screen.getByLabelText('Send'));
    await waitFor(() => expect(container.querySelector('.dots')).toBeTruthy()); expect(screen.getByLabelText('Stop')).toBeTruthy();
    release(); await screen.findByText('Hello'); expect(seen.ctx).toBeNull(); expect(container.querySelector('.dots')).toBeNull();
  });
  it('sends the transcript only after the user selects it; page text is read on demand', async () => {
    const seen: (string | null)[] = []; streamImpl = async (_m, ctx, d) => { seen.push(ctx); d('ok'); };
    await mount();
    fireEvent.click(screen.getByRole('radio', { name: 'Transcript' }));
    fireEvent.change(screen.getByPlaceholderText(/Message MeetMind/), { target: { value: 'a' } }); fireEvent.click(screen.getByLabelText('Send')); await screen.findByText('ok');
    fireEvent.click(screen.getByRole('radio', { name: 'This page' }));
    fireEvent.change(screen.getByPlaceholderText(/Message MeetMind/), { target: { value: 'b' } }); fireEvent.click(screen.getByLabelText('Send'));
    await waitFor(() => expect(seen).toHaveLength(2)); expect(seen[0]).toContain('hello team'); expect(seen[1]).toContain('PAGE BODY');
  });
  it('disables transcript / OCR contexts when nothing is captured', async () => {
    await mount({ transcriptText: '', ocrText: '' });
    expect((screen.getByRole('radio', { name: 'Transcript' }) as HTMLButtonElement).disabled).toBe(true); expect((screen.getByRole('radio', { name: 'OCR text' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('shows a readable error with Retry, and Retry re-sends the same question', async () => {
    const { AiError } = await import('../src/services/ai') as any; let n = 0;
    streamImpl = async (_m, _c, d) => { if (n++ === 0) throw new AiError('NVIDIA rate limit or quota reached (429).', 'rate_limit'); d('second try'); };
    await mount();
    fireEvent.change(screen.getByPlaceholderText(/Message MeetMind/), { target: { value: 'q' } }); fireEvent.click(screen.getByLabelText('Send'));
    await screen.findByText(/rate limit or quota/); fireEvent.click(screen.getByText('Retry')); await screen.findByText('second try');
  });
  it('an invalid key error offers a shortcut to AI Settings', async () => {
    const { AiError } = await import('../src/services/ai') as any;
    streamImpl = async () => { throw new AiError('NVIDIA rejected the API key (401).', 'auth'); };
    const { props } = await mount();
    fireEvent.change(screen.getByPlaceholderText(/Message MeetMind/), { target: { value: 'q' } }); fireEvent.click(screen.getByLabelText('Send'));
    await screen.findByText(/rejected the API key/); fireEvent.click(screen.getByText('AI Settings')); expect(props.onSettings).toHaveBeenCalled();
  });
  it('Stop aborts the request; nothing fake is left behind', async () => {
    const { AiError } = await import('../src/services/ai') as any;
    streamImpl = (_m, _c, _d, sig) => new Promise((_ok, bad) => sig!.addEventListener('abort', () => bad(new AiError('Stopped.', 'cancelled'))));
    await mount();
    fireEvent.change(screen.getByPlaceholderText(/Message MeetMind/), { target: { value: 'long q' } }); fireEvent.click(screen.getByLabelText('Send'));
    fireEvent.click(await screen.findByLabelText('Stop')); await waitFor(() => expect(screen.getByLabelText('Send')).toBeTruthy());
    expect((screen.getByPlaceholderText(/Message MeetMind/) as HTMLTextAreaElement).value).toBe('long q'); expect(screen.queryByText('Stopped.')).toBeNull();
  });
});

describe('animation CSS (source of truth for the installed build)', () => {
  const css = readFileSync('src/sidepanel/styles.css', 'utf8');
  it('does NOT blanket-disable every animation for reduced-motion users', () => {
    expect(css).not.toMatch(/\*\s*,\s*\*::before\s*\{[^}]*animation:\s*none/);
  });
  it('reduced-motion rules live inside a media query only; default users keep the glow, dots and panel motion', () => {
    const [before, after] = css.split('@media (prefers-reduced-motion:reduce)');
    expect(after).toBeTruthy(); expect(before).toMatch(/\.ask \.glow\{[^}]*animation:spin/); expect(before).toMatch(/\.dots i\{[^}]*animation:blink/); expect(before).toMatch(/\.chat\.open\{/); expect(before).toMatch(/\.panel\.open\{/);
  });
  it('every referenced keyframe exists exactly once', () => {
    for (const k of ['spin', 'pulse', 'blink', 'rise']) expect([...css.matchAll(new RegExp(`@keyframes ${k}\\b`, 'g'))]).toHaveLength(1);
  });
  it('dock does not block clicks except on its own button; chat sits above the dock layer', () => {
    expect(css).toMatch(/\.dock\{[^}]*pointer-events:none/); expect(css).toMatch(/\.dock>\*\{pointer-events:auto\}/); expect(css).toMatch(/\.chat\{[^}]*z-index:5/);
  });
});
