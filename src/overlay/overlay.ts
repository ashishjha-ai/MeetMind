/**
 * MeetMind floating overlay (content script, injected when the toolbar icon is clicked).
 *
 * A glass panel that floats ON TOP of the page (backdrop blur, translucent),
 * instead of a side panel eating ~30% of the screen. It is draggable, resizable
 * and minimizable to a small pill. The real MeetMind UI runs inside an iframe
 * pointing at the extension page, so chrome.* APIs and the localhost server
 * calls keep working exactly like in the side panel.
 *
 * Everything lives in a shadow root: page CSS cannot break the overlay and
 * overlay CSS cannot break the page. Nothing here starts recording or capture;
 * that only happens from buttons inside the panel, clicked by the user.
 */

export const HOST_ID = 'meetmind-overlay-host';
const MIN_W = 320;
const MIN_H = 420;

interface Box { left: number; top: number; width: number; height: number }

const CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  /* Light frosted-glass sheet (Ashu's reference): pale grey-white, very heavy
     blur so the page behind only shows as soft colour, huge rounded corners,
     no hard border — just a soft inner highlight edge. */
  .panel {
    position: fixed; z-index: 2147483647; display: flex; flex-direction: column;
    border-radius: 40px; overflow: hidden;
    background: linear-gradient(155deg, rgba(255,255,255,.74), rgba(233,236,241,.60) 52%, rgba(206,211,220,.66));
    -webkit-backdrop-filter: blur(44px) saturate(185%) brightness(1.07);
    backdrop-filter: blur(44px) saturate(185%) brightness(1.07);
    border: 1px solid rgba(255,255,255,.5);
    box-shadow: 0 32px 84px rgba(18,22,38,.38), 0 6px 22px rgba(18,22,38,.18),
      inset 0 1px 0 rgba(255,255,255,.9), inset 1px 0 0 rgba(255,255,255,.45),
      inset 0 0 0 1px rgba(120,130,150,.14);
    transform-origin: 88% 100%;
    animation: mm-sheet .52s cubic-bezier(.22,1.18,.36,1) both;
    transition: opacity .28s ease, transform .42s cubic-bezier(.22,1.12,.36,1);
  }
  .panel.min { opacity: 0; pointer-events: none; transform: translateY(42px) scale(.78); }
  @keyframes mm-sheet { from { opacity: 0; transform: translateY(34px) scale(.95); } }
  .bar {
    display: flex; align-items: center; gap: 8px; padding: 14px 16px 4px;
    cursor: grab; user-select: none; touch-action: none; flex: none;
    background: transparent;
  }
  .bar:active { cursor: grabbing; }
  .logo { width: 22px; height: 22px; border-radius: 8px; pointer-events: none; }
  .title { font-size: 14px; font-weight: 650; color: #1c1e24; letter-spacing: .1px; }
  .sub { font-size: 11px; color: #6e7480; margin-right: auto; }
  .btn {
    width: 29px; height: 29px; border-radius: 999px; border: 0;
    background: rgba(255,255,255,.55); color: #3a3f4a; font-size: 14px; line-height: 1;
    box-shadow: inset 0 1px 0 rgba(255,255,255,.85), 0 2px 8px rgba(18,22,38,.10);
    cursor: pointer; display: grid; place-items: center; padding: 0;
    transition: transform .18s cubic-bezier(.22,1.2,.36,1), background .18s ease;
  }
  .btn:hover { background: rgba(255,255,255,.9); transform: scale(1.1); }
  .btn:active { transform: scale(.92); }
  iframe { flex: 1; width: 100%; border: 0; background: transparent; min-height: 0; }
  .grip {
    position: absolute; right: 5px; bottom: 5px; width: 24px; height: 24px;
    cursor: nwse-resize; touch-action: none; opacity: .5;
    background: linear-gradient(135deg, transparent 50%, rgba(90,98,112,.55) 50%, rgba(90,98,112,.55) 59%, transparent 59%, transparent 71%, rgba(90,98,112,.55) 71%, rgba(90,98,112,.55) 80%, transparent 80%);
    border-bottom-right-radius: 34px;
  }
  .fallback { display: none; padding: 20px 22px; color: #1c1e24; font-size: 14px; line-height: 1.55; }
  .fallback.show { display: block; }
  .fallback button {
    margin-top: 12px; padding: 10px 18px; border-radius: 999px; border: 0; cursor: pointer;
    background: #23262e; color: #fff; font-weight: 650;
    box-shadow: 0 8px 20px rgba(18,22,38,.28);
  }
  .pill {
    position: fixed; right: 18px; bottom: 18px; z-index: 2147483647;
    display: flex; align-items: center; gap: 8px; padding: 10px 16px 10px 11px;
    border-radius: 999px; cursor: pointer; border: 1px solid rgba(255,255,255,.55);
    background: linear-gradient(155deg, rgba(255,255,255,.78), rgba(216,221,229,.66));
    -webkit-backdrop-filter: blur(36px) saturate(185%) brightness(1.07);
    backdrop-filter: blur(36px) saturate(185%) brightness(1.07);
    box-shadow: 0 18px 44px rgba(18,22,38,.34), inset 0 1px 0 rgba(255,255,255,.9),
      inset 0 0 0 1px rgba(120,130,150,.14);
    color: #1c1e24; font-size: 13px; font-weight: 650;
    opacity: 0; pointer-events: none; transform: translateY(18px) scale(.82);
    transform-origin: 100% 100%;
    transition: opacity .26s ease, transform .42s cubic-bezier(.22,1.18,.36,1);
  }
  .pill.show { opacity: 1; pointer-events: auto; transform: none; }
  .pill:hover { transform: scale(1.05); }
  .pill img { width: 22px; height: 22px; border-radius: 8px; }
  .pill .dot { width: 8px; height: 8px; border-radius: 50%; background: #2f6bff; animation: mm-pulse 1.6s infinite; }
  @keyframes mm-pulse { 50% { opacity: .3; } }
  @media (prefers-reduced-motion: reduce) {
    .panel, .pill, .btn { animation: none; transition: opacity .12s linear; }
    .panel.min, .pill { transform: none; }
    .pill .dot { animation: none; }
  }
`;

export interface OverlayHandle {
  host: HTMLElement;
  panel: HTMLElement;
  pill: HTMLElement;
  toggle: () => void;
  minimize: () => void;
  restore: () => void;
  close: () => void;
  isMinimized: () => boolean;
}

function clampBox(box: Box, vw: number, vh: number): Box {
  const width = Math.max(MIN_W, Math.min(box.width, Math.max(MIN_W, vw - 16)));
  const height = Math.max(MIN_H, Math.min(box.height, Math.max(MIN_H, vh - 16)));
  return {
    width, height,
    left: Math.max(4, Math.min(box.left, Math.max(4, vw - width - 4))),
    top: Math.max(4, Math.min(box.top, Math.max(4, vh - 60))),
  };
}

export function createOverlay(doc: Document, panelUrl: string, logoUrl: string,
  opts: { onSidePanel?: () => void; saved?: Partial<Box> | null; onBox?: (b: Box) => void } = {}): OverlayHandle {
  const win = doc.defaultView ?? (globalThis as unknown as Window);
  const existing = doc.getElementById(HOST_ID) as (HTMLElement & { __mm?: OverlayHandle }) | null;
  if (existing?.__mm) { existing.__mm.toggle(); return existing.__mm; }

  const host = doc.createElement('div');
  host.id = HOST_ID;
  const root = host.attachShadow({ mode: 'open' });
  const style = doc.createElement('style');
  style.textContent = CSS;
  root.appendChild(style);

  const vw = win.innerWidth || 1280;
  const vh = win.innerHeight || 800;
  let box = clampBox({
    left: opts.saved?.left ?? vw - 424,
    top: opts.saved?.top ?? 18,
    width: opts.saved?.width ?? 406,
    height: opts.saved?.height ?? Math.min(720, vh - 36),
  }, vw, vh);

  const panel = doc.createElement('section');
  panel.className = 'panel';
  panel.setAttribute('aria-label', 'MeetMind floating panel');
  const apply = () => {
    panel.style.left = `${box.left}px`; panel.style.top = `${box.top}px`;
    panel.style.width = `${box.width}px`; panel.style.height = `${box.height}px`;
  };
  apply();

  const bar = doc.createElement('div');
  bar.className = 'bar';
  bar.title = 'Drag to move · double-click for wide/normal size';
  const logo = doc.createElement('img');
  logo.className = 'logo'; logo.src = logoUrl; logo.alt = '';
  const title = doc.createElement('span');
  title.className = 'title'; title.textContent = 'MeetMind';
  const sub = doc.createElement('span');
  sub.className = 'sub'; sub.textContent = 'drag me · resize from corner';
  const mkBtn = (label: string, text: string) => {
    const b = doc.createElement('button');
    b.className = 'btn'; b.textContent = text; b.title = label; b.setAttribute('aria-label', label);
    b.addEventListener('pointerdown', (e) => e.stopPropagation());
    return b;
  };
  const sideBtn = mkBtn('Open in side panel instead', '⧉');
  const minBtn = mkBtn('Minimize to a small button', '–');
  const closeBtn = mkBtn('Close MeetMind panel', '×');
  bar.append(logo, title, sub, sideBtn, minBtn, closeBtn);

  const frame = doc.createElement('iframe');
  frame.src = panelUrl;
  frame.title = 'MeetMind';
  frame.setAttribute('allow', 'microphone; clipboard-write');

  const fallback = doc.createElement('div');
  fallback.className = 'fallback';
  fallback.innerHTML = 'This page is blocking the floating MeetMind panel.<br>' +
    'You can still use MeetMind in the side panel.';
  const fbBtn = doc.createElement('button');
  fbBtn.textContent = 'Open side panel';
  fbBtn.addEventListener('click', () => opts.onSidePanel?.());
  fallback.appendChild(doc.createElement('br'));
  fallback.appendChild(fbBtn);

  const grip = doc.createElement('div');
  grip.className = 'grip';
  grip.title = 'Drag to resize';

  panel.append(bar, frame, fallback, grip);
  root.appendChild(panel);

  const pill = doc.createElement('button');
  pill.className = 'pill';
  pill.setAttribute('aria-label', 'Restore MeetMind panel');
  const pillLogo = doc.createElement('img');
  pillLogo.src = logoUrl; pillLogo.alt = '';
  const pillDot = doc.createElement('span');
  pillDot.className = 'dot';
  const pillText = doc.createElement('span');
  pillText.textContent = 'MeetMind';
  pill.append(pillLogo, pillDot, pillText);
  root.appendChild(pill);
  doc.documentElement.appendChild(host);

  // If the page CSP blocks the extension iframe, say so clearly instead of a blank box.
  let loaded = false;
  frame.addEventListener('load', () => { loaded = true; });
  win.setTimeout(() => { if (!loaded) { frame.style.display = 'none'; fallback.classList.add('show'); } }, 5000);

  let minimized = false;
  const handle: OverlayHandle = {
    host, panel, pill,
    isMinimized: () => minimized,
    minimize: () => { minimized = true; panel.classList.add('min'); pill.classList.add('show'); },
    restore: () => { minimized = false; panel.classList.remove('min'); pill.classList.remove('show'); },
    toggle: () => (minimized ? handle.restore() : handle.minimize()),
    close: () => host.remove(),
  };
  (host as HTMLElement & { __mm?: OverlayHandle }).__mm = handle;

  minBtn.addEventListener('click', handle.minimize);
  closeBtn.addEventListener('click', handle.close);
  sideBtn.addEventListener('click', () => { opts.onSidePanel?.(); handle.minimize(); });
  pill.addEventListener('click', handle.restore);

  // Drag to move (header) and drag corner to resize. Pointer capture keeps it smooth.
  const drag = (el: HTMLElement, mode: 'move' | 'resize') => {
    el.addEventListener('pointerdown', (e: PointerEvent) => {
      if ((e.target as HTMLElement).closest('button')) return;
      e.preventDefault();
      const startX = e.clientX, startY = e.clientY, start = { ...box };
      el.setPointerCapture?.(e.pointerId);
      const move = (ev: PointerEvent) => {
        const dx = ev.clientX - startX, dy = ev.clientY - startY;
        box = clampBox(mode === 'move'
          ? { ...start, left: start.left + dx, top: start.top + dy }
          : { ...start, width: start.width + dx, height: start.height + dy },
          win.innerWidth || vw, win.innerHeight || vh);
        apply();
      };
      const up = () => {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        opts.onBox?.({ ...box });
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
    });
  };
  drag(bar, 'move');
  drag(grip, 'resize');
  bar.addEventListener('dblclick', () => {
    const wide = box.width < 560;
    box = clampBox({ ...box, width: wide ? 640 : 406 }, win.innerWidth || vw, win.innerHeight || vh);
    apply(); opts.onBox?.({ ...box });
  });

  return handle;
}

// Auto-run only as an injected content script (not when imported by tests).
declare const chrome: any;
if (typeof chrome !== 'undefined' && chrome?.runtime?.getURL && typeof document !== 'undefined'
  && !location.protocol.startsWith('chrome-extension')) {
  const openSidePanel = () => { try { chrome.runtime.sendMessage({ type: 'mm-open-sidepanel' }); } catch { /* side panel unavailable */ } };
  const start = (saved: Partial<Box> | null) => createOverlay(
    document, chrome.runtime.getURL('sidepanel.html'), chrome.runtime.getURL('meetmind-logo.png'),
    { onSidePanel: openSidePanel, saved, onBox: (b) => { try { chrome.storage?.local?.set({ mm_overlay_box: b }); } catch { /* ignore */ } } });
  try {
    chrome.storage?.local?.get('mm_overlay_box', (r: any) => start(r?.mm_overlay_box ?? null));
  } catch { start(null); }
}
