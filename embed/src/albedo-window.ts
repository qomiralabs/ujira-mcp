// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Albedo signs in its own window on albedo.link. A browser opens a window
// only straight from a click, and when it refuses, or the person closes the
// window, Albedo's library waits forever: its promise never settles. This
// watches the window Albedo opens, so the person always hears back within a
// few seconds instead of watching a spinner.

export type AlbedoWindowProblem = 'blocked' | 'closed';

/** Albedo's window did not open, or closed before Albedo answered. */
export class AlbedoWindowError extends Error {
  readonly problem: AlbedoWindowProblem;

  constructor(problem: AlbedoWindowProblem, message: string) {
    super(message);
    this.name = 'AlbedoWindowError';
    this.problem = problem;
  }
}

/** The parts of the page's window the watch uses, so a test can stand in for it. */
export interface WindowHost {
  open: (url?: string | URL, target?: string, features?: string) => Window | null;
  addEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void;
  removeEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void;
}

export interface WatchTimes {
  /** How often to look whether the window is still open. */
  readonly pollMs: number;
  /** How long a closed window has to deliver its answer before it counts as lost. */
  readonly graceMs: number;
  /** With no window to watch, how long to wait for a first word from albedo.link. */
  readonly helloMs: number;
}

export const WATCH_TIMES: WatchTimes = { pollMs: 400, graceMs: 1500, helloMs: 5000 };

const ALBEDO_ORIGIN = 'https://albedo.link';

/** What Albedo is handed in place of a window the browser refused: closed, and deaf. */
const NO_WINDOW = {
  closed: true,
  postMessage: () => undefined,
  close: () => undefined,
} as unknown as Window;

export interface WatchOptions {
  readonly host?: WindowHost;
  readonly times?: WatchTimes;
  /** The words for each problem. */
  readonly words?: (problem: AlbedoWindowProblem) => string;
}

function defaultWords(problem: AlbedoWindowProblem): string {
  return problem === 'blocked'
    ? 'The browser blocked the Albedo window.'
    : 'The Albedo window closed before it finished.';
}

/**
 * Runs one Albedo call and watches the window it opens. The call runs at
 * once, before anything is awaited, so when this is called from a click the
 * browser still counts the window as opened by that click.
 *
 * Rejects with AlbedoWindowError when the browser hands back no window
 * (blocked), or the window closes and no answer follows within a moment
 * (closed). A window left open has no time limit: the person may be reading.
 * When the call opens no window this can see, it waits a few seconds for
 * albedo.link to say hello, and says blocked if it never does.
 */
export function watchAlbedo<T>(call: () => Promise<T>, options: WatchOptions = {}): Promise<T> {
  const host: WindowHost = options.host ?? window;
  const times = options.times ?? WATCH_TIMES;
  const words = options.words ?? defaultWords;

  // Albedo's library calls window.open itself and keeps the handle to
  // itself, so the handle is caught on the way out for as long as the call
  // runs, and the page's own window.open is put back straight after.
  const caught: { seen: boolean; handle: Window | null } = { seen: false, handle: null };
  const real = host.open;
  let swapped = false;
  try {
    host.open = (...args) => {
      const handle = real.apply(host, args);
      caught.seen = true;
      caught.handle = handle;
      // Albedo keeps a refused window and posts to it once the next Albedo
      // window says hello, which throws on nothing. A closed stand in takes
      // those posts quietly.
      return handle ?? NO_WINDOW;
    };
    swapped = true;
  } catch {
    // A page that froze window.open still gets the hello check below.
  }
  let answer: Promise<T>;
  try {
    answer = call();
  } catch (error) {
    answer = Promise.reject(error instanceof Error ? error : new Error(String(error)));
  } finally {
    if (swapped) host.open = real;
  }
  const { seen, handle } = caught;

  let poll: ReturnType<typeof setInterval> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hello = (event: MessageEvent) => {
    if (event.origin !== ALBEDO_ORIGIN) return;
    clearTimeout(timer);
    host.removeEventListener('message', hello);
  };
  const stop = () => {
    clearInterval(poll);
    clearTimeout(timer);
    host.removeEventListener('message', hello);
  };

  const watch = new Promise<never>((_resolve, reject) => {
    const fail = (problem: AlbedoWindowProblem) => {
      reject(new AlbedoWindowError(problem, words(problem)));
    };
    if (!seen) {
      host.addEventListener('message', hello);
      timer = setTimeout(() => {
        fail('blocked');
      }, times.helloMs);
      return;
    }
    if (handle === null) {
      fail('blocked');
      return;
    }
    poll = setInterval(() => {
      if (!handle.closed) return;
      clearInterval(poll);
      // Albedo closes its own window once it has posted the answer, so a
      // closed window gets a moment for that answer to land.
      timer = setTimeout(() => {
        fail('closed');
      }, times.graceMs);
    }, times.pollMs);
  });

  // Whichever comes first: Albedo's answer, or a window that is not there.
  // Albedo's own refusal passes through as it came.
  return Promise.race([answer, watch]).finally(stop);
}
