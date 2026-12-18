import { useEffect, useRef, useState } from 'react';
import { AiError, runTask, type ActionItem, type LearnPack } from '../../services/ai';
import GlassSelect from './GlassSelect';
import { STATUSES, isDuplicate, loadTasks, newTaskId, saveTasks, type Task, type TaskStatus } from '../../services/tasks';

interface Props { open: boolean; onClose: () => void; transcriptText: string; ocrText: string; autoSummaryNonce?: number; onSummary?: (text: string) => void }
type Tab = 'summary' | 'actions' | 'board' | 'learn' | 'notes' | 'email' | 'ocr';
const TABS: { id: Tab; label: string }[] = [
  { id: 'summary', label: 'Summary' }, { id: 'actions', label: 'Action items' }, { id: 'board', label: 'Task board' },
  { id: 'learn', label: 'Learn' }, { id: 'notes', label: 'Video notes' }, { id: 'email', label: '✉ Follow-up email' }, { id: 'ocr', label: 'OCR explain' },
];
const msg = (e: unknown) => (e instanceof AiError ? e.message : (e as Error).message);

/** Shared "run an AI job" hook: loading, error, cancel. Never shows results unless the provider actually returned them. */
function useJob<T>() {
  const [data, setData] = useState<T | null>(null); const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null);
  const ctrl = useRef<AbortController | null>(null);
  useEffect(() => () => ctrl.current?.abort(), []);
  async function run(fn: (s: AbortSignal) => Promise<T>) {
    ctrl.current?.abort(); ctrl.current = new AbortController(); setBusy(true); setError(null);
    try { setData(await fn(ctrl.current.signal)); } catch (e) { if (!(e instanceof AiError && e.code === 'cancelled')) setError(msg(e)); } finally { setBusy(false); }
  }
  return { data, busy, error, run, cancel: () => ctrl.current?.abort(), clear: () => setData(null) };
}
function JobBar({ busy, error, onRun, onCancel, label, disabled, hint }: { busy: boolean; error: string | null; onRun: () => void; onCancel: () => void; label: string; disabled?: boolean; hint?: string }) {
  return <>
    <div className="controls">
      {busy ? <button className="ghost" onClick={onCancel}>Cancel</button> : <button className="primary" onClick={onRun} disabled={disabled}>{label}</button>}
      {busy && <span className="dots" aria-label="Working"><i /><i /><i /></span>}
    </div>
    {hint && !busy && <p className="hint">{hint}</p>}
    {error && <div className="alert" role="alert">{error}<button className="link" onClick={onRun}>Retry</button></div>}
  </>;
}

function TextTool({ task, text, label, empty, autoNonce = 0, onDone }: { task: 'summary' | 'notes' | 'email'; text: string; label: string; empty: string; autoNonce?: number; onDone?: (text: string) => void }) {
  const j = useJob<{ text: string; provider: string; model: string; inputTruncated?: boolean }>();
  const [copied, setCopied] = useState(false);
  const lastAuto = useRef(0);
  // Auto-summary: App bumps autoNonce when recording stops with the toggle on.
  useEffect(() => {
    if (autoNonce && autoNonce !== lastAuto.current && text.trim()) { lastAuto.current = autoNonce; void j.run((s) => runTask(task, text, s)); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoNonce]);
  useEffect(() => { if (j.data?.text) onDone?.(j.data.text); }, [j.data, onDone]);
  return <div className="tool">
    <JobBar busy={j.busy} error={j.error} onRun={() => j.run((s) => runTask(task, text, s))} onCancel={j.cancel} label={label} disabled={!text.trim()} hint={text.trim() ? undefined : empty} />
    {j.busy && <div className="skeleton" aria-hidden><i /><i /><i /></div>}
    {j.data && <article className="result"><div className="pre">{j.data.text}</div>
      <p className="hint">{j.data.provider} · {j.data.model}{j.data.inputTruncated ? ' · only the last part of a long transcript was used' : ''}</p>
      <button className="link" onClick={() => { navigator.clipboard.writeText(j.data!.text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1800); }).catch(() => {}); }}>{copied ? '✓ Copied' : 'Copy'}</button></article>}
  </div>;
}

