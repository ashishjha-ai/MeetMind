import { useEffect, useId, useRef, useState } from 'react';

export interface GlassOption { value: string; label: string }

/**
 * Frosted-glass dropdown that replaces the native <select>. The OS popup is a
 * plain white boxy menu that clashes with the glass panel (Ashu: "kitna
 * bhadda lag raha"), so the menu is rendered inside the panel instead:
 * pill trigger, blurred glass menu, big rounded corners, check on the
 * selected item, keyboard support, closes on outside click / Esc.
 */
export default function GlassSelect(props: {
  id?: string;
  value: string;
  options: GlassOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
}) {
  const { value, options, onChange, disabled, ariaLabel, className } = props;
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const selected = options.find((o) => o.value === value) ?? options[0];
  const selectedIdx = Math.max(0, options.findIndex((o) => o.value === value));

  const close = (focusBack = false) => { setOpen(false); if (focusBack) btnRef.current?.focus(); };
  const choose = (i: number) => { const o = options[i]; if (o) { onChange(o.value); close(true); } };

  const toggle = () => {
    if (disabled) return;
    if (!open) {
      // Open upward when there is not enough room below (keeps the menu
      // inside the overlay instead of spilling past its bottom edge).
      const r = btnRef.current?.getBoundingClientRect();
      setUp(!!r && window.innerHeight - r.bottom < 280 && r.top > 280);
      setActive(selectedIdx);
    }
    setOpen(!open);
  };

  // Close on outside click.
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (!rootRef.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  // Keep the highlighted item visible in long lists.
  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active]);

  const onKey = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) { e.preventDefault(); toggle(); }
      return;
    }
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); setActive((a) => Math.min(options.length - 1, a + 1)); break;
      case 'ArrowUp': e.preventDefault(); setActive((a) => Math.max(0, a - 1)); break;
      case 'Home': e.preventDefault(); setActive(0); break;
      case 'End': e.preventDefault(); setActive(options.length - 1); break;
      case 'Enter': case ' ': e.preventDefault(); choose(active); break;
      case 'Escape': e.preventDefault(); close(true); break;
      case 'Tab': setOpen(false); break;
    }
  };

  return (
    <div ref={rootRef} className={`glass-select ${className ?? ''}`}>
      <button
        ref={btnRef} type="button" id={props.id} disabled={disabled}
        className="glass-select-btn" aria-haspopup="listbox" aria-expanded={open}
        aria-controls={listId} aria-label={ariaLabel} onClick={toggle} onKeyDown={onKey}
      >
        <span className="glass-select-label">{selected?.label ?? ''}</span>
        <span className={`glass-select-chev ${open ? 'open' : ''}`} aria-hidden>▾</span>
      </button>
      {open && (
        <div ref={menuRef} id={listId} role="listbox" aria-label={ariaLabel}
          className={`glass-select-menu ${up ? 'up' : ''}`}>
          {options.map((o, i) => (
            <button
              key={o.value + ':' + i} type="button" role="option" data-idx={i}
              aria-selected={o.value === value}
              className={`glass-select-item ${i === active ? 'active' : ''} ${o.value === value ? 'selected' : ''}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(i)}
            >
              <span className="glass-select-check" aria-hidden>{o.value === value ? '✓' : ''}</span>
              <span>{o.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
