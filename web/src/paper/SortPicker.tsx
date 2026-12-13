import { useEffect, useLayoutEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { IconCheck, IconChevronDown } from "../icons";

interface PickerProps {
  kind?: "sort" | "language" | "lens";
  options: readonly (readonly [string, string])[];
  value: string;
  onChange: (value: string) => void;
}

export default function PaperPicker({ options, value, onChange, kind = "sort" }: PickerProps) {
  const label = kind === "sort" ? "Sort by" : kind === "language" ? "Language" : "Add language lens";
  const search = useRef({ text: "", time: 0 });
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const current = options.find(([v]) => v === value);

  const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);

  // Keep the list in the top layer so the scrollable lens strip cannot clip it.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!open || !menu || !trigger) return;
    menu.showPopover?.();
    const position = () => {
      const rect = trigger.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const up = below < Math.min(menu.scrollHeight, 260) && above > below;
      menu.style.minWidth = `${Math.max(160, rect.width)}px`;
      menu.style.maxHeight = `min(42vh, 360px, ${Math.max(0, up ? above : below)}px)`;
      const left = kind === "sort" ? rect.right - menu.offsetWidth : rect.left;
      menu.style.left = `${Math.max(8, Math.min(left, document.documentElement.clientWidth - menu.offsetWidth - 8))}px`;
      menu.style.top = `${up ? rect.top - menu.offsetHeight - 5 : rect.bottom + 5}px`;
    };
    position();
    const list = items();
    (list.find((b) => b.dataset.value === value) ?? list[0])?.focus();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      menu.hidePopover?.();
    };
  }, [open, value, kind]);

  // outside pointer press dismisses without stealing focus
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key === "Tab") {
      close();
      return;
    }
    if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.stopPropagation();
      const now = Date.now();
      const text = (now - search.current.time < 650 ? search.current.text : "") + e.key.toLowerCase();
      search.current = { text, time: now };
      items().find((b) => b.textContent?.trim().toLowerCase().startsWith(text))?.focus();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const list = items();
    if (list.length === 0) return;
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === "Home" ? 0
        : e.key === "End" ? list.length - 1
          : (i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length;
    list[next].focus();
  };

  return (
    <div className={`sort-picker picker-${kind}${open ? " open" : ""}`} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="sort-picker-trigger"
        aria-haspopup="menu"
        aria-label={kind === "lens" ? label : undefined}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {kind !== "lens" && <span className="sort-picker-label">{label}</span>}
        <b className="sort-picker-value">{kind === "lens" ? "+ Language" : current?.[1] ?? value}</b>
        <IconChevronDown size={14} className="sort-picker-chev" />
      </button>
      {open && (
        <div
          id={menuId}
          ref={menuRef}
          className="sort-picker-menu"
          popover="manual"
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKey}
        >
          {options.map(([v, label]) => {
            const selected = v === value;
            return (
              <button
                key={v}
                type="button"
                data-value={v}
                className={`sort-picker-option${selected ? " selected" : ""}`}
                role={kind === "lens" ? "menuitem" : "menuitemradio"}
                aria-checked={kind === "lens" ? undefined : selected}
                tabIndex={-1}
                onClick={() => {
                  close();
                  if (!selected) onChange(v);
                }}
              >
                <span>{label}</span>
                <span className="sort-picker-check" aria-hidden="true">
                  {selected && <IconCheck size={14} />}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