interface Draft extends ActionItem { _id: number; pick: boolean }
function Actions({ text }: { text: string }) {
  const j = useJob<{ items: ActionItem[]; dropped: number; provider: string; model: string }>();
  const [drafts, setDrafts] = useState<Draft[]>([]); const [saved, setSaved] = useState('');
  useEffect(() => { setDrafts((j.data?.items ?? []).map((it, i) => ({ ...it, _id: i, pick: it.kind === 'explicit' }))); setSaved(''); }, [j.data]);
  const upd = (id: number, p: Partial<Draft>) => setDrafts((d) => d.map((x) => (x._id === id ? { ...x, ...p } : x)));
  async function save() {
    const cur = await loadTasks(); const add: Task[] = []; let dup = 0;
    for (const d of drafts.filter((x) => x.pick && x.title.trim())) {
      const t: Task = { id: newTaskId(), title: d.title.trim(), assignee: (d.assignee ?? '').trim(), deadline: (d.deadline ?? '').trim(), priority: d.priority ?? '', status: 'todo', timestamp: d.timestamp ?? '', quote: d.quote ?? '', kind: d.kind, createdAt: Date.now() };
      if (isDuplicate([...cur, ...add], t)) dup++; else add.push(t);
    }
    await saveTasks([...cur, ...add]); setSaved(`${add.length} task${add.length === 1 ? '' : 's'} saved to the Task board${dup ? ` (${dup} duplicate skipped)` : ''}.`);
    setDrafts((d) => d.filter((x) => !x.pick));
  }
  return <div className="tool">
    <JobBar busy={j.busy} error={j.error} onRun={() => j.run((s) => runTask('actions', text, s))} onCancel={j.cancel} label="Extract action items" disabled={!text.trim()} hint={text.trim() ? 'Nothing is saved until you review and confirm.' : 'Record or capture a transcript first.'} />
    {j.data && !j.data.items.length && <p className="empty">No action items found in this transcript.</p>}
    {drafts.map((d) => (
      <div key={d._id} className={`task-draft ${d.kind}`}>
        <label className="row"><input type="checkbox" checked={d.pick} onChange={(e) => upd(d._id, { pick: e.target.checked })} />
          <input className="grow" aria-label="Task title" value={d.title} onChange={(e) => upd(d._id, { title: e.target.value })} /></label>
        <div className="grid2">
          <input placeholder="Assignee (unassigned)" aria-label="Assignee" value={d.assignee ?? ''} onChange={(e) => upd(d._id, { assignee: e.target.value })} />
          <input placeholder="Deadline (none stated)" aria-label="Deadline" value={d.deadline ?? ''} onChange={(e) => upd(d._id, { deadline: e.target.value })} />
          <GlassSelect ariaLabel="Priority" value={d.priority ?? ''} onChange={(v) => upd(d._id, { priority: (v || null) as Draft['priority'] })}
            options={[{ value: '', label: 'Priority: not stated' }, { value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }]} />
          <span className="lbl">{d.timestamp ? `at [${d.timestamp}]` : 'no timestamp'}</span>
        </div>
        {d.quote && <p className="quote">“{d.quote}”</p>}
        {d.kind === 'inferred' && <p className="warn">Unconfirmed: the model inferred this. Check it before saving.</p>}
      </div>
    ))}
    {drafts.length > 0 && <div className="controls"><button className="primary" onClick={save} disabled={!drafts.some((d) => d.pick)}>Save selected to board</button>
      <button className="ghost" onClick={() => { const list = drafts.map((d) => `- [ ] ${d.title}${d.assignee ? ` — ${d.assignee}` : ''}${d.deadline ? ` (by ${d.deadline})` : ''}`).join('\n'); navigator.clipboard.writeText(list).catch(() => {}); }}>Copy list</button></div>}
    {saved && <div className="note ok" role="status">{saved}</div>}
    {j.data && <p className="hint">{j.data.provider} · {j.data.model}{j.data.dropped ? ` · ${j.data.dropped} unusable item(s) ignored` : ''}</p>}
  </div>;
}

