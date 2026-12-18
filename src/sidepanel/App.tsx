import { useCallback, useEffect, useRef, useState } from 'react';
import type { RecState, Segment } from '../types';
import {
  TabAudioRecorder, MicRecorder, LoopbackRecorder, SOURCE_LABELS, errorMessage,
  type AudioSource, type LoopbackSegment, type LoopbackStatus, type RecError, type StreamRecorder,
} from '../services/recording';
import { AiError, checkHealth, transcribeChunk, ocrRegion, type Health } from '../services/ai';
import { translateSegments } from '../services/translate';
import { loadAiSettings, activeModel, type AiSettings } from '../services/settings';
import { captureAreaText, captureVideoText } from '../services/tabtext';
import { fmtTime, loadSegments, loadSource, loadTranslations, mergeSegments, saveSegments, saveSource, saveTranslations, transcriptToText, type TranslationMap } from '../services/storage';
import { deleteSession, exportFileName, highlightParts, loadPrefs, loadSessions, meetingStats, meetingToHtml, meetingToMarkdown, newId, savePrefs, saveSession, searchSegments, type Bookmark, type MeetingSession } from '../services/meetings';
import { loadTasks } from '../services/tasks';
import Chat from './components/Chat';
import History from './components/History';
import Settings from './components/Settings';
import Tools from './components/Tools';
import GlassSelect from './components/GlassSelect';

type AnyRecorder = StreamRecorder | LoopbackRecorder;
const SOURCE_ICON: Record<AudioSource, string> = { tab: '🖥️', system: '🔊', mic: '🎤' };

