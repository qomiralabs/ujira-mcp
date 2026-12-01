// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Picking a day, or a range of days, on a calendar in the brand, never the
// browser's own date input. It follows the date picker dialog pattern: the
// button opens a small dialog, the days are a grid the arrows move through,
// Page Up and Page Down change the month, and Escape closes it unchanged.

import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';

import { Icon } from '../icons';
import {
  WEEKDAYS,
  addDays,
  addMonths,
  endOfWeek,
  longDay,
  monthGrid,
  monthName,
  rangeText,
  sameMonth,
  shortDay,
  startOfMonth,
  startOfWeek,
  today as todayOf,
} from './dates';
import { trapTab, useLayer } from './layer';
import { usePlacement } from './position';

export interface DayRange {
  readonly from: string | null;
  readonly to: string | null;
}

/**
 * One month of days as a grid. `focus` is the day the keyboard is on; the
 * month shown is always the one it is in.
 */
export function Calendar({
  focus,
  onFocus,
  isSelected,
  edge,
  onPick,
  onHover,
  today,
  autoFocus = false,
}: {
  focus: string;
  onFocus: (day: string) => void;
  isSelected: (day: string) => boolean;
  /** Marks the first and last day of a range. */
  edge?: (day: string) => 'start' | 'end' | 'both' | null;
  onPick: (day: string) => void;
  onHover?: (day: string | null) => void;
  today: string;
  autoFocus?: boolean;
}) {
  const id = useId();
  const titleId = `${id}-title`;
  const grid = useRef<HTMLTableElement>(null);
  // Set when a key moves the day, so focus follows it into the grid.
  const follow = useRef(autoFocus);

  useEffect(() => {
    if (!follow.current) return;
    follow.current = false;
    grid.current?.querySelector<HTMLElement>(`[data-day="${focus}"]`)?.focus();
  }, [focus]);

  const move = (day: string) => {
    follow.current = true;
    onFocus(day);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTableElement>) => {
    const steps: Record<string, () => string> = {
      ArrowLeft: () => addDays(focus, -1),
      ArrowRight: () => addDays(focus, 1),
      ArrowUp: () => addDays(focus, -7),
      ArrowDown: () => addDays(focus, 7),
      Home: () => startOfWeek(focus),
      End: () => endOfWeek(focus),
      PageUp: () => addMonths(focus, e.shiftKey ? -12 : -1),
      PageDown: () => addMonths(focus, e.shiftKey ? 12 : 1),
    };
    const step = steps[e.key];
    if (step !== undefined) {
      e.preventDefault();
      move(step());
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onPick(focus);
    }
  };

  return (
    <div className="cal">
      <div className="cal-head">
        <button
          type="button"
          className="btn-icon btn-icon-sm"
          onClick={() => {
            onFocus(addMonths(focus, -1));
          }}
        >
          <Icon name="back" size={16} />
          <span className="sr-only">Previous month</span>
        </button>
        <p id={titleId} className="cal-title" aria-live="polite">
          {monthName(focus)}
        </p>
        <button
          type="button"
          className="btn-icon btn-icon-sm"
          onClick={() => {
            onFocus(addMonths(focus, 1));
          }}
        >
          <Icon name="arrow" size={16} />
          <span className="sr-only">Next month</span>
        </button>
      </div>
      <table
        ref={grid}
        role="grid"
        className="cal-grid"
        aria-labelledby={titleId}
        onKeyDown={onKeyDown}
        onMouseLeave={() => onHover?.(null)}
      >
        <thead>
          <tr>
            {WEEKDAYS.map(([short, long]) => (
              <th key={short} scope="col" abbr={long}>
                {short}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {monthGrid(focus).map((week) => (
            <tr key={week[0]}>
              {week.map((day) => {
                if (!sameMonth(day, focus))
                  return <td key={day} role="gridcell" className="cal-out" />;
                const mark = edge?.(day) ?? null;
                const classes = [
                  'cal-day',
                  isSelected(day) ? 'cal-in' : '',
                  mark === 'start' || mark === 'both' ? 'cal-start' : '',
                  mark === 'end' || mark === 'both' ? 'cal-end' : '',
                  day === today ? 'cal-today' : '',
                ].filter((c) => c !== '');
                return (
                  <td
                    key={day}
                    role="gridcell"
                    data-day={day}
                    tabIndex={day === focus ? 0 : -1}
                    aria-selected={isSelected(day)}
                    aria-current={day === today ? 'date' : undefined}
                    aria-label={longDay(day)}
                    className={classes.join(' ')}
                    onClick={() => {
                      onFocus(day);
                      onPick(day);
                    }}
                    onPointerEnter={() => onHover?.(day)}
                  >
                    <span aria-hidden="true">{Number(day.slice(8))}</span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The small dialog a date button opens, kept on screen and holding focus. */
function DatePop({
  anchor,
  label,
  onClose,
  children,
}: {
  anchor: RefObject<HTMLElement | null>;
  label: string;
  onClose: (refocus: boolean) => void;
  children: ReactNode;
}) {
  const pop = useRef<HTMLDivElement>(null);
  const layer = useLayer();
  const style = usePlacement(true, anchor, pop, { align: 'start', sheetUnder: 560 });

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target;
      if (!(t instanceof Node)) return;
      if (anchor.current?.contains(t) === true || pop.current?.contains(t) === true) return;
      onClose(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('pointerdown', onDown);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div
      ref={pop}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      className="pop date-pop"
      style={style}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose(true);
          return;
        }
        if (pop.current !== null) trapTab(e, pop.current);
      }}
    >
      {children}
    </div>,
    layer,
  );
}

function DateButton({
  id,
  labelId,
  open,
  text,
  empty,
  button,
  onClick,
}: {
  id: string;
  labelId: string;
  open: boolean;
  text: string;
  empty: boolean;
  button: RefObject<HTMLButtonElement | null>;
  onClick: () => void;
}) {
  return (
    <button
      ref={button}
      id={id}
      type="button"
      className={`select date-button${open ? ' select-open' : ''}`}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-labelledby={`${labelId} ${id}-value`}
      onClick={onClick}
    >
      <span id={`${id}-value`} className={`select-value${empty ? ' select-placeholder' : ''}`}>
        {text}
      </span>
      <Icon name="calendar" size={16} />
    </button>
  );
}

/** One day, or none. */
export function DatePicker({
  label,
  value,
  onChange,
  placeholder = 'Any day',
  now,
}: {
  label: string;
  value: string | null;
  onChange: (day: string | null) => void;
  placeholder?: string;
  /** Today, for tests. */
  now?: string;
}) {
  const id = useId();
  const labelId = `${id}-label`;
  const button = useRef<HTMLButtonElement>(null);
  const today = now ?? todayOf();
  const [open, setOpen] = useState(false);
  const [focus, setFocus] = useState(value ?? today);

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  };

  return (
    <>
      <label id={labelId} htmlFor={id}>
        {label}
      </label>
      <DateButton
        id={id}
        labelId={labelId}
        open={open}
        text={value === null ? placeholder : shortDay(value)}
        empty={value === null}
        button={button}
        onClick={() => {
          if (open) {
            setOpen(false);
            return;
          }
          setFocus(value ?? today);
          setOpen(true);
        }}
      />
      {open ? (
        <DatePop anchor={button} label={`Choose ${label.toLowerCase()}`} onClose={close}>
          <Calendar
            focus={focus}
            onFocus={setFocus}
            isSelected={(d) => d === value}
            onPick={(d) => {
              onChange(d);
              close(true);
            }}
            today={today}
            autoFocus
          />
          <div className="date-foot">
            <button
              type="button"
              className="btn btn-small btn-ghost"
              onClick={() => {
                onChange(null);
                close(true);
              }}
            >
              Clear
            </button>
          </div>
        </DatePop>
      ) : null}
    </>
  );
}

function order(a: string, b: string): DayRange {
  return a <= b ? { from: a, to: b } : { from: b, to: a };
}

/** A first and a last day, either of which may be left open. */
export function DateRangePicker({
  label,
  value,
  onChange,
  placeholder = 'Any time',
  now,
}: {
  label: string;
  value: DayRange;
  onChange: (range: DayRange) => void;
  placeholder?: string;
  /** Today, for tests. */
  now?: string;
}) {
  const id = useId();
  const labelId = `${id}-label`;
  const button = useRef<HTMLButtonElement>(null);
  const today = now ?? todayOf();
  const [open, setOpen] = useState(false);
  const [focus, setFocus] = useState(value.from ?? value.to ?? today);
  // The first day, once picked, while the last is still to come.
  const [anchor, setAnchor] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);

  const close = (refocus: boolean) => {
    setOpen(false);
    setAnchor(null);
    setHover(null);
    if (refocus) button.current?.focus();
  };
  const apply = (range: DayRange) => {
    onChange(range);
    close(true);
  };

  // While the last day is being chosen, the range follows the pointer or the keyboard.
  const shown: DayRange = anchor === null ? value : order(anchor, hover ?? focus);
  const inRange = (d: string) =>
    shown.from !== null && shown.to !== null
      ? d >= shown.from && d <= shown.to
      : d === shown.from || d === shown.to;
  const edge = (d: string) => {
    const start = d === shown.from;
    const end = d === shown.to;
    return start && end ? 'both' : start ? 'start' : end ? 'end' : null;
  };

  const presets: { label: string; range: DayRange }[] = [
    { label: 'Last 7 days', range: { from: addDays(today, -6), to: today } },
    { label: 'Last 30 days', range: { from: addDays(today, -29), to: today } },
    { label: 'This month', range: { from: startOfMonth(today), to: today } },
  ];

  return (
    <>
      <label id={labelId} htmlFor={id}>
        {label}
      </label>
      <DateButton
        id={id}
        labelId={labelId}
        open={open}
        text={rangeText(value.from, value.to, placeholder)}
        empty={value.from === null && value.to === null}
        button={button}
        onClick={() => {
          if (open) {
            close(false);
            return;
          }
          setFocus(value.from ?? value.to ?? today);
          setOpen(true);
        }}
      />
      {open ? (
        <DatePop anchor={button} label={`Choose ${label.toLowerCase()}`} onClose={close}>
          <Calendar
            focus={focus}
            onFocus={setFocus}
            isSelected={inRange}
            edge={edge}
            onPick={(d) => {
              if (anchor === null) {
                setAnchor(d);
                setHover(null);
              } else apply(order(anchor, d));
            }}
            onHover={setHover}
            today={today}
            autoFocus
          />
          <p className="date-status" aria-live="polite">
            {anchor === null
              ? 'Pick the first day'
              : `From ${shortDay(anchor)}. Now pick the last day`}
          </p>
          <div className="date-presets" role="group" aria-label="Quick ranges">
            {presets.map((p) => (
              <button
                key={p.label}
                type="button"
                className="btn btn-small"
                onClick={() => {
                  apply(p.range);
                }}
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="date-foot">
            <button
              type="button"
              className="btn btn-small btn-ghost"
              onClick={() => {
                apply({ from: null, to: null });
              }}
            >
              Clear
            </button>
            <button
              type="button"
              className="btn btn-small btn-primary"
              onClick={() => {
                apply(anchor === null ? value : { from: anchor, to: null });
              }}
            >
              Done
            </button>
          </div>
        </DatePop>
      ) : null}
    </>
  );
}