function Board() {
  const [tasks, setTasks] = useState<Task[] | null>(null); const [title, setTitle] = useState('');
  useEffect(() => { loadTasks().then(setTasks); }, []);
  if (!tasks) return <p className="empty">Loading…</p>;
  const commit = (n: Task[]) => { setTasks(n); void saveTasks(n); };
  const add = () => { if (!title.trim()) return; commit([...tasks, { id: newTaskId(), title: title.trim(), assignee: '', deadline: '', priority: '', status: 'todo', timestamp: '', quote: '', kind: 'manual', createdAt: Date.now() }]); setTitle(''); };
  return <div className="tool">
    <div className="row"><input className="grow" placeholder="Add a task manually…" aria-label="New task title" value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} /><button className="ghost sm" onClick={add} disabled={!title.trim()}>Add</button></div>
    {!tasks.length && <p className="empty">No tasks yet. Extract action items from a transcript, or add one above.</p>}
    {STATUSES.map((col) => {
      const list = tasks.filter((t) => t.status === col.id);
      return <section key={col.id} className="col" aria-label={col.label}><h4>{col.label} <span className="lbl">{list.length}</span></h4>
        {list.map((t) => (
          <div key={t.id} className="card">
            <label className="row"><input type="checkbox" aria-label={`Mark done: ${t.title}`} checked={t.status === 'done'}
              onChange={(e) => commit(tasks.map((x) => (x.id === t.id ? { ...x, status: e.target.checked ? 'done' : 'todo' } : x)))} />
            <input className={`grow plain ${t.status === 'done' ? 'done-title' : ''}`} aria-label="Task title" value={t.title} onChange={(e) => commit(tasks.map((x) => (x.id === t.id ? { ...x, title: e.target.value } : x)))} /></label>
            <div className="lbl">{t.assignee || 'Unassigned'} · {t.deadline || 'No deadline'}{t.priority ? ` · ${t.priority}` : ''}{t.timestamp ? ` · [${t.timestamp}]` : ''}{t.kind === 'inferred' ? ' · unconfirmed' : ''}</div>
            <div className="row">
              <GlassSelect ariaLabel={`Status of ${t.title}`} value={t.status} onChange={(v) => commit(tasks.map((x) => (x.id === t.id ? { ...x, status: v as TaskStatus } : x)))}
                options={STATUSES.map((s) => ({ value: s.id, label: s.label }))} />
              <button className="link danger" onClick={() => { if (confirm(`Delete “${t.title}”?`)) commit(tasks.filter((x) => x.id !== t.id)); }}>Delete</button>
            </div>
          </div>))}
      </section>;
    })}
  </div>;
}

function Learn({ text }: { text: string }) {
  const j = useJob<LearnPack & { provider: string; model: string }>();
  const [flip, setFlip] = useState<Record<number, boolean>>({}); const [pick, setPick] = useState<Record<number, number>>({});
  useEffect(() => { setFlip({}); setPick({}); }, [j.data]);
  return <div className="tool">
    <JobBar busy={j.busy} error={j.error} onRun={() => j.run((s) => runTask('learn', text, s))} onCancel={j.cancel} label="Generate notes, flashcards & quiz" disabled={!text.trim()} hint={text.trim() ? undefined : 'Record or capture a transcript first.'} />
    {j.data && <article className="result">
      {j.data.notes.length > 0 && <><h4>Notes</h4><ul>{j.data.notes.map((n, i) => <li key={i}>{n}</li>)}</ul></>}
      {j.data.flashcards.length > 0 && <><h4>Flashcards</h4>{j.data.flashcards.map((f, i) => <button key={i} className="flash" onClick={() => setFlip({ ...flip, [i]: !flip[i] })} aria-pressed={!!flip[i]}>{flip[i] ? f.a : f.q}</button>)}</>}
      {j.data.quiz.length > 0 && <><h4>Quiz</h4>{j.data.quiz.map((q, i) => <div key={i} className="quiz"><p><b>{i + 1}. {q.q}</b></p>
        {q.options.map((o, k) => <button key={k} className={`opt ${pick[i] === undefined ? '' : k === q.answer ? 'right' : pick[i] === k ? 'wrong' : ''}`} disabled={pick[i] !== undefined} onClick={() => setPick({ ...pick, [i]: k })}>{o}</button>)}</div>)}</>}
      {!j.data.notes.length && !j.data.flashcards.length && !j.data.quiz.length && <p className="empty">The model did not produce any study material. Try again.</p>}
      <p className="hint">{j.data.provider} · {j.data.model}</p>
    </article>}
  </div>;
}

