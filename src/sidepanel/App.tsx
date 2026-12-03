import { useCallback, useEffect, useRef, useState } from 'react';
import type { RecState, Segment } from '../types';
import {
  TabAudioRecorder, MicRecorder, LoopbackRecorder, SOURCE_LABELS, errorMessage,
  type AudioSource, type LoopbackSegment, type LoopbackStatus, type RecError, type StreamRecorder,
} from '../services/recording';
import { AiError, transcribeChunk, ocrRegion } from '../services/ai';
import { translateSegments } from '../services/translate';
import { loadAiSettings, activeModel, type AiSettings } from '../services/settings';
import { captureAreaText, captureVideoText } from '../services/tabtext';
import { fmtTime, loadSegments, loadSource, loadTranslations, mergeSegments, saveSegments, saveSource, saveTranslations, transcriptToText, type TranslationMap } from '../services/storage';
import Chat from './components/Chat';
import Settings from './components/Settings';
import Tools from './components/Tools';

type AnyRecorder = StreamRecorder | LoopbackRecorder;
const SOURCE_ICON: Record<AudioSource, string> = { tab: '🖥️', system: '🔊', mic: '🎤' };

function saveBlob(blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = `meetmind-${new Date().toISOString().replace(/[:.]/g, '-')}.webm`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// Whisper language codes supported by faster-whisper
const WHISPER_LANGS = [
  { code: '', label: 'Auto-detect' },
  { code: 'en', label: 'English' },
  { code: 'hi', label: 'Hindi (हिन्दी)' },
  { code: 'zh', label: 'Chinese' },
  { code: 'fr', label: 'French' },
  { code: 'de', label: 'German' },
  { code: 'es', label: 'Spanish' },
  { code: 'ja', label: 'Japanese' },
  { code: 'ko', label: 'Korean' },
  { code: 'pt', label: 'Portuguese' },
  { code: 'ru', label: 'Russian' },
  { code: 'ar', label: 'Arabic' },
];

const TRANSLATE_TARGETS = [
  { code: '', label: 'No translation' },
  ...['English', 'Hindi', 'Hinglish (Roman script)', 'Spanish', 'French', 'German', 'Japanese', 'Korean', 'Arabic', 'Portuguese', 'Russian', 'Chinese'].map((c) => ({ code: c, label: '→ ' + (c.startsWith('Hinglish') ? 'Hinglish' : c) })),
];
const SOURCE_NAMES = ['English', 'Hindi', 'Hinglish', 'Spanish', 'French', 'German', 'Japanese', 'Korean', 'Arabic', 'Portuguese', 'Russian', 'Chinese'];

export default function App() {
  const [state, setState] = useState<RecState>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [segs, setSegs] = useState<Segment[]>([]);
  const [open, setOpen] = useState(true);
  const [chat, setChat] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [pending, setPending] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [bars, setBars] = useState<number[]>(Array(24).fill(0.08));
  const [audioSource, setAudioSource] = useState<AudioSource>('tab');
  const [tabTitle, setTabTitle] = useState('');
  const [lbStatus, setLbStatus] = useState<LoopbackStatus | null>(null);
  const [lbDevice, setLbDevice] = useState(''); // '' = default output device
  const [lbWarning, setLbWarning] = useState<string | null>(null);
  const [videoBusy, setVideoBusy] = useState(false);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [areaBusy, setAreaBusy] = useState(false);
  const [transcribeLang, setTranscribeLang] = useState(''); // '' = auto-detect
  const [translateTarget, setTranslateTarget] = useState(''); // '' = no translation
  const [translateBusy, setTranslateBusy] = useState(false);
  const [showLangPanel, setShowLangPanel] = useState(false);
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [translations, setTranslations] = useState<TranslationMap>({});
  const [trSource, setTrSource] = useState(''); // '' = let the model detect
  const [trView, setTrView] = useState<'original' | 'both' | 'translated'>('both');
  const [trProgress, setTrProgress] = useState<{ done: number; total: number } | null>(null);
  const [trFailed, setTrFailed] = useState<string[]>([]);
  const trCtrl = useRef<AbortController | null>(null);
  const rec = useRef<AnyRecorder | null>(null);
  const segRef = useRef<Segment[]>([]);
  const queue = useRef<Promise<void>>(Promise.resolve());

  segRef.current = segs;
  useEffect(() => { loadSegments().then(setSegs); loadSource().then(setAudioSource); loadAiSettings().then(setSettings); loadTranslations().then(setTranslations); }, []);
  useEffect(() => () => trCtrl.current?.abort(), []);

  const refreshLoopback = useCallback(() => { setLbStatus(null); LoopbackRecorder.status().then(setLbStatus); }, []);
  useEffect(() => { if (audioSource === 'system' && state === 'idle') refreshLoopback(); }, [audioSource, state, refreshLoopback]);
  const changeSource = (v: AudioSource) => { setAudioSource(v); void saveSource(v); setError(null); };

  /** Next timestamp for text that is not tied to an audio chunk (video text, OCR). */
  const nextStartMs = () => rec.current ? rec.current.elapsed() : (segRef.current.at(-1)?.startMs ?? 0);

  const flash = (m: string) => { setToast(m); setTimeout(() => setToast(null), 1800); };

  const onChunk = useCallback((blob: Blob, startMs: number) => {
    setPending((p) => p + 1);
    queue.current = queue.current.then(async () => {
      try {
        const { text, detectedLang } = await transcribeChunk(blob, transcribeLang || undefined);
        if (text) {
          const langNote = (!transcribeLang && detectedLang) ? ` [${detectedLang}]` : '';
          const next = mergeSegments(segRef.current, [{ id: `seg-${Math.round(startMs)}-${Date.now()}`, startMs, text: text + langNote }]);
          setSegs(next); await saveSegments(next);
        }
        setError((e) => (e && e.startsWith('Transcription') ? null : e));
      } catch (e) {
        setError('Transcription: ' + (e instanceof AiError ? e.message : (e as Error).message));
      } finally { setPending((p) => p - 1); }
    });
  }, [transcribeLang]);

  /** Text already transcribed by the sidecar (Computer Audio). Ids are stable, so re-polls never duplicate. */
  const onSegments = useCallback((incoming: LoopbackSegment[]) => {
    const next = mergeSegments(segRef.current, incoming.map((g) => ({ id: g.id, startMs: g.startMs, text: g.text + (g.language ? ` [${g.language}]` : '') })));
    segRef.current = next; setSegs(next); void saveSegments(next);
  }, []);

  /** A recorder died on its own (tab closed, output device changed, server lost …): show why and reset. */
  const onRecError = useCallback((e: RecError, partial?: Blob | null) => {
    rec.current = null; setState('idle'); setLbWarning(null); setError(e.message);
    if (partial) { saveBlob(partial); flash('Recording stopped — partial audio saved to Downloads'); }
  }, []);

  // timer + waveform (only runs while recording)
  useEffect(() => {
    if (state !== 'recording') { if (state === 'idle') setBars(Array(24).fill(0.08)); return; }
    let raf = 0; let last = 0;
    const tick = (t: number) => {
      if (t - last > 70 && rec.current) {
        last = t; setElapsed(rec.current.elapsed());
        const l = rec.current.level();
        setBars((b) => [...b.slice(1), Math.max(0.08, Math.min(1, l * 2.4))]);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [state]);

  useEffect(() => () => { rec.current?.stop(); }, []);

  async function start() {
    setError(null);
    // Each source is explicit. There is NO automatic fallback: a failure is reported, never swapped for the microphone.
    try {
      let r: AnyRecorder;
      if (audioSource === 'tab') {
        const t = new TabAudioRecorder(onChunk, onRecError); await t.start(); setTabTitle(t.tabTitle); r = t;
      } else if (audioSource === 'system') {
        const l = new LoopbackRecorder(onSegments, onRecError, { device: lbDevice || undefined, language: transcribeLang || undefined, onWarning: setLbWarning });
        await l.start(); r = l;
      } else {
        const m = new MicRecorder(onChunk, onRecError); await m.start(); r = m;
      }
      rec.current = r; setElapsed(0); setState('recording');
    } catch (e) { setError(errorMessage(e)); }
  }
  const pause = () => { rec.current?.pause(); setState('paused'); };
  const resume = () => { rec.current?.resume(); setState('recording'); };
  async function stop() {
    const blob = await rec.current?.stop(); rec.current = null; setState('idle'); setLbWarning(null);
    if (blob) { saveBlob(blob); flash('Recording saved to Downloads'); }
  }
  async function copy() { await navigator.clipboard.writeText(transcriptToText(segs)); flash('Transcript copied'); }
  function download() {
    const url = URL.createObjectURL(new Blob([transcriptToText(segs)], { type: 'text/plain' }));
    const a = document.createElement('a'); a.href = url; a.download = 'meetmind-transcript.txt'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  async function clear() { if (confirm('Clear the whole transcript? This cannot be undone.')) { setSegs([]); await saveSegments([]); } }

  async function runOcr() {
    setOcrBusy(true); setError(null);
    try {
      // OCR language: use hin+eng if transcription language is Hindi, else eng
      const ocrLang = transcribeLang === 'hi' ? 'hin+eng' : 'eng';
      const text = await ocrRegion(undefined, ocrLang);
      if (text) {
        const startMs = nextStartMs();
        const next = mergeSegments(segRef.current, [{ id: `ocr-${Date.now()}`, startMs, text: `[OCR] ${text}` }]);
        setSegs(next); await saveSegments(next);
        flash('OCR text captured');
      } else {
        flash('OCR: no text found');
      }
    } catch (e) {
      setError('OCR: ' + (e instanceof AiError ? e.message : (e as Error).message));
    } finally { setOcrBusy(false); }
  }

  /** Separate from audio: screenshot of the active tab -> OCR -> transcript. Reads on-screen text only. */
  async function runVideoText() {
    setVideoBusy(true); setError(null);
    try {
      const text = await captureVideoText(transcribeLang === 'hi' ? 'hin+eng' : 'eng');
      if (text) {
        const next = mergeSegments(segRef.current, [{ id: `vtext-${Date.now()}`, startMs: nextStartMs(), text: `[Video text] ${text}` }]);
        setSegs(next); await saveSegments(next); flash('Video text captured');
      } else flash('No readable text on screen');
    } catch (e) {
      setError('Video text: ' + (e instanceof AiError ? e.message : errorMessage(e)));
    } finally { setVideoBusy(false); }
  }

  /** Drag a rectangle on the active tab -> crop -> OCR. Cancelling (Esc / tiny box) adds nothing. */
  async function runAreaOcr() {
    setAreaBusy(true); setError(null);
    try {
      flash('Drag over the text on the page (Esc to cancel)');
      const text = await captureAreaText(transcribeLang === 'hi' ? 'hin+eng' : 'eng');
      if (text === null) { flash('Selection cancelled'); return; }
      if (text) {
        const next = mergeSegments(segRef.current, [{ id: `ocr-${Date.now()}`, startMs: nextStartMs(), text: `[OCR] ${text}` }]);
        setSegs(next); await saveSegments(next); flash('Selected area captured');
      } else flash('No readable text in that area');
    } catch (e) {
      setError('Select area: ' + (e instanceof AiError ? e.message : errorMessage(e)));
    } finally { setAreaBusy(false); }
  }

  /** Translation is separate from the transcript: originals/ids/timestamps stay untouched; results live in their own map. */
  async function runTranslate(onlyIds?: string[]) {
    if (!translateTarget || !segs.length) return;
    const target = translateTarget;
    const list = onlyIds ? segs.filter((x) => onlyIds.includes(x.id)) : segs.filter((x) => !(translations[target]?.[x.id]));
    if (!list.length) { flash('Everything is already translated'); return; }
    setTranslateBusy(true); setError(null); setTrFailed([]); setTrProgress({ done: 0, total: list.length });
    trCtrl.current = new AbortController();
    const r = await translateSegments(list, target, { source: trSource || undefined, signal: trCtrl.current.signal, onProgress: (done, total) => setTrProgress({ done, total }) });
    const merged: TranslationMap = { ...translations, [target]: { ...(translations[target] ?? {}), ...r.translations } };
    setTranslations(merged); await saveTranslations(merged);
    setTrFailed(r.failed); setTranslateBusy(false); setTrProgress(null);
    if (r.cancelled) flash(`Translation stopped — ${Object.keys(r.translations).length} segment(s) kept`);
    else if (r.error && !Object.keys(r.translations).length) setError('Translation: ' + r.error);
    else if (r.failed.length) setError(`Translation: ${r.failed.length} segment(s) could not be translated${r.error ? ' — ' + r.error : ''}. You can retry just those.`);
    else flash('Translation complete');
  }
  const cancelTranslate = () => trCtrl.current?.abort();
  const ocrText = segs.filter((x) => /^\[(OCR|Video text)\]/.test(x.text)).map((x) => x.text.replace(/^\[(OCR|Video text)\]\s*/, '')).join('\n\n');
  const tr = translations[translateTarget] ?? {};

  const rc = state === 'recording';
  const sourceLabel = SOURCE_LABELS[audioSource] + (audioSource === 'tab' && tabTitle && state !== 'idle' ? ` — ${tabTitle.slice(0, 40)}` : '');
  const selectedLangLabel = WHISPER_LANGS.find(l => l.code === transcribeLang)?.label ?? 'Auto-detect';
  return (
    <div className="app">
      <header className="rec-head">
        <div className="status"><span className={`dot ${rc ? 'live' : state === 'paused' ? 'paused' : ''}`} />
          <span className="time">{fmtTime(elapsed)}</span>
          <span className="lbl">{rc ? 'Recording' : state === 'paused' ? 'Paused' : 'Ready'}</span></div>
        <div className="wave" aria-hidden>{bars.map((b, i) => <i key={i} style={{ height: `${Math.round(b * 100)}%` }} />)}</div>
        <span className="icon-btn sm static" title={`Source: ${sourceLabel}`} aria-label={`Source: ${sourceLabel}`}>{SOURCE_ICON[audioSource]}</span>
      </header>

      <div className="src-row">
        <label htmlFor="audio-src">Audio source</label>
        <select id="audio-src" value={audioSource} disabled={state !== 'idle'} onChange={(e) => changeSource(e.target.value as AudioSource)}>
          <option value="tab">Browser Tab Audio</option>
          <option value="system">Computer Audio (Windows)</option>
          <option value="mic">Microphone (optional)</option>
        </select>
      </div>
      {audioSource === 'system' && state === 'idle' && (
        <div className="src-row">
          <label htmlFor="out-dev">Output device</label>
          <select id="out-dev" value={lbDevice} onChange={(e) => setLbDevice(e.target.value)} disabled={!lbStatus?.supported}>
            <option value="">Default output device</option>
            {lbStatus?.devices.map((d) => <option key={d.id} value={d.id}>{d.name}{d.isDefault ? ' (default)' : ''}</option>)}
          </select>
          <button className="ghost sm" onClick={refreshLoopback} title="Re-scan output devices">↻</button>
          {lbStatus && !lbStatus.supported && <span className="src-warn">{lbStatus.reason}</span>}
        </div>
      )}

      <div className="controls">
        {state === 'idle' && <button className="primary" onClick={start}><span className="rd" /> Start recording</button>}
        {state !== 'idle' && <>
          <button className="stop" onClick={stop} aria-label="Stop recording"><i /></button>
          {rc ? <button className="ghost" onClick={pause}>❚❚ Pause</button> : <button className="ghost" onClick={resume}>▶ Resume</button>}
        </>}
        <button className="ghost" onClick={runVideoText} disabled={videoBusy} title="Capture Video Text: screenshot of the active tab → OCR (reads on-screen text, not speech)">
          {videoBusy ? '…' : 'Video text'}
        </button>
        <button className="ghost" onClick={runAreaOcr} disabled={areaBusy} title="Select area: drag a box over text on the current page, then OCR just that part">
          {areaBusy ? '…' : '✂ Area OCR'}
        </button>
        <button className="ghost" onClick={runOcr} disabled={ocrBusy} title="Full-screen OCR of the whole Windows screen (via sidecar)">
          {ocrBusy ? '…' : 'Screen OCR'}
        </button>
        <button className="ghost" onClick={() => { setShowTools(true); setChat(false); }} title="AI tools: summary, action items, task board, learn, notes">✨ Tools</button>
        <button className="ghost" onClick={() => setShowSettings(true)} title={`AI Settings — active: ${settings ? (settings.provider === 'nvidia' ? 'NVIDIA' : 'Ollama') + ' · ' + activeModel(settings) : '…'}`} aria-label="AI Settings">⚙</button>
        <button className="ghost" onClick={() => setShowLangPanel(p => !p)} title="Language & Translation settings" aria-pressed={showLangPanel}>
          🌐
        </button>
      </div>
      <p className="hint">Source: {sourceLabel}{pending ? ` · transcribing ${pending} chunk${pending > 1 ? 's' : ''}…` : ''}{translateBusy ? ' · translating…' : ''} · AI: {settings ? (settings.provider === 'nvidia' ? 'NVIDIA' : 'Ollama') + ' · ' + activeModel(settings) : '…'}</p>

      {lbWarning && state !== 'idle' && <p className="hint src-warn-inline">⚠ {lbWarning}</p>}

      {showLangPanel && (
        <div className="lang-panel">
          <div className="lang-row">
            <label htmlFor="transcribe-lang">Transcription language:</label>
            <select id="transcribe-lang" value={transcribeLang} onChange={e => setTranscribeLang(e.target.value)} disabled={state !== 'idle'}>
              {WHISPER_LANGS.map(l => <option key={l.code} value={l.code}>{l.label}</option>)}
            </select>
            {state !== 'idle' && <span className="lang-hint">(stop recording to change)</span>}
          </div>
          <div className="lang-row">
            <label htmlFor="tr-source">Translate from:</label>
            <select id="tr-source" value={trSource} onChange={(e) => setTrSource(e.target.value)}><option value="">Auto-detect</option>{SOURCE_NAMES.map((n) => <option key={n} value={n}>{n}</option>)}</select>
          </div>
          <div className="lang-row">
            <label htmlFor="translate-target">Translate to:</label>
            <select id="translate-target" value={translateTarget} onChange={(e) => setTranslateTarget(e.target.value)} disabled={translateBusy}>
              {TRANSLATE_TARGETS.map(t => <option key={t.code} value={t.code}>{t.label}</option>)}
            </select>
          </div>
          {translateTarget && segs.length > 0 && (
            <div className="lang-row">
              {translateBusy
                ? <button className="ghost sm" onClick={cancelTranslate}>Cancel</button>
                : <button className="ghost sm" onClick={() => runTranslate()}>Translate now</button>}
              {!translateBusy && trFailed.length > 0 && <button className="ghost sm" onClick={() => runTranslate(trFailed)}>Retry {trFailed.length} failed</button>}
              <label htmlFor="tr-view" className="lang-hint">Show</label>
              <select id="tr-view" value={trView} onChange={(e) => setTrView(e.target.value as typeof trView)}><option value="both">Original + translation</option><option value="translated">Translation only</option><option value="original">Original only</option></select>
            </div>
          )}
          {trProgress && <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={trProgress.total} aria-valuenow={trProgress.done}><i style={{ width: `${Math.round((trProgress.done / Math.max(1, trProgress.total)) * 100)}%` }} /><span>{trProgress.done}/{trProgress.total} segments</span></div>}
          <p className="lang-info">🔤 Currently: {selectedLangLabel}{translateTarget ? ` → ${translateTarget}` : ' (no translation)'}</p>
        </div>
      )}

      {error && <div className="alert" role="alert">{error}<button className="link" onClick={() => setError(null)}>Dismiss</button></div>}

      <section className="transcript">
        <div className="t-head">
          <button className="t-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>Transcript <span>{open ? '▾' : '▸'}</span></button>
          <div className="row">
            <button className="link" onClick={copy} disabled={!segs.length}>Copy</button>
            <button className="link" onClick={download} disabled={!segs.length}>TXT</button>
            <button className="link danger" onClick={clear} disabled={!segs.length}>Clear</button>
          </div>
        </div>
        {open && <div className="t-body">
          {!segs.length && <p className="empty">{rc ? 'Listening… text appears every few seconds.' : 'No transcript yet. Press Start recording.'}</p>}
          {segs.map((s) => {
            const t = translateTarget ? tr[s.id] : undefined;
            return <div key={s.id} className="seg"><span className="ts">{fmtTime(s.startMs)}</span>
              <p>
                {(trView !== 'translated' || !t) && <span>{s.text}</span>}
                {t && trView !== 'original' && <span className={trView === 'both' ? 'tr-line' : ''} dir="auto">{t}</span>}
                {translateTarget && !t && trFailed.includes(s.id) && <em className="tr-fail"> (not translated)</em>}
              </p></div>;
          })}
        </div>}
      </section>

      <Chat open={chat} transcriptText={transcriptToText(segs)} ocrText={ocrText} settings={settings} onBusy={setAiBusy} onClose={() => setChat(false)} onSettings={() => { setShowSettings(true); setChat(false); }} />
      <Tools open={showTools} onClose={() => setShowTools(false)} transcriptText={transcriptToText(segs)} ocrText={ocrText} />
      <Settings open={showSettings} onClose={() => setShowSettings(false)} onChange={setSettings} />

      <footer className="dock">
        <button className={`ask ${aiBusy || rc ? 'busy' : ''}`} onClick={() => { setChat((c) => !c); setShowSettings(false); setShowTools(false); }} aria-label="Ask AI" aria-pressed={chat}>
          <span className="glow" aria-hidden />
          <span className="disc"><img src="meetmind-logo.png" alt="MeetMind" /></span>
        </button>
        <span className="ask-label">Ask AI</span>
      </footer>
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
