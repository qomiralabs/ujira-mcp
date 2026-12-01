// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A button that opens a short list of actions, in the brand. It follows the
// menu button pattern: the arrows move between the items, a letter jumps to
// one, Enter or Space runs it, and Escape or Tab closes the menu.

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { Icon } from '../icons';
import { isPrintable, useLayer, useTypeahead } from './layer';
import { usePlacement } from './position';

export interface MenuItem {
  readonly id: string;
  readonly label: string;
  /** One short line under the label, where the action needs saying. */
  readonly hint?: string;
  /** Set for a choice of one: the item shows whether it is the one chosen. */
  readonly checked?: boolean;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

export function Menu({
  label,
  button,
  buttonClassName = 'btn',
  title,
  items,
  align = 'end',
}: {
  /** What the menu is for; it names the menu for a screen reader. */
  label: string;
  /** What the button shows. */
  button: ReactNode;
  buttonClassName?: string;
  title?: string;
  items: readonly MenuItem[];
  align?: 'start' | 'end';
}) {
  const id = useId();
  const menuId = `${id}-menu`;
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const layer = useLayer();
  const typeahead = useTypeahead();
  const [open, setOpen] = useState(false);
  const [focusAt, setFocusAt] = useState(0);
  const style = usePlacement(open, trigger, menu, { align });
  const last = items.length - 1;

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]')[focusAt]?.focus();
  }, [open, focusAt]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target;
      if (!(t instanceof Node)) return;
      if (trigger.current?.contains(t) === true || menu.current?.contains(t) === true) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  const show = (at: number) => {
    setFocusAt(at);
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };

  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setFocusAt((a) => (a >= last ? 0 : a + 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setFocusAt((a) => (a <= 0 ? last : a - 1));
        break;
      case 'Home':
        e.preventDefault();
        setFocusAt(0);
        break;
      case 'End':
        e.preventDefault();
        setFocusAt(last);
        break;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        close();
        break;
      case 'Tab':
        // Focus goes back to the button first, so Tab carries on from there.
        close();
        break;
      default:
        if (isPrintable(e)) {
          const at = typeahead(
            e.key,
            items.map((i) => i.label),
            focusAt,
          );
          if (at !== -1) setFocusAt(at);
        }
    }
  };

  return (
    <>
      <button
        ref={trigger}
        id={id}
        type="button"
        className={buttonClassName}
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          if (open) setOpen(false);
          else
            show(
              Math.max(
                items.findIndex((i) => i.checked === true),
                0,
              ),
            );
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            show(0);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            show(last);
          }
        }}
      >
        {button}
      </button>
      {open
        ? createPortal(
            <div
              ref={menu}
              id={menuId}
              role="menu"
              aria-label={label}
              className="pop menu"
              style={style}
              onKeyDown={onMenuKey}
              onBlur={(e) => {
                const next = e.relatedTarget;
                if (next instanceof Node && menu.current?.contains(next) === true) return;
                if (next instanceof Node && trigger.current?.contains(next) === true) return;
                setOpen(false);
              }}
            >
              {items.map((item, i) => (
                <button
                  key={item.id}
                  type="button"
                  role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
                  aria-checked={item.checked}
                  tabIndex={-1}
                  disabled={item.disabled}
                  className="option menu-item"
                  onPointerMove={(e) => {
                    if (i !== focusAt) setFocusAt(i);
                    e.currentTarget.focus();
                  }}
                  onClick={() => {
                    close();
                    item.onSelect();
                  }}
                >
                  <span className="option-mark" aria-hidden="true">
                    {item.checked === true ? <Icon name="check" size={16} /> : null}
                  </span>
                  <span className="option-text">
                    {item.label}
                    {item.hint === undefined ? null : (
                      <span className="option-hint">{item.hint}</span>
                    )}
                  </span>
                </button>
              ))}
            </div>,
            layer,
          )
        : null}
    </>
  );
}