function OcrExplain({ text }: { text: string }) {
  const [mode, setMode] = useState('explain'); const [lang, setLang] = useState('English');
  const j = useJob<{ text: string; provider: string; model: string }>();
  return <div className="tool">
    <div className="row"><GlassSelect ariaLabel="What to do with the OCR text" value={mode} onChange={setMode}
        options={[{ value: 'explain', label: 'Explain' }, { value: 'summarize', label: 'Summarize' }, { value: 'translate', label: 'Translate' }]} />
      {mode === 'translate' && <GlassSelect ariaLabel="Translate to" value={lang} onChange={setLang}
        options={['English', 'Hindi', 'Hinglish (Roman script)', 'Spanish', 'French', 'German', 'Japanese', 'Korean', 'Arabic'].map((l) => ({ value: l, label: l }))} />}</div>
    <JobBar busy={j.busy} error={j.error} onRun={() => j.run((s) => runTask('ocr_explain', text, s, { mode, lang }))} onCancel={j.cancel} label="Run on OCR text" disabled={!text.trim()} hint={text.trim() ? `${text.length.toLocaleString()} characters of OCR / video text will be sent.` : 'Capture something with the OCR or Video text button first.'} />
    {j.data && <article className="result"><div className="pre">{j.data.text}</div><p className="hint">{j.data.provider} · {j.data.model}</p></article>}
  </div>;
}

export default function Tools({ open, onClose, transcriptText, ocrText, autoSummaryNonce = 0, onSummary }: Props) {
  const [tab, setTab] = useState<Tab>('summary');
  useEffect(() => { if (autoSummaryNonce) setTab('summary'); }, [autoSummaryNonce]);
  return (
    <aside className={`panel ${open ? 'open' : ''}`} aria-hidden={!open} aria-label="AI tools" {...(open ? {} : { inert: '' as unknown as boolean })}>
      <header className="chat-head"><strong>AI tools</strong><button className="icon-btn sm" onClick={onClose} aria-label="Close tools">✕</button></header>
      <div className="tabs" role="tablist">{TABS.map((t) => <button key={t.id} role="tab" aria-selected={tab === t.id} className={`chip ${tab === t.id ? 'on' : ''}`} onClick={() => setTab(t.id)}>{t.label}</button>)}</div>
      <div className="panel-body">
        {tab === 'summary' && <TextTool task="summary" text={transcriptText} label="Summarize meeting" empty="Record or capture a transcript first." autoNonce={autoSummaryNonce} onDone={onSummary} />}
        {tab === 'actions' && <Actions text={transcriptText} />}
        {tab === 'board' && <Board />}
        {tab === 'learn' && <Learn text={transcriptText} />}
        {tab === 'notes' && <TextTool task="notes" text={transcriptText} label="Make timestamped notes" empty="Record or capture a transcript first." />}
        {tab === 'email' && <TextTool task="email" text={transcriptText} label="Draft follow-up email" empty="Record or capture a transcript first." />}
        {tab === 'ocr' && <OcrExplain text={ocrText} />}
      </div>
    </aside>
  );
}
