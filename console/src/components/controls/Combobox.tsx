// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A select you can type into, for lists long enough to search: typing narrows
// the list, the arrows move through what is left and Enter picks. It follows
// the editable combobox pattern with list autocomplete.

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';

import { Icon } from '../icons';
import type { Choice } from './Select';
import { useLayer } from './layer';
import { usePlacement } from './position';

export function matches<V extends string>(options: readonly Choice<V>[], text: string) {
  const q = text.trim().toLowerCase();
  if (q === '') return options;
  return options.filter((o) => o.label.toLowerCase().includes(q));
}

export function Combobox<V extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
  placeholder,
  noMatch = 'Nothing matches',
}: {
  label: string;
  value: V;
  options: readonly Choice<V>[];
  onChange: (value: V) => void;
  disabled?: boolean;
  placeholder?: string;
  noMatch?: string;
}) {
  const id = useId();
  const listId = `${id}-list`;
  const optionId = (i: number) => `${id}-opt-${String(i)}`;
  const input = useRef<HTMLInputElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const layer = useLayer();
  const chosenLabel = options.find((o) => o.value === value)?.label ?? '';
  const [text, setText] = useState(chosenLabel);
  const [typed, setTyped] = useState(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const style = usePlacement(open, input, pop, { matchWidth: true, maxHeight: 320 });

  const shown = typed ? matches(options, text) : options;
  const last = shown.length - 1;

  // A choice made elsewhere, a reload or a cleared filter, shows in the box.
  useEffect(() => {
    if (!open) setText(chosenLabel);
  }, [chosenLabel, open]);

  useEffect(() => {
    if (!open || active < 0) return;
    document.getElementById(`${id}-opt-${String(active)}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, active, id]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target;
      if (!(t instanceof Node)) return;
      if (input.current?.contains(t) === true || pop.current?.contains(t) === true) return;
      close();
    };
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('pointerdown', onDown);
    };
  });

  function close() {
    setOpen(false);
    setTyped(false);
    setActive(-1);
    setText(chosenLabel);
  }

  const show = (at: number) => {
    setOpen(true);
    setActive(at);
  };

  const choose = (o: Choice<V> | undefined) => {
    if (o === undefined) return;
    setOpen(false);
    setTyped(false);
    setActive(-1);
    setText(o.label);
    if (o.value !== value) onChange(o.value);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (!open) {
          const at = shown.findIndex((o) => o.value === value);
          show(e.altKey ? -1 : Math.max(at, 0));
        } else if (shown.length > 0) {
          setActive((a) => (a >= last ? 0 : a + 1));
        }
        break;
      case 'ArrowUp':
        e.preventDefault();
        if (!open) show(last);
        else if (e.altKey) close();
        else if (shown.length > 0) setActive((a) => (a <= 0 ? last : a - 1));
        break;
      case 'Enter':
        if (open) {
          e.preventDefault();
          if (active >= 0) choose(shown[active]);
          else if (shown.length === 1) choose(shown[0]);
        }
        break;
      case 'Escape':
        if (open || text !== chosenLabel) {
          // Closes the list only, not a dialog it sits in.
          e.preventDefault();
          e.stopPropagation();
          close();
        }
        break;
      default:
    }
  };

  const count = shown.length === 1 ? '1 match' : `${String(shown.length)} matches`;
  return (
    <>
      <label htmlFor={id}>{label}</label>
      <div className={`combo${open ? ' select-open' : ''}`}>
        <input
          ref={input}
          id={id}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open && shown.length > 0 ? listId : undefined}
          aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          placeholder={placeholder}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setTyped(true);
            show(e.target.value.trim() === '' ? -1 : 0);
          }}
          onFocus={(e) => {
            e.target.select();
          }}
          onClick={() => {
            if (!open)
              show(
                Math.max(
                  shown.findIndex((o) => o.value === value),
                  0,
                ),
              );
          }}
          onKeyDown={onKeyDown}
          onBlur={close}
        />
        <Icon name="chevron" size={16} />
      </div>
      <span className="sr-only" aria-live="polite">
        {open && typed ? (shown.length === 0 ? noMatch : count) : ''}
      </span>
      {open
        ? createPortal(
            <div
              ref={pop}
              className="pop listbox"
              style={style}
              onMouseDown={(e) => {
                // Keeps focus in the box while an option is picked.
                e.preventDefault();
              }}
            >
              {shown.length === 0 ? (
                <p className="listbox-empty">{noMatch}</p>
              ) : (
                <ul id={listId} role="listbox" aria-label={label} className="listbox-list">
                  {shown.map((o, i) => (
                    <li
                      key={o.value}
                      id={optionId(i)}
                      role="option"
                      aria-selected={o.value === value}
                      className={`option${i === active ? ' option-active' : ''}`}
                      onPointerMove={() => {
                        if (i !== active) setActive(i);
                      }}
                      onClick={() => {
                        choose(o);
                      }}
                    >
                      <span className="option-mark" aria-hidden="true">
                        {o.value === value ? <Icon name="check" size={16} /> : null}
                      </span>
                      <span className="option-text">
                        {o.label}
                        {o.hint === undefined ? null : (
                          <span className="option-hint">{o.hint}</span>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>,
            layer,
          )
        : null}
    </>
  );
}
