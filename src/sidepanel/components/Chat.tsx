import { useEffect, useRef, useState } from 'react';
import type { ChatMsg } from '../../types';
import { AiError, streamChat } from '../../services/ai';
import { getPageText } from '../../services/tabtext';
import { activeModel, type AiSettings } from '../../services/settings';

type Ctx = 'none' | 'transcript' | 'ocr' | 'page';
interface Props { open: boolean; transcriptText: string; ocrText: string; settings: AiSettings | null; onBusy: (b: boolean) => void; onClose: () => void; onSettings: () => void }

export default function Chat({ open, transcriptText, ocrText, settings, onBusy, onClose, onSettings }: Props) {
  const [msgs, setMsgs] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [ctx, setCtx] = useState<Ctx>('none');
  const abort = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const avail = { transcript: transcriptText.trim().length > 0, ocr: ocrText.trim().length > 0 };

  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs]);
  useEffect(() => { if (open) setTimeout(() => inputRef.current?.focus(), 200); }, [open]);
  useEffect(() => () => abort.current?.abort(), []);
  // a context that disappears (e.g. transcript cleared) must not stay selected
  useEffect(() => { if ((ctx === 'transcript' && !avail.transcript) || (ctx === 'ocr' && !avail.ocr)) setCtx('none'); }, [ctx, avail.transcript, avail.ocr]);

  async function send(text: string, history: ChatMsg[] = msgs) {
    const t = text.trim(); if (!t || busy) return;
    const next: ChatMsg[] = [...history, { role: 'user', content: t }, { role: 'assistant', content: '' }];
    setMsgs(next); setInput(''); setBusy(true); onBusy(true);
    abort.current = new AbortController();
    let acc = '';
    try {
      let context: string | null = null;
      if (ctx === 'transcript') context = transcriptText;
      else if (ctx === 'ocr') context = ocrText;
      else if (ctx === 'page') { const p = await getPageText(); context = `Page title: ${p.title}\n\n${p.text}`; }
      await streamChat(next.slice(0, -1), context, (d) => { acc += d; setMsgs((m) => [...m.slice(0, -1), { role: 'assistant', content: acc }]); }, abort.current.signal);
      if (!acc.trim()) setMsgs((m) => [...m.slice(0, -1), { role: 'assistant', content: 'The model returned an empty reply.', error: true }]);
    } catch (e) {
      const cancelled = e instanceof AiError && e.code === 'cancelled';
      const msg = e instanceof AiError ? e.message : (e as Error).message;
      setMsgs((m) => cancelled && acc ? [...m.slice(0, -1), { role: 'assistant', content: acc + '\n\n(stopped)' }] : cancelled ? m.slice(0, -2) : [...m.slice(0, -1), { role: 'assistant', content: acc ? acc + '\n\n⚠ ' + msg : msg, error: true }]);
      if (cancelled && !acc) setInput(t);
    } finally { setBusy(false); onBusy(false); }
  }
  function retry() {
    const idx = msgs.map((m) => m.role).lastIndexOf('user'); if (idx < 0) return;
    send(msgs[idx].content, msgs.slice(0, idx));
  }
  const badge = settings ? `${settings.provider === 'nvidia' ? 'NVIDIA' : 'Ollama'} · ${activeModel(settings)}` : '…';

  return (
    <section className={`chat ${open ? 'open' : ''}`} aria-label="Ask AI chat" aria-hidden={!open} {...(open ? {} : { inert: '' as unknown as boolean })}>
      <header className="chat-head">
        <strong>Ask AI</strong>
        <div className="row">
          <button className="chip" onClick={onSettings} title="Change provider / model" aria-label={`Active provider ${badge}. Open AI Settings`}>{badge}</button>
          <button className="link" onClick={() => { abort.current?.abort(); setMsgs([]); }} disabled={!msgs.length}>Clear</button>
          <button className="icon-btn sm" onClick={onClose} aria-label="Close chat">✕</button>
        </div>
      </header>
      <div className="ctx-row" role="radiogroup" aria-label="Context to send with your question">
        {([['none', 'No context'], ['transcript', 'Transcript'], ['ocr', 'OCR text'], ['page', 'This page']] as [Ctx, string][]).map(([k, label]) => {
          const dis = (k === 'transcript' && !avail.transcript) || (k === 'ocr' && !avail.ocr);
          return <button key={k} role="radio" aria-checked={ctx === k} className={`chip ${ctx === k ? 'on' : ''}`} disabled={dis} onClick={() => setCtx(k)}
            title={dis ? 'Nothing captured yet' : k === 'page' ? 'Reads the visible text of the current tab when you send' : undefined}>{label}</button>;
        })}
      </div>
      <div className="msgs" aria-live="polite">
        {!msgs.length && <p className="empty">Ask anything. Choose a context above to ask about your transcript, OCR text or the current page.</p>}
        {msgs.map((m, i) => (
          <div key={i} className={`bubble ${m.role} ${m.error ? 'err' : ''}`}>
            {m.content || <span className="dots" aria-label="Thinking"><i /><i /><i /></span>}
            {m.error && i === msgs.length - 1 && <button className="link" onClick={retry}>Retry</button>}
            {m.error && /AI Settings|API key|provider/i.test(m.content) && <button className="link" onClick={onSettings}>AI Settings</button>}
          </div>
        ))}
        <div ref={end} />
      </div>
      <div className="composer">
        <textarea ref={inputRef} rows={1} value={input} placeholder="Message MeetMind AI…" onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(input); } else if (e.key === 'Escape') onClose(); }} />
        {busy
          ? <button className="send" onClick={() => abort.current?.abort()} aria-label="Stop">■</button>
          : <button className="send" onClick={() => send(input)} disabled={!input.trim()} aria-label="Send">➤</button>}
      </div>
    </section>
  );
}
