import { useEffect, useRef, useState } from 'react';
import type { ChatMsg } from '../../types';
import { AiError, askPastMeetings, streamChat } from '../../services/ai';
import { getPageText } from '../../services/tabtext';
import { activeModel, type AiSettings } from '../../services/settings';
import type { MeetingSession } from '../../services/meetings';
import {
  citationLabel, citationsOf, detectQuestionLang, formatExcerpts, notFoundMessage,
  searchMeetings, type Citation,
} from '../../services/rag';

type Ctx = 'none' | 'transcript' | 'ocr' | 'page';
type Mode = 'this' | 'past';
type Msg = ChatMsg & { citations?: Citation[] };
interface Props {
  open: boolean; transcriptText: string; ocrText: string; settings: AiSettings | null;
  sessions: MeetingSession[];
  onBusy: (b: boolean) => void; onClose: () => void; onSettings: () => void;
  onOpenCitation: (meetingId: string, segmentId?: string) => void;
}

const EXAMPLES = [
  'Pichli meeting me budget kitna decide hua tha?',
  'Budget aur launch par kya decide hua tha?',
  'मेरी पिछली मीटिंग में क्या तय हुआ था?',
];

export default function Chat({ open, transcriptText, ocrText, settings, sessions = [], onBusy, onClose, onSettings, onOpenCitation }: Props) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [ctx, setCtx] = useState<Ctx>('none');
  const [mode, setMode] = useState<Mode>('this');
  const abort = useRef<AbortController | null>(null);
  const gen = useRef(0); // bumped on Clear so a late reply cannot resurrect cleared messages
  const end = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const avail = { transcript: transcriptText.trim().length > 0, ocr: ocrText.trim().length > 0 };

  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs]);
  useEffect(() => { if (open) setTimeout(() => inputRef.current?.focus(), 200); }, [open]);
  useEffect(() => () => abort.current?.abort(), []);
  // a context that disappears (e.g. transcript cleared) must not stay selected
  useEffect(() => { if ((ctx === 'transcript' && !avail.transcript) || (ctx === 'ocr' && !avail.ocr)) setCtx('none'); }, [ctx, avail.transcript, avail.ocr]);

  async function sendThisMeeting(t: string, next: Msg[], myGen: number) {
    let acc = '';
    let context: string | null = null;
    if (ctx === 'transcript') context = transcriptText;
    else if (ctx === 'ocr') context = ocrText;
    else if (ctx === 'page') { const p = await getPageText(); context = `Page title: ${p.title}\n\n${p.text}`; }
    await streamChat(next.slice(0, -1), context, (d) => { acc += d; if (gen.current === myGen) setMsgs((m) => [...m.slice(0, -1), { role: 'assistant', content: acc }]); }, abort.current!.signal);
    if (!acc.trim() && gen.current === myGen) setMsgs((m) => [...m.slice(0, -1), { role: 'assistant', content: 'The model returned an empty reply.', error: true }]);
    return acc;
  }

  /** Past-meetings mode: search saved meetings here on the PC, send only the matching excerpts. */
  async function sendPastMeetings(t: string, myGen: number) {
    const lang = detectQuestionLang(t);
    const hits = searchMeetings(sessions, t);
    if (!hits.length) {
      // No excerpt matched: say so ourselves — the model never gets a chance to invent.
      if (gen.current === myGen) setMsgs((m) => [...m.slice(0, -1), { role: 'assistant', content: notFoundMessage(lang) }]);
      return notFoundMessage(lang);
    }
    const { text, warning } = await askPastMeetings(t, formatExcerpts(hits), lang, abort.current!.signal);
    const content = warning ? `${text}\n\n⚠ ${warning}` : text;
    if (gen.current === myGen) {
      setMsgs((m) => [...m.slice(0, -1), { role: 'assistant', content, citations: citationsOf(hits) }]);
    }
    return content;
  }

  async function send(text: string, history: Msg[] = msgs) {
    const t = text.trim(); if (!t || busy) return;
    const next: Msg[] = [...history, { role: 'user', content: t }, { role: 'assistant', content: '' }];
    setMsgs(next); setInput(''); setBusy(true); onBusy(true);
    abort.current = new AbortController(); const myGen = gen.current;
    let acc = '';
    try {
      acc = mode === 'past' ? await sendPastMeetings(t, myGen) : await sendThisMeeting(t, next, myGen);
    } catch (e) {
      const cancelled = e instanceof AiError && e.code === 'cancelled';
      const msg = e instanceof AiError ? e.message : (e as Error).message;
      if (gen.current === myGen) setMsgs((m) => cancelled && acc ? [...m.slice(0, -1), { role: 'assistant', content: acc + '\n\n(stopped)' }] : cancelled ? m.slice(0, -2) : [...m.slice(0, -1), { role: 'assistant', content: acc ? acc + '\n\n⚠ ' + msg : msg, error: true }]);
      if (cancelled && !acc) setInput(t);
    } finally { setBusy(false); onBusy(false); }
  }
  function retry() {
    const idx = msgs.map((m) => m.role).lastIndexOf('user'); if (idx < 0) return;
    send(msgs[idx].content, msgs.slice(0, idx));
  }
  const badge = settings ? `${settings.provider === 'nvidia' ? 'NVIDIA' : 'Ollama'} · ${activeModel(settings)}` : '…';
  const pastEmpty = mode === 'past' && sessions.length === 0;

  return (
    <section className={`chat ${open ? 'open' : ''}`} aria-label="Ask AI chat" aria-hidden={!open} {...(open ? {} : { inert: '' as unknown as boolean })}>
      <header className="chat-head">
        <strong>Ask AI</strong>
        <div className="row">
          <button className="chip" onClick={onSettings} title="Change provider / model" aria-label={`Active provider ${badge}. Open AI Settings`}>{badge}</button>
          <button className="link" onClick={() => { gen.current++; abort.current?.abort(); setMsgs([]); }} disabled={!msgs.length}>Clear</button>
          <button className="icon-btn sm" onClick={onClose} aria-label="Close chat">✕</button>
        </div>
      </header>
      <div className="mode-toggle" role="radiogroup" aria-label="Ask about this meeting or all past meetings">
        <button role="radio" aria-checked={mode === 'this'} className={mode === 'this' ? 'on' : ''} onClick={() => setMode('this')}>This meeting</button>
        <button role="radio" aria-checked={mode === 'past'} className={mode === 'past' ? 'on' : ''} onClick={() => setMode('past')}>
          🗂 All past meetings{sessions.length ? ` (${sessions.length})` : ''}
        </button>
      </div>
      {mode === 'this' ? (
        <div className="ctx-row" role="radiogroup" aria-label="Context to send with your question">
          {([['none', 'No context'], ['transcript', 'Transcript'], ['ocr', 'OCR text'], ['page', 'This page']] as [Ctx, string][]).map(([k, label]) => {
            const dis = (k === 'transcript' && !avail.transcript) || (k === 'ocr' && !avail.ocr);
            return <button key={k} role="radio" aria-checked={ctx === k} className={`chip ${ctx === k ? 'on' : ''}`} disabled={dis} onClick={() => setCtx(k)}
              title={dis ? 'Nothing captured yet' : k === 'page' ? 'Reads the visible text of the current tab when you send' : undefined}>{label}</button>;
          })}
        </div>
      ) : (
        <p className="hint past-hint">🔒 Saved meetings stay on this computer. Only the lines matching your question are sent to the AI.</p>
      )}
      <div className="msgs" aria-live="polite">
        {!msgs.length && mode === 'this' && <p className="empty">Ask anything. Choose a context above to ask about your transcript, OCR text or the current page.</p>}
        {!msgs.length && mode === 'past' && (pastEmpty ? (
          <div className="empty-state">
            <div className="empty-orb" aria-hidden>🗂</div>
            <p><b>Pehle ek meeting save karo</b></p>
            <p className="hint">Record a meeting and press <b>Save</b> (it also saves itself when recording stops). Then ask anything here — MeetMind will search all your saved meetings and answer with the exact line it came from.</p>
          </div>
        ) : (
          <div className="past-examples">
            <p className="empty">Apni purani meetings se kuch bhi pucho. Jawab ke saath wo line bhi milegi jahan se jawab aaya.</p>
            <div className="ctx-row">
              {EXAMPLES.map((q) => <button key={q} className="chip example-chip" onClick={() => send(q)}>{q}</button>)}
            </div>
          </div>
        ))}
        {msgs.map((m, i) => (
          <div key={i} className="msg-wrap">
            <div className={`bubble ${m.role} ${m.error ? 'err' : ''}`}>
              {m.content || <span className="dots" aria-label="Thinking"><i /><i /><i /></span>}
              {m.error && i === msgs.length - 1 && <button className="link" onClick={retry}>Retry</button>}
              {m.error && /AI Settings|API key|provider/i.test(m.content) && <button className="link" onClick={onSettings}>AI Settings</button>}
            </div>
            {m.citations && m.citations.length > 0 && (
              <div className="citations" aria-label="Sources">
                {m.citations.map((c, j) => (
                  <button key={j} className="citation" onClick={() => onOpenCitation(c.meetingId, c.segmentId)}
                    title="Open this meeting at this line">
                    <span className="citation-head">[{j + 1}] 📌 {citationLabel(c)}</span>
                    <span className="citation-quote">“{c.quote}”</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
        <div ref={end} />
      </div>
      <div className="composer">
        <textarea ref={inputRef} rows={1} value={input}
          placeholder={mode === 'past' ? 'Purani meetings se pucho…' : 'Message MeetMind AI…'}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(input); } else if (e.key === 'Escape') onClose(); }} />
        {busy
          ? <button className="send" onClick={() => abort.current?.abort()} aria-label="Stop">■</button>
          : <button className="send" onClick={() => send(input)} disabled={!input.trim()} aria-label="Send">➤</button>}
      </div>
    </section>
  );
}
