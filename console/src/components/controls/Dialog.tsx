// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The one modal the dashboard uses, as a centred dialog or a sheet from the
// right edge. It follows the modal dialog pattern: focus moves in when it
// opens, Tab stays inside, Escape closes it, the page under it is inert, and
// focus goes back to what opened it.

import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';

import { LayerContext, isTopModal, popModal, pushModal, tabbables, trapTab } from './layer';

export interface DialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /** The id of the heading that names the dialog. */
  readonly labelledBy: string;
  readonly describedBy?: string;
  /** `alertdialog` for a question that needs an answer before going on. */
  readonly role?: 'dialog' | 'alertdialog';
  /** A centred dialog, or a sheet along the right edge. */
  readonly variant?: 'center' | 'side';
  readonly className?: string;
  /** False while something is in flight: Escape and the backdrop do nothing. */
  readonly dismissible?: boolean;
  readonly closeOnBackdrop?: boolean;
  /** Where focus lands: the first control, the dialog itself, or a given element. */
  readonly initialFocus?: 'first' | 'dialog' | RefObject<HTMLElement | null>;
  readonly children: ReactNode;
}

export function Dialog(props: DialogProps) {
  return props.open ? <OpenDialog {...props} /> : null;
}

function OpenDialog({
  onClose,
  labelledBy,
  describedBy,
  role = 'dialog',
  variant = 'center',
  className,
  dismissible = true,
  closeOnBackdrop = false,
  initialFocus = 'first',
  children,
}: DialogProps) {
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const pressedBackdrop = useRef(false);
  const focusAt = useRef(initialFocus);
  const setOverlay = useCallback((el: HTMLDivElement | null) => {
    overlay.current = el;
    setLayer(el);
  }, []);

  useEffect(() => {
    const el = overlay.current;
    const box = panel.current;
    if (el === null || box === null) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    pushModal(el);
    const want = focusAt.current;
    const target =
      want === 'dialog'
        ? box
        : want === 'first'
          ? (tabbables(box)[0] ?? box)
          : (want.current ?? box);
    target.focus({ preventScroll: true });
    return () => {
      popModal(el);
      if (opener?.isConnected === true) opener.focus({ preventScroll: true });
    };
  }, []);

  // When the control that had focus goes away, say a button that is replaced
  // by its result, focus falls to the page. Escape and Tab still belong to
  // the dialog on top, as they would with focus inside it.
  const latest = useRef({ onClose, dismissible });
  useEffect(() => {
    latest.current = { onClose, dismissible };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = overlay.current;
      const box = panel.current;
      if (e.defaultPrevented || el === null || box === null || !isTopModal(el)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (latest.current.dismissible) latest.current.onClose();
      } else if (e.key === 'Tab') {
        trapTab(e, box);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  return createPortal(
    <div
      ref={setOverlay}
      className={`overlay overlay-${variant}`}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          if (dismissible) onClose();
          return;
        }
        const box = panel.current;
        if (box !== null && e.target instanceof Node && box.contains(e.target)) trapTab(e, box);
      }}
      onPointerDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        // Only a press that starts and ends on the backdrop closes it.
        const both = pressedBackdrop.current && e.target === e.currentTarget;
        pressedBackdrop.current = false;
        if (both && closeOnBackdrop && dismissible) onClose();
      }}
    >
      <div
        ref={panel}
        role={role}
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        tabIndex={-1}
        className={className ?? (variant === 'side' ? 'sheet' : 'dialog')}
      >
        <LayerContext.Provider value={layer}>{children}</LayerContext.Provider>
      </div>
    </div>,
    document.body,
  );
}