function saveBlob(blob: Blob, name?: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name ?? `meetmind-${new Date().toISOString().replace(/[:.]/g, '-')}.webm`; a.click();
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
  const [health, setHealth] = useState<Health | null>(null);
  const [starting, setStarting] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [bars, setBars] = useState<number[]>(Array(24).fill(0.08));
  const [audioSource, setAudioSource] = useState<AudioSource>('tab');
  const [tabTitle, setTabTitle] = useState('');
  const [lbStatus, setLbStatus] = useState<LoopbackStatus | null>(null);
  const [lbDevice, setLbDevice] = useState(''); // '' = default output device
  const [lbWarning, setLbWarning] = useState<string | null>(null);
  const [playbackWarning, setPlaybackWarning] = useState<string | null>(null);
  const [videoBusy, setVideoBusy] = useState(false);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [areaBusy, setAreaBusy] = useState(false);
  const [transcribeLang, setTranscribeLang] = useState(''); // '' = auto-detect
  const [translateTarget, setTranslateTarget] = useState(''); // '' = no translation
  const [translateBusy, setTranslateBusy] = useState(false);
  const [autoTranslate, setAutoTranslate] = useState(true);
  const [showLangPanel, setShowLangPanel] = useState(false);
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [translations, setTranslations] = useState<TranslationMap>({});
  const [trSource, setTrSource] = useState(''); // '' = let the model detect
  const [trView, setTrView] = useState<'original' | 'both' | 'translated'>('both');
  const [trProgress, setTrProgress] = useState<{ done: number; total: number } | null>(null);
  const [trFailed, setTrFailed] = useState<string[]>([]);
  const [title, setTitle] = useState('');
  const [sessions, setSessions] = useState<MeetingSession[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [summaryText, setSummaryText] = useState('');
  const [autoSummary, setAutoSummary] = useState(false);
  const [autoSummaryNonce, setAutoSummaryNonce] = useState(0);
  const [search, setSearch] = useState('');
  const [searchIdx, setSearchIdx] = useState(0);
  const [citeSeg, setCiteSeg] = useState<string | null>(null); // line a past-meeting citation pointed at
  const segEls = useRef(new Map<string, HTMLDivElement>());
  const searchRef = useRef<HTMLInputElement>(null);
  const trCtrl = useRef<AbortController | null>(null);
  const rec = useRef<AnyRecorder | null>(null);
  const segRef = useRef<Segment[]>([]);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const urHintShown = useRef(false);

  segRef.current = segs;
  useEffect(() => { loadSegments().then(setSegs); loadSource().then(setAudioSource); loadAiSettings().then(setSettings); loadTranslations().then(setTranslations); loadSessions().then(setSessions); loadPrefs().then((p) => setAutoSummary(p.autoSummary)); }, []);
  const refreshHealth = useCallback(() => { checkHealth().then(setHealth); }, []);
  useEffect(() => { refreshHealth(); }, [refreshHealth]);
  useEffect(() => () => trCtrl.current?.abort(), []);

  const refreshLoopback = useCallback(() => { setLbStatus(null); LoopbackRecorder.status().then(setLbStatus); }, []);
  useEffect(() => { if (audioSource === 'system' && state === 'idle') refreshLoopback(); }, [audioSource, state, refreshLoopback]);
  const changeSource = (v: AudioSource) => { setAudioSource(v); void saveSource(v); setError(null); };

  /** Next timestamp for text that is not tied to an audio chunk (video text, OCR). */
  const nextStartMs = () => rec.current ? rec.current.elapsed() : (segRef.current.at(-1)?.startMs ?? 0);

  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flash = (m: string) => { setToast(m); if (toastTimer.current) clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast(null), 2600); };

  const onChunk = useCallback((blob: Blob, startMs: number) => {
    setPending((p) => p + 1);
    queue.current = queue.current.then(async () => {
      try {
        const { text, detectedLang } = await transcribeChunk(blob, transcribeLang || undefined);
        if (detectedLang === 'ur' && !transcribeLang && !urHintShown.current) {
          urHintShown.current = true;
          setError('Speech was detected as Urdu. If this meeting is in Hindi, stop, choose "Hindi" as the transcription language (🌐 button), and start again. Hindi translation below will still convert the text to Hindi (Devanagari).');
        }
        if (text) {
          const langNote = (!transcribeLang && detectedLang) ? ` [${detectedLang}]` : '';
          const next = mergeSegments(segRef.current, [{ id: `seg-${Math.round(startMs)}-${Date.now()}`, startMs, text: text + langNote }]);
          setSegs(next); await saveSegments(next);
        }
        setError((e) => (e && e.startsWith('Transcription') ? null : e));
      } catch (e) {
        const m = e instanceof AiError ? e.message : (e as Error).message;
        setError('Transcription: ' + m + ' (Recording is still running and the full audio file will save when you press Stop.)');
        refreshHealth();
      } finally { setPending((p) => p - 1); }
    });
  }, [transcribeLang, refreshHealth]);

  /** Text already transcribed by the sidecar (Computer Audio). Ids are stable, so re-polls never duplicate. */
  const onSegments = useCallback((incoming: LoopbackSegment[]) => {
    const next = mergeSegments(segRef.current, incoming.map((g) => ({ id: g.id, startMs: g.startMs, text: g.text + (g.language ? ` [${g.language}]` : '') })));
    segRef.current = next; setSegs(next); void saveSegments(next);
  }, []);

  /** A recorder died on its own (tab closed, output device changed, server lost …): show why and reset. */
  const onRecError = useCallback((e: RecError, partial?: Blob | null) => {
    rec.current = null; setState('idle'); setLbWarning(null); setPlaybackWarning(null); setError(e.message);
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
    if (starting || state !== 'idle') return; // double-click must not start two recorders
    setStarting(true); setError(null); refreshHealth();
    // Each source is explicit. There is NO automatic fallback: a failure is reported, never swapped for the microphone.
    try {
      let r: AnyRecorder;
      if (audioSource === 'tab') {
        const t = new TabAudioRecorder(onChunk, onRecError, setPlaybackWarning); await t.start(); setTabTitle(t.tabTitle); r = t;
      } else if (audioSource === 'system') {
        const l = new LoopbackRecorder(onSegments, onRecError, { device: lbDevice || undefined, language: transcribeLang || undefined, onWarning: setLbWarning });
        await l.start(); r = l;
      } else {
        const m = new MicRecorder(onChunk, onRecError); await m.start(); r = m;
      }
      rec.current = r; setElapsed(0); setState('recording');
    } catch (e) { setError(errorMessage(e)); } finally { setStarting(false); }
  }
  const pause = () => { rec.current?.pause(); setState('paused'); };
  const resume = () => { rec.current?.resume(); setState('recording'); };
  async function stop() {
    const blob = await rec.current?.stop(); rec.current = null; setState('idle'); setLbWarning(null); setPlaybackWarning(null);
    if (blob) { saveBlob(blob); flash('Recording saved to Downloads'); }
    if (segRef.current.length) {
      await saveCurrent(true); // meeting lands in History even if he forgets to press Save
      if (autoSummary) { setShowTools(true); setChat(false); setAutoSummaryNonce((n) => n + 1); flash('Making your summary…'); }
    }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(transcriptToText(segs)); flash('Transcript copied'); }
    catch { setError('Copy failed. Select the transcript text and copy it manually, or use TXT download.'); }
  }
  function download() {
    const url = URL.createObjectURL(new Blob([transcriptToText(segs)], { type: 'text/plain' }));
    const a = document.createElement('a'); a.href = url; a.download = 'meetmind-transcript.txt'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  async function clear() {
    if (!confirm('Clear the whole transcript and its translations? This cannot be undone.')) return;
    setSegs([]); setTranslations({}); setTrFailed([]); setElapsed(0); setError(null); setBookmarks([]); setSummaryText(''); setSearch('');
    await saveSegments([]); await saveTranslations({});
    flash('Transcript cleared');
  }

  // ---- meeting sessions, bookmarks, search, export ----
  const buildSession = (id: string, tasks?: MeetingSession['tasks']): MeetingSession => ({
    id, title: title.trim() || tabTitle || 'Untitled meeting',
    createdAt: sessions.find((x) => x.id === id)?.createdAt ?? Date.now(), updatedAt: Date.now(),
    durationMs: elapsed, segments: segRef.current, translations, bookmarks, summary: summaryText,
    tasks: tasks ?? sessions.find((x) => x.id === id)?.tasks,
  });
  async function saveCurrent(silent = false) {
    if (!segRef.current.length) { if (!silent) flash('Nothing to save yet — record something first'); return; }
    const id = currentId ?? newId('meeting');
    setCurrentId(id);
    // Snapshot today's action items into the meeting so past-meeting Q&A can find them later.
    const tasks = (await loadTasks()).map((t) => ({ title: t.title, assignee: t.assignee, deadline: t.deadline, status: t.status }));
    setSessions(await saveSession(buildSession(id, tasks)));
    if (!silent) flash('Meeting saved to History 🗂');
  }
  function newMeeting() {
    if (state !== 'idle') { flash('Stop the recording first'); return; }
    if (segRef.current.length && !confirm('Start a new meeting? Save this one first if you want to keep it.')) return;
    setSegs([]); segRef.current = []; setTranslations({}); setBookmarks([]); setSummaryText('');
    setTitle(''); setCurrentId(null); setElapsed(0); setSearch(''); setError(null);
    void saveSegments([]); void saveTranslations({});
    flash('New meeting ready');
  }
  function openSession(s: MeetingSession) {
    if (state !== 'idle') { flash('Stop the recording first'); return; }
    setSegs(s.segments); segRef.current = s.segments; setTranslations(s.translations);
    setBookmarks(s.bookmarks); setSummaryText(s.summary); setTitle(s.title);
    setCurrentId(s.id); setElapsed(s.durationMs); setShowHistory(false);
    void saveSegments(s.segments); void saveTranslations(s.translations);
    flash(`Opened “${s.title}”`);
  }
  async function exportMeeting(format: 'md' | 'html', session?: MeetingSession) {
    const base = session ?? buildSession(currentId ?? 'current');
    const tasks = (await loadTasks()).map((t) => ({ title: t.title, assignee: t.assignee, deadline: t.deadline, status: t.status }));
    const data = { title: base.title, createdAt: base.createdAt, durationMs: base.durationMs, segments: base.segments, bookmarks: base.bookmarks, summary: base.summary, tasks };
    const text = format === 'md' ? meetingToMarkdown(data) : meetingToHtml(data);
    saveBlob(new Blob([text], { type: format === 'md' ? 'text/markdown' : 'text/html' }), exportFileName(base.title, format));
    flash(format === 'md' ? 'Meeting report (.md) downloaded' : 'Report downloaded — open it and press Ctrl+P for PDF');
  }
  const jumpTo = (segmentId?: string) => {
    if (!segmentId) return;
    setOpen(true);
    requestAnimationFrame(() => segEls.current.get(segmentId)?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  };
  /** Citation click in Ask AI: open that past meeting and highlight the exact line. */
  function openCitation(meetingId: string, segmentId?: string) {
    const s = sessions.find((x) => x.id === meetingId);
    if (!s) { flash('That meeting is no longer saved'); return; }
    if (state !== 'idle') { flash('Stop the recording first'); return; }
    openSession(s); setChat(false); setCiteSeg(segmentId ?? null);
    if (segmentId) setTimeout(() => jumpTo(segmentId), 380); // let the transcript render first
  }
  function bookmarkMoment() {
    const atMs = rec.current ? rec.current.elapsed() : elapsed;
    const near = [...segRef.current].reverse().find((x) => x.startMs <= atMs);
    const label = near ? near.text.slice(0, 90) : 'Important moment';
    setBookmarks((b) => [...b, { id: newId('mark'), atMs, label, segmentId: near?.id }].sort((a, b2) => a.atMs - b2.atMs));
    flash(`⭐ Bookmarked ${fmtTime(atMs)}`);
  }
  function toggleSegmentBookmark(seg: Segment) {
    setBookmarks((b) => b.some((x) => x.segmentId === seg.id)
      ? b.filter((x) => x.segmentId !== seg.id)
      : [...b, { id: newId('mark'), atMs: seg.startMs, label: seg.text.slice(0, 90), segmentId: seg.id }].sort((a, b2) => a.atMs - b2.atMs));
  }
  const searchHits = searchSegments(segs, search, translations[translateTarget] ?? {});
  const gotoHit = (dir: 1 | -1) => {
    if (!searchHits.length) return;
    const next = (searchIdx + dir + searchHits.length) % searchHits.length;
    setSearchIdx(next); jumpTo(searchHits[next]);
  };
  // Keyboard shortcuts (Alt + key, so typing in inputs is never hijacked).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      const k = e.key.toLowerCase();
      if (k === 'r') { e.preventDefault(); if (state === 'idle') void start(); else void stop(); }
      else if (k === 'b') { e.preventDefault(); bookmarkMoment(); }
      else if (k === 'f') { e.preventDefault(); setOpen(true); searchRef.current?.focus(); }
      else if (k === 'h') { e.preventDefault(); setShowHistory((v) => !v); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, elapsed, bookmarks]);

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
  async function runTranslate(onlyIds?: string[], auto = false) {
    if (!translateTarget || !segs.length) return;
    const target = translateTarget;
    const list = onlyIds ? segs.filter((x) => onlyIds.includes(x.id)) : segs.filter((x) => !(translations[target]?.[x.id]) && !(auto && trFailed.includes(x.id)));
    if (!list.length) { if (!auto) flash('Everything is already translated'); return; }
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
  // Auto-translate: once a target language is chosen, new segments are translated
  // on their own (debounced) instead of waiting for a manual button press.
  const runTranslateRef = useRef(runTranslate);
  runTranslateRef.current = runTranslate;
  useEffect(() => {
    if (!autoTranslate || !translateTarget || translateBusy || !segs.length) return;
    const pending = segs.some((x) => !(translations[translateTarget]?.[x.id]) && !trFailed.includes(x.id));
    if (!pending) return;
    const t = setTimeout(() => { void runTranslateRef.current(undefined, true); }, 1200);
    return () => clearTimeout(t);
  }, [autoTranslate, translateTarget, translateBusy, segs, translations, trFailed]);
  const ocrText = segs.filter((x) => /^\[(OCR|Video text)\]/.test(x.text)).map((x) => x.text.replace(/^\[(OCR|Video text)\]\s*/, '')).join('\n\n');
  const tr = translations[translateTarget] ?? {};

  const rc = state === 'recording';
  const sourceLabel = SOURCE_LABELS[audioSource] + (audioSource === 'tab' && tabTitle && state !== 'idle' ? ` — ${tabTitle.slice(0, 40)}` : '');
  const selectedLangLabel = WHISPER_LANGS.find(l => l.code === transcribeLang)?.label ?? 'Auto-detect';
  return (
    <div className="app">
      <header className="rec-head">
        <span className="brand"><img src="meetmind-logo.png" alt="" />MeetMind</span>
        <div className="status"><span className={`dot ${rc ? 'live' : state === 'paused' ? 'paused' : ''}`} />
          <span className="time">{fmtTime(elapsed)}</span>
          <span className="lbl">{rc ? 'Recording' : state === 'paused' ? 'Paused' : 'Ready'}</span></div>
        <div className="wave" aria-hidden>{bars.map((b, i) => <i key={i} style={{ height: `${Math.round(b * 100)}%` }} />)}</div>
        <span className="icon-btn sm static" title={`Source: ${sourceLabel}`} aria-label={`Source: ${sourceLabel}`}>{SOURCE_ICON[audioSource]}</span>
      </header>

      <div className="meeting-bar">
        <input className="title-input" aria-label="Meeting title" placeholder="✎ Meeting title… (e.g. Team sync)"
          value={title} onChange={(e) => setTitle(e.target.value)} />
        <button className="ghost sm" onClick={() => void saveCurrent()} title="Save this meeting to History">💾 Save</button>
        <button className="ghost sm" onClick={() => setShowHistory(true)} title="Past meetings (Alt+H)">🗂 History{sessions.length ? ` (${sessions.length})` : ''}</button>
        <button className="ghost sm" onClick={newMeeting} title="Start a fresh meeting">＋ New</button>
      </div>
      <div className="stats-row" aria-label="Meeting stats">
        <span className="stat">⏱ {fmtTime(Math.max(elapsed, segs.at(-1)?.startMs ?? 0))}</span>
        <span className="stat">💬 {meetingStats(segs, elapsed, bookmarks).words} words</span>
        <span className="stat">🧩 {segs.length} segments</span>
        <span className="stat">⭐ {bookmarks.length}</span>
        <label className="stat toggle" title="When recording stops, open Tools and write the summary automatically">
          <input type="checkbox" checked={autoSummary} onChange={(e) => { setAutoSummary(e.target.checked); void savePrefs({ autoSummary: e.target.checked }); }} /> Auto-summary
        </label>
      </div>

      <div className="src-row">
        <label htmlFor="audio-src">Audio source</label>
        <GlassSelect id="audio-src" ariaLabel="Audio source" value={audioSource} disabled={state !== 'idle'}
          onChange={(v) => changeSource(v as AudioSource)}
          options={[{ value: 'tab', label: 'Browser Tab Audio' }, { value: 'system', label: 'Computer Audio (Windows)' }, { value: 'mic', label: 'Microphone (optional)' }]} />
      </div>
      {audioSource === 'system' && state === 'idle' && (
        <div className="src-row">
          <label htmlFor="out-dev">Output device</label>
          <GlassSelect id="out-dev" ariaLabel="Output device" value={lbDevice} onChange={setLbDevice} disabled={!lbStatus?.supported}
            options={[{ value: '', label: 'Default output device' }, ...(lbStatus?.devices ?? []).map((d) => ({ value: d.id, label: d.name + (d.isDefault ? ' (default)' : '') }))]} />
          <button className="ghost sm" onClick={refreshLoopback} title="Re-scan output devices">↻</button>
          {lbStatus && !lbStatus.supported && <span className="src-warn">{lbStatus.reason}</span>}
        </div>
      )}

      <div className="controls">
        {state === 'idle' && <button className="primary" onClick={start} disabled={starting}><span className="rd" /> {starting ? 'Starting…' : 'Start recording'}</button>}
        {state !== 'idle' && <>
          <button className="stop" onClick={stop} aria-label="Stop recording"><i /></button>
          {rc ? <button className="ghost" onClick={pause}>❚❚ Pause</button> : <button className="ghost" onClick={resume}>▶ Resume</button>}
        </>}
        {state !== 'idle' && <button className="ghost bookmark-btn" onClick={bookmarkMoment} title="Bookmark this moment (Alt+B)">⭐ Mark</button>}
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
      {playbackWarning && state !== 'idle' && <p className="hint src-warn-inline">⚠ {playbackWarning}</p>}

      {health && !health.server && (
        <div className="alert" role="alert">
          MeetMind backend is not connected, so transcription, OCR and AI will not work yet.
          1) Download the backend zip from the MeetMind website and unzip it.
          2) Double-click <code>START-MEETMIND.bat</code> inside it and keep that window open.
          3) Come back here and press Check again. (Already set up? Run <code>python start.py</code> in the project folder.)
          <button className="link" onClick={refreshHealth}>Check again</button>
        </div>
      )}
      {health?.server && !health.sidecar && (
        <div className="alert" role="alert">
          The transcription/OCR service (sidecar) is not running. Restart both services with: <code>python start.py</code>
          <button className="link" onClick={refreshHealth}>Check again</button>
        </div>
      )}
      {health?.server && settings?.provider === 'ollama' && !health.ollama && (
        <div className="alert" role="alert">
          Ollama is not running, so Ask AI / Summary / Translation will fail. Start Ollama, or switch to NVIDIA in AI Settings.
          <button className="link" onClick={refreshHealth}>Check again</button>
        </div>
      )}

      {showLangPanel && (
        <div className="lang-panel">
          <div className="lang-row">
            <label htmlFor="transcribe-lang">Transcription language:</label>
            <GlassSelect id="transcribe-lang" ariaLabel="Transcription language" value={transcribeLang} onChange={setTranscribeLang} disabled={state !== 'idle'}
              options={WHISPER_LANGS.map((l) => ({ value: l.code, label: l.label }))} />
            {state !== 'idle' && <span className="lang-hint">(stop recording to change)</span>}
          </div>
          <div className="lang-row">
            <label htmlFor="tr-source">Translate from:</label>
            <GlassSelect id="tr-source" ariaLabel="Translate from" value={trSource} onChange={setTrSource}
              options={[{ value: '', label: 'Auto-detect' }, ...SOURCE_NAMES.map((n) => ({ value: n, label: n }))]} />
          </div>
          <p className="lang-info">🔤 Transcription: {selectedLangLabel}. For a Hindi meeting, choose Hindi here so speech is not detected as Urdu.</p>
        </div>
      )}

      {error && <div className="alert" role="alert">{error}<button className="link" onClick={() => setError(null)}>Dismiss</button></div>}

      <div className="tr-bar" aria-label="Translation">
        <label htmlFor="translate-target">🌐 Translate to</label>
        <GlassSelect id="translate-target" ariaLabel="Translate to" value={translateTarget} disabled={translateBusy}
          onChange={(v) => { setTranslateTarget(v); setTrFailed([]); }}
          options={TRANSLATE_TARGETS.map((t) => ({ value: t.code, label: t.label }))} />
        {translateTarget && <>
          <label className="tr-auto"><input type="checkbox" checked={autoTranslate} onChange={(e) => setAutoTranslate(e.target.checked)} /> Auto</label>
          {translateBusy
            ? <button className="ghost sm" onClick={cancelTranslate}>Cancel</button>
            : <button className="ghost sm" onClick={() => runTranslate()} disabled={!segs.length}>Translate now</button>}
          {!translateBusy && trFailed.length > 0 && <button className="ghost sm" onClick={() => runTranslate(trFailed)}>Retry {trFailed.length}</button>}
          <GlassSelect id="tr-view" ariaLabel="Show original or translation" value={trView}
            onChange={(v) => setTrView(v as typeof trView)}
            options={[{ value: 'both', label: 'Original + translation' }, { value: 'translated', label: 'Translation only' }, { value: 'original', label: 'Original only' }]} />
        </>}
        {trProgress && <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={trProgress.total} aria-valuenow={trProgress.done}><i style={{ width: `${Math.round((trProgress.done / Math.max(1, trProgress.total)) * 100)}%` }} /><span>{trProgress.done}/{trProgress.total} segments</span></div>}
        {translateTarget === 'Hindi' && <p className="lang-info">Hindi translation Devanagari (हिन्दी) me aayegi. Roman Hindi chahiye to Hinglish chuno.</p>}
      </div>

      <section className="transcript">
        <div className="t-head">
          <button className="t-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>Transcript <span>{open ? '▾' : '▸'}</span></button>
          <div className="row">
            <button className="link" onClick={copy} disabled={!segs.length}>Copy</button>
            <button className="link" onClick={download} disabled={!segs.length}>TXT</button>
            <button className="link" onClick={() => void exportMeeting('md')} disabled={!segs.length} title="Full report: summary, bookmarks, action items, transcript">Report .md</button>
            <button className="link" onClick={() => void exportMeeting('html')} disabled={!segs.length} title="Print-ready report (Ctrl+P → PDF)">PDF</button>
            <button className="link danger" onClick={clear} disabled={!segs.length}>Clear</button>
          </div>
        </div>
        {open && <>
          <div className="search-row">
            <input ref={searchRef} className="search-input" aria-label="Search transcript" placeholder="🔎 Search transcript… (Alt+F)"
              value={search} onChange={(e) => { setSearch(e.target.value); setSearchIdx(0); }}
              onKeyDown={(e) => { if (e.key === 'Enter') gotoHit(e.shiftKey ? -1 : 1); }} />
            {search.trim() && <span className="lbl">{searchHits.length ? `${Math.min(searchIdx + 1, searchHits.length)}/${searchHits.length}` : 'no match'}</span>}
            {searchHits.length > 1 && <><button className="link" onClick={() => gotoHit(-1)} aria-label="Previous match">↑</button>
            <button className="link" onClick={() => gotoHit(1)} aria-label="Next match">↓</button></>}
          </div>
          {bookmarks.length > 0 && <div className="marks" aria-label="Bookmarked moments">
            {bookmarks.map((b) => <span key={b.id} className="mark-chip">
              <button onClick={() => jumpTo(b.segmentId)} title={b.label}>⭐ {fmtTime(b.atMs)}</button>
              <button className="mark-x" aria-label={`Remove bookmark at ${fmtTime(b.atMs)}`} onClick={() => setBookmarks((x) => x.filter((y) => y.id !== b.id))}>✕</button>
            </span>)}
          </div>}
          <div className="t-body">
          {!segs.length && (rc
            ? <div className="empty-state"><div className="empty-orb live" aria-hidden>🎙</div><p><b>Listening…</b></p><p className="hint">Text appears here every few seconds. Press ⭐ Mark (Alt+B) on anything important.</p></div>
            : <div className="empty-state"><div className="empty-orb" aria-hidden>✨</div><p><b>Your meeting, beautifully captured</b></p>
              <p className="hint">1 · Give it a title &nbsp; 2 · Press Start recording &nbsp; 3 · Get summary, tasks &amp; Hindi translation</p>
              <p className="hint">Shortcuts: Alt+R record · Alt+B bookmark · Alt+F search · Alt+H history</p></div>)}
          {segs.map((s) => {
            const t = translateTarget ? tr[s.id] : undefined;
            const marked = bookmarks.some((b) => b.segmentId === s.id);
            const isHit = (searchHits[searchIdx] === s.id && !!search.trim()) || citeSeg === s.id;
            return <div key={s.id} ref={(el) => { if (el) segEls.current.set(s.id, el); else segEls.current.delete(s.id); }}
              className={`seg ${marked ? 'marked' : ''} ${isHit ? 'hit' : ''}`}><span className="ts">{fmtTime(s.startMs)}</span>
              <p>
                {(trView !== 'translated' || !t) && <span>{highlightParts(s.text, search).map((part, i) => part.hit ? <mark key={i}>{part.text}</mark> : <span key={i}>{part.text}</span>)}</span>}
                {t && trView !== 'original' && <span className={trView === 'both' ? 'tr-line' : ''} dir="auto">{highlightParts(t, search).map((part, i) => part.hit ? <mark key={i}>{part.text}</mark> : <span key={i}>{part.text}</span>)}</span>}
                {translateTarget && !t && trFailed.includes(s.id) && <em className="tr-fail"> (not translated)</em>}
              </p>
              <button className={`star ${marked ? 'on' : ''}`} aria-label={marked ? 'Remove bookmark' : 'Bookmark this line'}
                aria-pressed={marked} title="Bookmark this line" onClick={() => toggleSegmentBookmark(s)}>{marked ? '⭐' : '☆'}</button>
            </div>;
          })}
          {pending > 0 && <div className="seg skeleton-seg" aria-hidden><span className="ts">•••</span><div className="skeleton grow"><i /><i /></div></div>}
          </div>
        </>}
      </section>

      <Chat open={chat} transcriptText={transcriptToText(segs)} ocrText={ocrText} settings={settings} sessions={sessions}
        onBusy={setAiBusy} onClose={() => setChat(false)} onSettings={() => { setShowSettings(true); setChat(false); }}
        onOpenCitation={openCitation} />
      <Tools open={showTools} onClose={() => setShowTools(false)} transcriptText={transcriptToText(segs)} ocrText={ocrText}
        autoSummaryNonce={autoSummaryNonce} onSummary={setSummaryText} />
      <History open={showHistory} sessions={sessions} currentId={currentId} onClose={() => setShowHistory(false)}
        onOpen={openSession} onExport={(s) => void exportMeeting('md', s)}
        onDelete={(s) => { void deleteSession(s.id).then(setSessions); if (currentId === s.id) setCurrentId(null); flash('Meeting deleted'); }} />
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
