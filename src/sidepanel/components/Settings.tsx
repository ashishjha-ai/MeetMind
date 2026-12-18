import { useEffect, useRef, useState } from 'react';
import { AiError, listNvidiaModels, testConnection } from '../../services/ai';
import { NVIDIA_DEFAULT_MODEL, OLLAMA_DEFAULT_MODEL, keyLooksValid, loadAiSettings, removeNvidiaKey, saveAiSettings, type AiSettings } from '../../services/settings';

interface Props { open: boolean; onClose: () => void; onChange: (s: AiSettings) => void }
type Status = { kind: 'ok' | 'err' | 'info'; text: string } | null;

export default function Settings({ open, onClose, onChange }: Props) {
  const [s, setS] = useState<AiSettings | null>(null);
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status>(null);
  const [models, setModels] = useState<string[]>([]);
  const ctrl = useRef<AbortController | null>(null);
  useEffect(() => { if (open) loadAiSettings().then(setS); else { ctrl.current?.abort(); setShow(false); } }, [open]);
  if (!s) return <aside className={`panel ${open ? 'open' : ''}`} aria-hidden={!open} />;

  const set = (p: Partial<AiSettings>) => setS({ ...s, ...p });
  const err = (e: unknown) => setStatus({ kind: 'err', text: e instanceof AiError ? e.message : (e as Error).message });
  async function save() {
    const next = { ...s!, nvidiaKey: s!.nvidiaKey.trim(), nvidiaModel: s!.nvidiaModel.trim() || NVIDIA_DEFAULT_MODEL, ollamaModel: s!.ollamaModel.trim() || OLLAMA_DEFAULT_MODEL };
    if (next.provider === 'nvidia' && !next.nvidiaKey) { setStatus({ kind: 'err', text: 'Enter your NVIDIA API key first (it starts with nvapi-).' }); return null; }
    if (next.nvidiaKey && !keyLooksValid(next.nvidiaKey)) { setStatus({ kind: 'err', text: 'That does not look like an NVIDIA key (nvapi-…). Check for extra spaces or a partial copy.' }); return null; }
    if (!/^[A-Za-z0-9._:/-]{1,120}$/.test(next.nvidiaModel) || !/^[A-Za-z0-9._:/-]{1,120}$/.test(next.ollamaModel)) { setStatus({ kind: 'err', text: 'Model name looks wrong. Use the exact model id, with no spaces (for example qwen2.5:3b).' }); return null; }
    await saveAiSettings(next); setS(next); onChange(next); return next;
  }
  async function onSave() { const n = await save(); if (n) setStatus({ kind: 'info', text: `Saved. Active: ${n.provider === 'nvidia' ? 'NVIDIA · ' + n.nvidiaModel : 'Ollama · ' + n.ollamaModel}. Press Test connection to verify.` }); }
  async function onRemove() { const n = await removeNvidiaKey(); const fixed = n.provider === 'nvidia' ? { ...n, provider: 'ollama' as const } : n; await saveAiSettings(fixed); setS(fixed); onChange(fixed); setModels([]); setStatus({ kind: 'info', text: 'API key removed from this browser. NVIDIA is off until you add a key again.' }); }
  async function onTest() {
    const n = await save(); if (!n) return;
    setBusy(true); setStatus({ kind: 'info', text: 'Testing…' }); ctrl.current = new AbortController();
    try { const r = await testConnection(ctrl.current.signal); setStatus({ kind: r.ok ? 'ok' : 'err', text: r.message }); } catch (e) { err(e); } finally { setBusy(false); }
  }
  async function onModels() {
    const n = await save(); if (!n) return; setBusy(true); ctrl.current = new AbortController();
    try { const m = await listNvidiaModels(ctrl.current.signal); setModels(m); setStatus({ kind: 'info', text: `${m.length} models are visible to your key. Pick one that supports chat (instruct/chat models).` }); } catch (e) { err(e); } finally { setBusy(false); }
  }

  return (
    <aside className={`panel ${open ? 'open' : ''}`} aria-hidden={!open} aria-label="AI Settings" {...(open ? {} : { inert: '' as unknown as boolean })}>
      <header className="chat-head"><strong>AI Settings</strong><button className="icon-btn sm" onClick={onClose} aria-label="Close settings">✕</button></header>
      <div className="panel-body">
        <p className="lbl">Active: <b>{s.provider === 'nvidia' ? `NVIDIA · ${s.nvidiaModel}` : `Ollama · ${s.ollamaModel}`}</b></p>
        <fieldset className="radios"><legend>Provider</legend>
          <label><input type="radio" name="prov" checked={s.provider === 'ollama'} onChange={() => set({ provider: 'ollama' })} /> Ollama (local, optional)</label>
          <label><input type="radio" name="prov" checked={s.provider === 'nvidia'} onChange={() => set({ provider: 'nvidia' })} /> NVIDIA NIM (cloud, your key)</label>
        </fieldset>

        <div className="field"><label htmlFor="nv-key">NVIDIA API key</label>
          <div className="row">
            <input id="nv-key" type={show ? 'text' : 'password'} autoComplete="off" spellCheck={false} placeholder="nvapi-…" value={s.nvidiaKey} onChange={(e) => set({ nvidiaKey: e.target.value })} />
            <button className="ghost sm" onClick={() => setShow(!show)} aria-pressed={show}>{show ? 'Hide' : 'Show'}</button>
          </div></div>
        <div className="field"><label htmlFor="nv-model">NVIDIA model</label>
          <input id="nv-model" list="nv-models" value={s.nvidiaModel} onChange={(e) => set({ nvidiaModel: e.target.value })} />
          <datalist id="nv-models">{models.map((m) => <option key={m} value={m} />)}</datalist>
          <button className="link" onClick={onModels} disabled={busy || !s.nvidiaKey}>Load models available to my key</button></div>
        <div className="field"><label htmlFor="ol-model">Ollama model</label>
          <input id="ol-model" value={s.ollamaModel} onChange={(e) => set({ ollamaModel: e.target.value })} /></div>

        <div className="controls">
          <button className="primary" onClick={onSave} disabled={busy}>Save</button>
          <button className="ghost" onClick={onTest} disabled={busy}>{busy ? '…' : 'Test connection'}</button>
          <button className="ghost danger" onClick={onRemove} disabled={busy || !s.nvidiaKey}>Remove key</button>
        </div>
        {status && <div className={`note ${status.kind}`} role="status">{status.text}</div>}

        <details className="privacy"><summary>Where is my key stored?</summary>
          <p>On this computer only, in this browser profile’s extension storage (chrome.storage.local). Chrome does <b>not</b> encrypt it, so malware or anyone with access to your browser profile could read it. Use a key you can revoke at build.nvidia.com.</p>
          <p>When you chat, the key is sent to the MeetMind server running on <code>127.0.0.1</code> on your PC, which forwards it to NVIDIA for that request. It is not saved or logged by the server and is never sent anywhere else. NVIDIA usage is subject to NVIDIA’s own limits and terms; free credits are limited.</p>
        </details>
      </div>
    </aside>
  );
}
