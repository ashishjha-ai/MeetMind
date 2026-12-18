// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import GlassSelect from '../src/sidepanel/components/GlassSelect';

const OPTS = [
  { value: '', label: 'No translation' },
  { value: 'English', label: '→ English' },
  { value: 'Hindi', label: '→ Hindi' },
  { value: 'Hinglish (Roman script)', label: '→ Hinglish' },
];
afterEach(() => cleanup());

describe('GlassSelect (frosted dropdown, no native select popup)', () => {
  it('opens a glass listbox, marks the selected item, and picks on click', () => {
    const onChange = vi.fn();
    render(<GlassSelect ariaLabel="Translate to" value="Hindi" options={OPTS} onChange={onChange} />);
    const btn = screen.getByRole('button', { name: /Translate to/ });
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(btn);
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    const hindi = screen.getByRole('option', { name: /Hindi/ });
    expect(hindi.getAttribute('aria-selected')).toBe('true');
    expect(hindi.textContent).toContain('✓');
    fireEvent.click(screen.getByRole('option', { name: /Hinglish/ }));
    expect(onChange).toHaveBeenCalledWith('Hinglish (Roman script)');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('keyboard: arrows move, Enter picks, Esc closes without picking', () => {
    const onChange = vi.fn();
    render(<GlassSelect ariaLabel="Translate to" value="" options={OPTS} onChange={onChange} />);
    const btn = screen.getByRole('button', { name: /Translate to/ });
    fireEvent.keyDown(btn, { key: 'ArrowDown' });           // opens
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.keyDown(btn, { key: 'ArrowDown' });           // No translation -> English
    fireEvent.keyDown(btn, { key: 'ArrowDown' });           // -> Hindi
    fireEvent.keyDown(btn, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('Hindi');
    fireEvent.click(btn);
    fireEvent.keyDown(btn, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('closes on outside click and respects disabled', () => {
    const onChange = vi.fn();
    const { rerender } = render(<div><GlassSelect ariaLabel="Translate to" value="" options={OPTS} onChange={onChange} /><p>outside</p></div>);
    fireEvent.click(screen.getByRole('button', { name: /Translate to/ }));
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.mouseDown(screen.getByText('outside'));
    expect(screen.queryByRole('listbox')).toBeNull();
    rerender(<GlassSelect ariaLabel="Translate to" value="" options={OPTS} onChange={onChange} disabled />);
    fireEvent.click(screen.getByRole('button', { name: /Translate to/ }));
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('no native <select> remains anywhere in the panel UI', () => {
    for (const f of ['src/sidepanel/App.tsx', 'src/sidepanel/components/Tools.tsx', 'src/sidepanel/components/Settings.tsx', 'src/sidepanel/components/Chat.tsx']) {
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/<select[\s>]/);
    }
  });
});
