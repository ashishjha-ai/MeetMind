import type { Segment } from '../types';
import type { AudioSource } from './recording';
const KEY_SEG = 'mm_segments';
const KEY_URL = 'mm_backend_url';
const KEY_SRC = 'mm_audio_source';
export const DEFAULT_BACKEND = (import.meta.env.VITE_BACKEND_URL as string) || 'http://localhost:8787';

export async function loadSegments(): Promise<Segment[]> {
  const r = await chrome.storage.local.get(KEY_SEG);
  return (r[KEY_SEG] as Segment[]) ?? [];
}
export async function saveSegments(s: Segment[]) { await chrome.storage.local.set({ [KEY_SEG]: s }); }
export async function getBackendUrl(): Promise<string> {
  const r = await chrome.storage.local.get(KEY_URL);
  return (r[KEY_URL] as string) || DEFAULT_BACKEND;
}
export async function setBackendUrl(u: string) { await chrome.storage.local.set({ [KEY_URL]: u }); }

export async function loadSource(): Promise<AudioSource> {
  const v = (await chrome.storage.local.get(KEY_SRC))[KEY_SRC];
  return v === 'system' || v === 'mic' ? v : 'tab'; // default: Browser Tab Audio (never the microphone)
}
export async function saveSource(s: AudioSource) { await chrome.storage.local.set({ [KEY_SRC]: s }); }

/** Adds segments without duplicating ids; returns sorted list. */
export function mergeSegments(existing: Segment[], incoming: Segment[]): Segment[] {
  const map = new Map(existing.map((s) => [s.id, s]));
  for (const s of incoming) if (!map.has(s.id)) map.set(s.id, s);
  return [...map.values()].sort((a, b) => a.startMs - b.startMs);
}
export const fmtTime = (ms: number) => {
  const t = Math.floor(ms / 1000), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const p = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
};
export const transcriptToText = (segs: Segment[]) => segs.map((s) => `[${fmtTime(s.startMs)}] ${s.text}`).join('\n');

/** Translations are stored separately from the transcript: { [target language]: { [segment id]: translated text } }. Originals are never touched. */
const KEY_TR = 'mm_translations';
export type TranslationMap = Record<string, Record<string, string>>;
export async function loadTranslations(): Promise<TranslationMap> { return ((await chrome.storage.local.get(KEY_TR))[KEY_TR] as TranslationMap) ?? {}; }
export async function saveTranslations(t: TranslationMap) { await chrome.storage.local.set({ [KEY_TR]: t }); }
