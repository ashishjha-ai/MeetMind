import { ocrImage } from './ai';

/**
 * "Capture Video Text": screenshot of the visible area of the ACTIVE tab -> existing OCR pipeline.
 * This is visual text only (slides, captions, titles). It is NOT speech recognition and uses no microphone.
 */
export function captureVisibleTab(): Promise<string> {
  return new Promise((resolve, reject) => {
    if (typeof chrome === 'undefined' || !chrome.tabs?.captureVisibleTab) {
      return reject(new Error('Tab screenshots are not available in this browser.'));
    }
    chrome.tabs.captureVisibleTab({ format: 'png' }, (dataUrl) => {
      const m = chrome.runtime.lastError?.message;
      if (m) {
        return reject(new Error(/activeTab|<all_urls>|not been invoked|cannot be captured|chrome:\/\//i.test(m)
          ? 'Chrome has not given MeetMind access to this tab. Click the MeetMind toolbar icon while on the tab (regular web pages only, not chrome:// pages), then try again.'
          : m));
      }
      if (!dataUrl) return reject(new Error('Chrome returned an empty screenshot.'));
      resolve(dataUrl);
    });
  });
}

/** Screenshot the active tab and return the recognised text ('' if none). */
export async function captureVideoText(lang = 'eng'): Promise<string> {
  return ocrImage(await captureVisibleTab(), lang);
}

export const MAX_PAGE_CHARS = 20000;
/**
 * "Ask This Page": reads the visible text of the ACTIVE tab. Works only after the user clicked the MeetMind icon on that tab
 * (activeTab grant) and only on normal web pages. Never reads in the background.
 */
export async function getPageText(): Promise<{ title: string; text: string }> {
  if (typeof chrome === 'undefined' || !chrome.scripting?.executeScript || !chrome.tabs?.query) throw new Error('Reading the page is not available in this browser.');
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) throw new Error('No active tab found. Click the tab you want to ask about, then click the MeetMind icon.');
  if (/^(chrome|edge|brave|about|chrome-extension):/i.test(tab.url ?? '')) throw new Error('Browser-internal pages cannot be read. Open a normal web page.');
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => (document.body?.innerText ?? '').replace(/\n{3,}/g, '\n\n').trim() });
    const text = ((r?.result as string) ?? '').slice(0, MAX_PAGE_CHARS);
    if (!text) throw new Error('This page has no readable text (it may be an image, a PDF viewer or still loading).');
    return { title: tab.title ?? '', text };
  } catch (e) {
    const m = (e as Error).message;
    if (/cannot access|activeTab|permission|extensions gallery/i.test(m)) throw new Error('Chrome has not given MeetMind access to this tab. Click the MeetMind toolbar icon while on the tab, then try again.');
    throw e;
  }
}

// ───────────── Selected-area OCR ─────────────
export interface PickedRect { x: number; y: number; w: number; h: number; vw: number } // CSS pixels in the page viewport; vw = viewport width

/** Runs inside the page (injected). Must be self-contained. Drag to select, Esc / tiny box / 90 s = cancel. */
function injectedPicker(): Promise<PickedRect | null> {
  return new Promise((resolve) => {
    document.getElementById('__mm_pick')?.remove();
    const ov = document.createElement('div'); ov.id = '__mm_pick'; ov.tabIndex = -1;
    ov.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;background:rgba(15,27,61,.28);user-select:none';
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;display:none;border:2px solid #2f6bff;background:rgba(47,107,255,.16);pointer-events:none;box-sizing:border-box';
    const tip = document.createElement('div'); tip.textContent = 'MeetMind: drag over the text to read · Esc to cancel';
    tip.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);background:#0f1b3d;color:#fff;font:600 13px system-ui,sans-serif;padding:8px 14px;border-radius:999px;pointer-events:none';
    ov.append(box, tip); document.documentElement.appendChild(ov); ov.focus();
    let sx = 0, sy = 0, drag = false;
    const finish = (r: PickedRect | null) => { clearTimeout(timer); document.removeEventListener('keydown', onKey, true); ov.remove(); resolve(r); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); } };
    const rect = (e: MouseEvent) => ({ x: Math.min(sx, e.clientX), y: Math.min(sy, e.clientY), w: Math.abs(e.clientX - sx), h: Math.abs(e.clientY - sy) });
    ov.addEventListener('mousedown', (e) => { e.preventDefault(); drag = true; sx = e.clientX; sy = e.clientY; box.style.display = 'block'; });
    ov.addEventListener('mousemove', (e) => { if (!drag) return; const r = rect(e); Object.assign(box.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' }); });
    ov.addEventListener('mouseup', (e) => { if (!drag) return; drag = false; const r = rect(e); finish(r.w < 8 || r.h < 8 ? null : { ...r, vw: window.innerWidth }); });
    document.addEventListener('keydown', onKey, true);
    const timer = setTimeout(() => finish(null), 90000);
  });
}

async function activeTabId(): Promise<number> {
  if (typeof chrome === 'undefined' || !chrome.scripting?.executeScript || !chrome.tabs?.query) throw new Error('Area selection is not available in this browser.');
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) throw new Error('No active tab found. Click the tab you want to read, then click the MeetMind icon.');
  if (/^(chrome|edge|brave|about|chrome-extension):/i.test(tab.url ?? '')) throw new Error('Browser-internal pages cannot be selected. Open a normal web page.');
  return tab.id;
}

/** Lets the user drag a rectangle on the active tab. Returns null when cancelled. */
export async function pickRegion(): Promise<PickedRect | null> {
  const tabId = await activeTabId();
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: injectedPicker });
    return (r?.result as PickedRect | null | undefined) ?? null;
  } catch (e) {
    if (/cannot access|activeTab|permission|extensions gallery/i.test((e as Error).message)) throw new Error('Chrome has not given MeetMind access to this tab. Click the MeetMind toolbar icon while on the tab, then try again.');
    throw e;
  }
}

/** Maps the CSS-pixel selection to screenshot pixels (handles HiDPI and browser zoom via image width / viewport width). */
export function cropBox(r: PickedRect, imgW: number, imgH: number) {
  const s = imgW / Math.max(1, r.vw);
  const x = Math.max(0, Math.round(r.x * s)), y = Math.max(0, Math.round(r.y * s));
  return { x, y, w: Math.max(1, Math.min(imgW - x, Math.round(r.w * s))), h: Math.max(1, Math.min(imgH - y, Math.round(r.h * s))) };
}

async function cropDataUrl(dataUrl: string, r: PickedRect): Promise<string> {
  const img = new Image(); img.src = dataUrl; await img.decode();
  const b = cropBox(r, img.naturalWidth, img.naturalHeight);
  const c = document.createElement('canvas'); c.width = b.w; c.height = b.h;
  c.getContext('2d')!.drawImage(img, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h);
  return c.toDataURL('image/png');
}

/** Select area on the active tab -> screenshot -> crop -> OCR. Returns null if the user cancelled, '' if no text was found. */
export async function captureAreaText(lang = 'eng'): Promise<string | null> {
  const r = await pickRegion(); if (!r) return null;
  await new Promise((ok) => setTimeout(ok, 150)); // let the overlay disappear so it is not in the screenshot
  return ocrImage(await cropDataUrl(await captureVisibleTab(), r), lang);
}
