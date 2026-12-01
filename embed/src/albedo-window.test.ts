// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AlbedoWindowError, watchAlbedo, type WindowHost } from './albedo-window.js';

const TIMES = { pollMs: 100, graceMs: 300, helloMs: 1000 };

type Listener = (event: MessageEvent) => void;

/** A stand in for the page's window: says what open returns and who listens. */
function host(opens: Window | null | 'nothing') {
  const listeners = new Set<Listener>();
  const opened: string[] = [];
  const page: WindowHost = {
    open: (url?: string | URL) => {
      opened.push(String(url));
      return opens === 'nothing' ? null : opens;
    },
    addEventListener: (_type: 'message', l: Listener) => {
      listeners.add(l);
    },
    removeEventListener: (_type: 'message', l: Listener) => {
      listeners.delete(l);
    },
  };
  const say = (origin: string) => {
    for (const l of listeners) l(new MessageEvent('message', { origin, data: { albedo: {} } }));
  };
  return { page, opened, listeners, say };
}

function popup(): Window & { closed: boolean } {
  return { closed: false } as unknown as Window & { closed: boolean };
}

function pending<T>() {
  let resolve: (v: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Albedo's library as it behaves: open the window at once, answer later. */
function albedoCall(page: WindowHost, answer: Promise<string>) {
  return () => {
    page.open('https://albedo.link/confirm', 'auth.albedo.link');
    return answer;
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('watching the Albedo window', () => {
  it('passes the answer through when the window opens and Albedo answers', async () => {
    const h = host(popup());
    const answer = pending<string>();
    const result = watchAlbedo(albedoCall(h.page, answer.promise), { host: h.page, times: TIMES });
    answer.resolve('signed');
    await expect(result).resolves.toBe('signed');
    expect(h.opened).toEqual(['https://albedo.link/confirm']);
  });

  it('calls Albedo at once, before anything is awaited, so the click still counts', () => {
    const h = host(popup());
    let called = false;
    void watchAlbedo(
      () => {
        called = true;
        return Promise.resolve('x');
      },
      { host: h.page, times: TIMES },
    );
    expect(called).toBe(true);
  });

  it('says blocked straight away when the browser refuses the window', async () => {
    const h = host('nothing');
    const never = pending<string>();
    const result = watchAlbedo(albedoCall(h.page, never.promise), { host: h.page, times: TIMES });
    await expect(result).rejects.toBeInstanceOf(AlbedoWindowError);
    await expect(result).rejects.toMatchObject({ problem: 'blocked' });
  });

  it('hands Albedo a closed stand in for a refused window, so its later posts do not throw', async () => {
    const h = host('nothing');
    let given: Window | null = null;
    const result = watchAlbedo(
      () => {
        given = h.page.open('https://albedo.link/confirm');
        return new Promise<string>(() => undefined);
      },
      { host: h.page, times: TIMES },
    );
    await expect(result).rejects.toMatchObject({ problem: 'blocked' });
    const stand = given as unknown as Window;
    expect(stand.closed).toBe(true);
    expect(() => {
      stand.postMessage({ intent: 'sign_message' }, '*');
    }).not.toThrow();
  });

  it('says closed when the window closes and no answer follows', async () => {
    const w = popup();
    const h = host(w);
    const never = pending<string>();
    const result = watchAlbedo(albedoCall(h.page, never.promise), { host: h.page, times: TIMES });
    const settled = vi.fn();
    result.catch(settled);
    await vi.advanceTimersByTimeAsync(5000);
    // A window left open is a person still reading: no time limit.
    expect(settled).not.toHaveBeenCalled();
    w.closed = true;
    await vi.advanceTimersByTimeAsync(TIMES.pollMs + TIMES.graceMs + 50);
    await expect(result).rejects.toMatchObject({ problem: 'closed' });
  });

  it('keeps the answer that arrives just as Albedo closes its own window', async () => {
    const w = popup();
    const h = host(w);
    const answer = pending<string>();
    const result = watchAlbedo(albedoCall(h.page, answer.promise), { host: h.page, times: TIMES });
    w.closed = true;
    await vi.advanceTimersByTimeAsync(TIMES.pollMs + 10);
    answer.resolve('signed');
    await expect(result).resolves.toBe('signed');
  });

  it('passes a refusal from Albedo through as it is', async () => {
    const h = host(popup());
    const refused = Object.assign(new Error('Action request was rejected by the user.'), {
      code: -4,
    });
    const result = watchAlbedo(
      () => {
        h.page.open('https://albedo.link/confirm');
        return Promise.reject(refused);
      },
      { host: h.page, times: TIMES },
    );
    await expect(result).rejects.toBe(refused);
  });

  it('puts the page window back as it was', () => {
    const h = host(popup());
    const before = h.page.open;
    void watchAlbedo(albedoCall(h.page, Promise.resolve('x')), { host: h.page, times: TIMES });
    expect(h.page.open).toBe(before);
  });

  it('with no window to watch, says blocked when Albedo never says hello', async () => {
    const h = host(popup());
    const never = pending<string>();
    const result = watchAlbedo(() => never.promise, { host: h.page, times: TIMES });
    const settled = vi.fn();
    result.catch(settled);
    await vi.advanceTimersByTimeAsync(TIMES.helloMs - 10);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20);
    await expect(result).rejects.toMatchObject({ problem: 'blocked' });
    expect(h.listeners.size).toBe(0);
  });

  it('with no window to watch, waits for the answer once albedo.link has said hello', async () => {
    const h = host(popup());
    const answer = pending<string>();
    const result = watchAlbedo(() => answer.promise, { host: h.page, times: TIMES });
    // A message from any other origin is not Albedo.
    h.say('https://elsewhere.example');
    h.say('https://albedo.link');
    await vi.advanceTimersByTimeAsync(TIMES.helloMs * 3);
    answer.resolve('signed');
    await expect(result).resolves.toBe('signed');
    expect(h.listeners.size).toBe(0);
  });

  it('turns a call that throws into a rejection', async () => {
    const h = host(popup());
    const result = watchAlbedo(
      () => {
        throw new Error('broken');
      },
      { host: h.page, times: TIMES },
    );
    await expect(result).rejects.toThrow('broken');
  });
});
