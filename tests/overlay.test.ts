// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { createOverlay, HOST_ID } from '../src/overlay/overlay';

const ptr = (type: string, x: number, y: number) =>
  new window.MouseEvent(type, { bubbles: true, clientX: x, clientY: y }) as PointerEvent;

describe('floating overlay shell', () => {
  beforeEach(() => { document.body.innerHTML = ''; document.getElementById(HOST_ID)?.remove(); });

  it('creates a shadow-DOM glass panel with the extension page in an iframe', () => {
    const h = createOverlay(document, 'chrome-extension://x/sidepanel.html', 'logo.png');
    expect(document.getElementById(HOST_ID)).toBe(h.host);
    const root = h.host.shadowRoot!;
    expect(root.querySelector('iframe')?.getAttribute('src')).toContain('sidepanel.html');
    expect(root.querySelector('style')?.textContent).toContain('backdrop-filter: blur');
    expect(h.isMinimized()).toBe(false);
  });

  it('minimizes to a pill and restores; second injection toggles', () => {
    const h = createOverlay(document, 'u', 'l');
    h.minimize();
    expect(h.isMinimized()).toBe(true);
    expect(h.pill.classList.contains('show')).toBe(true);
    h.pill.click();
    expect(h.isMinimized()).toBe(false);
    const again = createOverlay(document, 'u', 'l'); // toolbar click again
    expect(again).toBe(h);
    expect(h.isMinimized()).toBe(true);
  });

  it('dragging the header moves it and dragging the corner resizes it (clamped)', () => {
    const boxes: unknown[] = [];
    const h = createOverlay(document, 'u', 'l', { onBox: (b) => boxes.push(b) });
    const root = h.host.shadowRoot!;
    const bar = root.querySelector('.bar') as HTMLElement;
    const left0 = parseInt(h.panel.style.left), top0 = parseInt(h.panel.style.top);
    bar.dispatchEvent(ptr('pointerdown', 100, 100));
    bar.dispatchEvent(ptr('pointermove', 60, 140));
    bar.dispatchEvent(ptr('pointerup', 60, 140));
    expect(parseInt(h.panel.style.left)).toBe(left0 - 40);
    expect(parseInt(h.panel.style.top)).toBe(top0 + 40);

    const grip = root.querySelector('.grip') as HTMLElement;
    const w0 = parseInt(h.panel.style.width);
    grip.dispatchEvent(ptr('pointerdown', 100, 100));
    grip.dispatchEvent(ptr('pointermove', 160, 100));
    grip.dispatchEvent(ptr('pointerup', 160, 100));
    expect(parseInt(h.panel.style.width)).toBe(w0 + 60);
    expect(boxes.length).toBe(2); // position/size saved for next time
  });

  it('close removes it from the page', () => {
    const h = createOverlay(document, 'u', 'l');
    h.close();
    expect(document.getElementById(HOST_ID)).toBeNull();
  });
});
