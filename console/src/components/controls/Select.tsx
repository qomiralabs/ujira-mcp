// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A select in the brand, never the browser's own popup. It follows the
// select-only combobox pattern: focus stays on the box, the list shows which
// option is active, and every key a native select answers works here too.

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';

import { Icon } from '../icons';
import { isPrintable, useLayer, useTypeahead } from './layer';
import { usePlacement } from './position';

export interface Choice<V extends string = string> {
  readonly value: V;
  readonly label: string;
  /** One short line under the label, where the choice needs saying. */
  readonly hint?: string;
}

const PAGE = 10;

export function Select<V extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
  hideLabel = false,
  placeholder = 'Choose one',
}: {
  label: string;
  value: V;
  options: readonly Choice<V>[];
  onChange: (value: V) => void;
  disabled?: boolean;
  /** The label is still read out, but not shown. */
  hideLabel?: boolean;
  placeholder?: string;
}) {
  const id = useId();
  const labelId = `${id}-label`;
  const listId = `${id}-list`;
  const optionId = (i: number) => `${id}-opt-${String(i)}`;
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const layer = useLayer();
  const typeahead = useTypeahead();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const style = usePlacement(open, box, list, { matchWidth: true, maxHeight: 400 });

  const chosen = options.findIndex((o) => o.value === value);
  const last = options.length - 1;

  const show = (at: number) => {
    setActive(Math.max(0, Math.min(at, last)));
    setOpen(true);
  };
  const choose = (at: number) => {
    const o = options[at];
    setOpen(false);
    if (o !== undefined && o.value !== value) onChange(o.value);
  };

  useEffect(() => {
    if (!open) return;
    document.getElementById(`${id}-opt-${String(active)}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, active, id]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target;
      if (!(t instanceof Node)) return;
      if (box.current?.contains(t) === true || list.current?.contains(t) === true) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || options.length === 0) return;
    const labels = options.map((o) => o.label);
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
        e.preventDefault();
        show(Math.max(chosen, 0));
      } else if (e.key === 'Home') {
        e.preventDefault();
        show(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        show(last);
      } else if (isPrintable(e)) {
        const at = typeahead(e.key, labels, Math.max(chosen, 0));
        show(at === -1 ? Math.max(chosen, 0) : at);
      }
      return;
    }
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (e.altKey) break;
        setActive((a) => Math.min(a + 1, last));
        break;
      case 'ArrowUp':
        e.preventDefault();
        if (e.altKey) choose(active);
        else setActive((a) => Math.max(a - 1, 0));
        break;
      case 'Home':
        e.preventDefault();
        setActive(0);
        break;
      case 'End':
        e.preventDefault();
        setActive(last);
        break;
      case 'PageUp':
        e.preventDefault();
        setActive((a) => Math.max(a - PAGE, 0));
        break;
      case 'PageDown':
        e.preventDefault();
        setActive((a) => Math.min(a + PAGE, last));
        break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        choose(active);
        break;
      case 'Escape':
        // Closes the list only, not a dialog it sits in.
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        break;
      case 'Tab':
        choose(active);
        break;
      default:
        if (isPrintable(e)) {
          const at = typeahead(e.key, labels, active);
          if (at !== -1) setActive(at);
        }
    }
  };

  const current = options[chosen];
  return (
    <>
      <label
        id={labelId}
        className={hideLabel ? 'sr-only' : undefined}
        onClick={() => {
          box.current?.focus();
        }}
      >
        {label}
      </label>
      <div
        ref={box}
        id={id}
        role="combobox"
        tabIndex={disabled ? -1 : 0}
        className={`select${open ? ' select-open' : ''}`}
        aria-labelledby={labelId}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? optionId(active) : undefined}
        aria-disabled={disabled ? true : undefined}
        onClick={() => {
          if (disabled) return;
          if (open) setOpen(false);
          else show(Math.max(chosen, 0));
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          setOpen(false);
        }}
      >
        <span className={`select-value${current === undefined ? ' select-placeholder' : ''}`}>
          {current?.label ?? placeholder}
        </span>
        <Icon name="chevron" size={16} />
      </div>
      {open
        ? createPortal(
            <ul
              ref={list}
              id={listId}
              role="listbox"
              aria-labelledby={labelId}
              tabIndex={-1}
              className="pop listbox"
              style={style}
              onMouseDown={(e) => {
                // Keeps focus on the box while an option is picked.
                e.preventDefault();
              }}
            >
              {options.map((o, i) => (
                <li
                  key={o.value}
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === chosen}
                  className={`option${i === active ? ' option-active' : ''}`}
                  onPointerMove={() => {
                    if (i !== active) setActive(i);
                  }}
                  onClick={() => {
                    choose(i);
                  }}
                >
                  <span className="option-mark" aria-hidden="true">
                    {i === chosen ? <Icon name="check" size={16} /> : null}
                  </span>
                  <span className="option-text">
                    {o.label}
                    {o.hint === undefined ? null : <span className="option-hint">{o.hint}</span>}
                  </span>
                </li>
              ))}
            </ul>,
            layer,
          )
        : null}
    </>
  );
}
