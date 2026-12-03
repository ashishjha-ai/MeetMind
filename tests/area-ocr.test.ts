import { describe, it, expect, vi, afterEach } from 'vitest';
import { cropBox, pickRegion } from '../src/services/tabtext';

afterEach(() => vi.unstubAllGlobals());
const chromeStub = (result: unknown, url = 'https://example.com/') => vi.stubGlobal('chrome', {
  tabs: { query: vi.fn(async () => [{ id: 7, url }]) }, scripting: { executeScript: vi.fn(async () => [{ result }]) }, runtime: {},
});

describe('selected-area OCR', () => {
  it('cropBox scales CSS pixels to screenshot pixels (HiDPI / zoom) and stays inside the image', () => {
    expect(cropBox({ x: 100, y: 50, w: 200, h: 80, vw: 1000 }, 2000, 1200)).toEqual({ x: 200, y: 100, w: 400, h: 160 });
    expect(cropBox({ x: 900, y: 10, w: 500, h: 50, vw: 1000 }, 1000, 600)).toEqual({ x: 900, y: 10, w: 100, h: 50 }); // clipped at the edge
    expect(cropBox({ x: -5, y: -5, w: 0, h: 0, vw: 1000 }, 1000, 600)).toMatchObject({ x: 0, y: 0, w: 1, h: 1 });
  });
  it('pickRegion returns the dragged rectangle from the page, null when cancelled', async () => {
    chromeStub({ x: 1, y: 2, w: 30, h: 40, vw: 800 }); expect(await pickRegion()).toEqual({ x: 1, y: 2, w: 30, h: 40, vw: 800 });
    chromeStub(null); expect(await pickRegion()).toBeNull();
  });
  it('refuses browser-internal pages with a clear message and never injects', async () => {
    chromeStub(null, 'chrome://extensions');
    await expect(pickRegion()).rejects.toThrow(/internal pages/); expect((chrome.scripting.executeScript as any)).not.toHaveBeenCalled();
  });
  it('a permission failure becomes an actionable message', async () => {
    chromeStub(null); (chrome.scripting.executeScript as any).mockRejectedValueOnce(new Error('Cannot access contents of the page. Extension manifest must request permission'));
    await expect(pickRegion()).rejects.toThrow(/toolbar icon/);
  });
});
