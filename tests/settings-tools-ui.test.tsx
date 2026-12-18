// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const KEY = ['nvapi', 'TESTKEY_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'].join('-'); // fake value, assembled at runtime
let store: Record<string, unknown>; let testResult: any; let task: any;
vi.mock('../src/services/ai', async () => {
  class AiError extends Error { constructor(m: string, public code: string) { super(m); } }
  return { AiError, testConnection: vi.fn(async () => { if (testResult instanceof Error) throw testResult; return testResult; }), listNvidiaModels: vi.fn(async () => ['a/m', 'b/m']), runTask: vi.fn(async () => task) };
});
beforeEach(() => {
  store = {};
  vi.stubGlobal('chrome', { storage: { local: { get: vi.fn(async (k: string) => (k in store ? { [k]: store[k] } : {})), set: vi.fn(async (o: any) => { Object.assign(store, o); }) } } });
  vi.stubGlobal('confirm', vi.fn(() => true));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('AI Settings screen', () => {
  async function mount() { const { default: Settings } = await import('../src/sidepanel/components/Settings'); const onChange = vi.fn(); render(<Settings open onClose={() => {}} onChange={onChange} />); await screen.findByLabelText('NVIDIA API key'); return onChange; }
  it('key field is masked by default and Show/Hide toggles it', async () => {
    await mount(); const f = screen.getByLabelText('NVIDIA API key') as HTMLInputElement; expect(f.type).toBe('password');
    fireEvent.click(screen.getByText('Show')); expect(f.type).toBe('text'); fireEvent.click(screen.getByText('Hide')); expect(f.type).toBe('password');
  });
  it('refuses to select NVIDIA without a key, and rejects a malformed key', async () => {
    await mount(); fireEvent.click(screen.getByLabelText(/NVIDIA NIM/)); fireEvent.click(screen.getByText('Save'));
    await screen.findByText(/Enter your NVIDIA API key/); expect(store.mm_ai_settings).toBeUndefined();
    fireEvent.change(screen.getByLabelText('NVIDIA API key'), { target: { value: 'not-a-key' } }); fireEvent.click(screen.getByText('Save')); await screen.findByText(/does not look like an NVIDIA key/);
  });
  it('Save stores the key locally; Test connection shows the real verdict (success and failure)', async () => {
    const onChange = await mount(); fireEvent.click(screen.getByLabelText(/NVIDIA NIM/)); fireEvent.change(screen.getByLabelText('NVIDIA API key'), { target: { value: KEY } });
    testResult = { ok: true, provider: 'nvidia', model: 'm', message: 'Connected. Model "m" answered a test request.' };
    fireEvent.click(screen.getByText('Test connection')); await screen.findByText(/Connected\. Model/);
    expect((store.mm_ai_settings as any).nvidiaKey).toBe(KEY); expect(onChange).toHaveBeenCalled();
    const { AiError } = await import('../src/services/ai') as any; testResult = new AiError('NVIDIA rejected the API key (401).', 'auth');
    fireEvent.click(screen.getByText('Test connection')); await screen.findByText(/rejected the API key/);
  });
  it('Remove key deletes it from storage, switches off NVIDIA and disables the button', async () => {
    store.mm_ai_settings = { provider: 'nvidia', nvidiaModel: 'm', ollamaModel: 'q', nvidiaKey: KEY };
    await mount(); await waitFor(() => expect((screen.getByLabelText('NVIDIA API key') as HTMLInputElement).value).toBe(KEY));
    fireEvent.click(screen.getByText('Remove key')); await screen.findByText(/API key removed/);
    expect(JSON.stringify(store)).not.toContain(KEY); expect((store.mm_ai_settings as any).provider).toBe('ollama');
    expect((screen.getByText('Remove key') as HTMLButtonElement).disabled).toBe(true);
  });
  it('explains where the key lives and that Chrome does not encrypt it', async () => {
    await mount(); expect(document.body.textContent).toMatch(/does\s*not\s*encrypt/i); expect(document.body.textContent).toMatch(/127\.0\.0\.1/);
  });
});

describe('Tools: action items need confirmation', () => {
  it('nothing is saved to the board until the user confirms; inferred items start unchecked and flagged; edits are saved', async () => {
    task = { items: [
      { title: 'Finish API integration', assignee: 'Rahul', deadline: 'Friday', priority: null, timestamp: '00:42', quote: 'Rahul, please finish it', kind: 'explicit' },
      { title: 'Maybe review design', assignee: null, deadline: null, priority: null, timestamp: null, quote: null, kind: 'inferred' },
    ], dropped: 0, provider: 'nvidia', model: 'm' };
    const { default: Tools } = await import('../src/sidepanel/components/Tools');
    render(<Tools open onClose={() => {}} transcriptText="[00:42] Rahul, please finish it" ocrText="" />);
    fireEvent.click(screen.getByRole('tab', { name: 'Action items' })); fireEvent.click(screen.getByText('Extract action items'));
    await screen.findByDisplayValue('Finish API integration'); expect(store.mm_tasks).toBeUndefined();
    expect(screen.getByText(/Unconfirmed: the model inferred this/)).toBeTruthy();
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[]; expect(boxes.map((b) => b.checked)).toEqual([true, false]);
    fireEvent.change(screen.getByDisplayValue('Finish API integration'), { target: { value: 'Complete API integration' } });
    fireEvent.click(screen.getByText('Save selected to board')); await screen.findByText(/1 task saved/);
    expect((store.mm_tasks as any[])).toHaveLength(1); expect((store.mm_tasks as any[])[0]).toMatchObject({ title: 'Complete API integration', assignee: 'Rahul', status: 'todo', timestamp: '00:42' });
  });
  it('empty transcript disables extraction and says why; provider errors are shown with Retry', async () => {
    const { default: Tools } = await import('../src/sidepanel/components/Tools');
    const { AiError } = await import('../src/services/ai') as any; const ai = await import('../src/services/ai') as any;
    render(<Tools open onClose={() => {}} transcriptText="" ocrText="" />); fireEvent.click(screen.getByRole('tab', { name: 'Action items' }));
    expect((screen.getByText('Extract action items') as HTMLButtonElement).disabled).toBe(true); cleanup();
    ai.runTask.mockRejectedValueOnce(new AiError('NVIDIA rate limit or quota reached (429).', 'rate_limit'));
    render(<Tools open onClose={() => {}} transcriptText="x" ocrText="" />); fireEvent.click(screen.getByText('Summarize meeting')); await screen.findByText(/rate limit or quota/); expect(screen.getByText('Retry')).toBeTruthy();
  });
  it('Task board: manual add, status change persists, delete asks for confirmation', async () => {
    const { default: Tools } = await import('../src/sidepanel/components/Tools');
    render(<Tools open onClose={() => {}} transcriptText="" ocrText="" />); fireEvent.click(screen.getByRole('tab', { name: 'Task board' }));
    fireEvent.change(await screen.findByLabelText('New task title'), { target: { value: 'Write report' } }); fireEvent.click(screen.getByText('Add'));
    await waitFor(() => expect((store.mm_tasks as any[])?.[0]?.title).toBe('Write report'));
    fireEvent.click(screen.getByRole('button', { name: /Status of Write report/ })); fireEvent.click(screen.getByRole('option', { name: /Blocked/ })); await waitFor(() => expect((store.mm_tasks as any[])[0].status).toBe('blocked'));
    fireEvent.click(screen.getByText('Delete')); expect(confirm).toHaveBeenCalled(); await waitFor(() => expect(store.mm_tasks).toEqual([]));
  });
});
