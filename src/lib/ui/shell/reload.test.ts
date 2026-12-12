import { describe, expect, it, vi } from 'vitest';
import { SKIP_WAITING, SKIP_WAITING_ASKED } from '../../platform/sw/shell-worker';
import { REARM_URL, rearmInFrame, reloadToUpdate, TAKEOVER_CAP_MS, TAKEOVER_WAIT_MS, type ReloadPorts, type ReloadStatus } from './reload';

// The Reload button on the update screens activates a waiting worker first, then reloads (M2 final re-check).
function ports(waiting: { state?: string; postMessage(m: unknown): void } | null, takeover = true, says = false) {
  const listeners = new Set<() => void>(); // controllerchange
  const messages = new Set<(e: Event) => void>();
  const log: string[] = [];
  const sw = {
    getRegistration: async () => ({ waiting }) as unknown as ServiceWorkerRegistration,
    addEventListener: (type: string, fn: () => void) => void (type === 'message' ? messages : listeners).add(fn),
    removeEventListener: (type: string, fn: () => void) => void (type === 'message' ? messages : listeners).delete(fn),
    startMessages: () => void log.push('start messages'),
  } as unknown as ReloadPorts['serviceWorker'];
  if (waiting) {
    const post = waiting.postMessage.bind(waiting);
    waiting.postMessage = (m) => {
      post(m);
      log.push(`message ${(m as { type: string }).type}`);
      // `says`: the worker answers that it called skipWaiting, as the real one does.
      if (says) [...messages].forEach((f) => f(new MessageEvent('message', { data: { type: SKIP_WAITING_ASKED } })));
      if (takeover) queueMicrotask(() => [...listeners].forEach((f) => f()));
    };
  }
  return { log, ports: { serviceWorker: sw, reload: () => void log.push('reload') } satisfies ReloadPorts, listeners, messages };
}

describe('reloadToUpdate', () => {
  it('tells the waiting worker to take over, and reloads once it has', async () => {
    const t = ports({ postMessage: () => undefined });
    await reloadToUpdate(t.ports);
    expect(t.log).toEqual(['start messages', `message ${SKIP_WAITING}`, 'reload']);
    expect(t.listeners.size).toBe(0);
    expect(t.messages.size).toBe(0);
  });

  it('just reloads when no worker is waiting, or the browser has no service workers', async () => {
    const t = ports(null);
    await reloadToUpdate(t.ports);
    expect(t.log).toEqual(['reload']);
    const none: string[] = [];
    await reloadToUpdate({ serviceWorker: undefined, reload: () => void none.push('reload') });
    expect(none).toEqual(['reload']);
  });

  it('keeps waiting past the first wait while a worker that has not said it asked has not taken over, shows that, and reloads only when it has', async () => {
    const clock = fakeClock();
    const worker = { state: 'installed', postMessage: () => undefined };
    const t = ports(worker, false);
    const status: ReloadStatus[] = [];
    const done = reloadToUpdate({ ...t.ports, clock, onStatus: (s) => status.push(s) });
    await clock.advance(TAKEOVER_WAIT_MS * 4); // 20 s: far past the old fixed wait
    expect(t.log.filter((l) => l === 'reload')).toEqual([]);
    expect(status).toEqual(['updating']);
    expect(t.log.filter((l) => l === `message ${SKIP_WAITING}`).length).toBeGreaterThan(1); // asked again each wait, in case the worker had gone to sleep
    [...t.listeners].forEach((f) => f()); // controllerchange
    await done;
    expect(t.log.at(-1)).toBe('reload');
    expect(t.log.filter((l) => l === 'reload')).toHaveLength(1);
    expect(t.listeners.size).toBe(0);
    expect(clock.pending()).toBe(0);
  });

  it('re-arms a takeover the browser dropped after the worker asked, without reloading, and reloads once the new version has taken over', async () => {
    // Chromium: the old worker started again while it was being stopped for the takeover, and nothing retries the activation but a navigation (M4 F1).
    const clock = fakeClock();
    const worker = { state: 'installed', postMessage: () => undefined };
    const t = ports(worker, false, true);
    const frames: string[] = [];
    const status: ReloadStatus[] = [];
    const done = reloadToUpdate({ ...t.ports, clock, onStatus: (s) => status.push(s), rearm: () => { frames.push('frame'); t.log.push('rearm'); return () => void frames.pop(); } });
    await clock.advance(TAKEOVER_WAIT_MS - 1);
    expect(t.log).not.toContain('rearm'); // the takeover may still be on its way
    await clock.advance(1);
    expect(t.log).toContain('rearm');
    expect(t.log).not.toContain('reload'); // never this page's own navigation
    await clock.advance(TAKEOVER_WAIT_MS);
    expect(frames).toHaveLength(1); // one frame at a time: the earlier one is removed before the next
    worker.state = 'activating';
    [...t.listeners].forEach((f) => f()); // controllerchange
    await done;
    expect(t.log.filter((l) => l === 'reload')).toHaveLength(1);
    expect(t.log.at(-1)).toBe('reload');
    expect(frames).toEqual([]); // the frame goes when the wait ends
    expect(status).toEqual(['updating']);
    expect(t.listeners.size).toBe(0);
    expect(t.messages.size).toBe(0);
    expect(clock.pending()).toBe(0);
  });

  it('never re-arms while the asked worker is activating, nor for a worker that has not said it asked', async () => {
    const clock = fakeClock();
    const worker = { state: 'installed', postMessage: () => undefined };
    const t = ports(worker, false, true);
    const done = reloadToUpdate({ ...t.ports, clock, rearm: () => { t.log.push('rearm'); return () => undefined; } });
    worker.state = 'activating';
    await clock.advance(TAKEOVER_WAIT_MS * 3);
    worker.state = 'activated';
    await clock.advance(TAKEOVER_WAIT_MS);
    await done;
    expect(t.log).not.toContain('rearm');
    expect(t.log.filter((l) => l === 'reload')).toHaveLength(1);

    const silentClock = fakeClock();
    const silent = ports({ state: 'installed', postMessage: () => undefined }, false);
    const status: ReloadStatus[] = [];
    const ended = reloadToUpdate({ ...silent.ports, clock: silentClock, onStatus: (s) => status.push(s), rearm: () => { silent.log.push('rearm'); return () => undefined; } });
    await silentClock.advance(0);
    [...silent.messages].forEach((f) => f(new MessageEvent('message', { data: { type: 'something-else' } }))); // not the worker's answer
    await silentClock.advance(TAKEOVER_CAP_MS + TAKEOVER_WAIT_MS);
    await ended;
    expect(silent.log).not.toContain('rearm');
    expect(silent.log).not.toContain('reload');
    expect(status).toEqual(['updating', 'stuck']);
  });

  it('removes the frame when the wait ends stuck', async () => {
    const clock = fakeClock();
    const t = ports({ state: 'installed', postMessage: () => undefined }, false, true);
    let frames = 0;
    const done = reloadToUpdate({ ...t.ports, clock, rearm: () => { frames++; return () => void frames--; } });
    await clock.advance(TAKEOVER_CAP_MS + TAKEOVER_WAIT_MS);
    await done;
    expect(frames).toBe(0);
    expect(t.log).not.toContain('reload');
  });

  it('reloads at once when the worker has become active but the event was missed', async () => {
    const clock = fakeClock();
    const worker = { state: 'activating', postMessage: () => undefined };
    const t = ports(worker, false);
    const done = reloadToUpdate({ ...t.ports, clock });
    worker.state = 'activated';
    await clock.advance(TAKEOVER_WAIT_MS);
    await done;
    expect(t.log.at(-1)).toBe('reload');
  });

  it('never reloads into the old version: after the long cap it says so and stops', async () => {
    const clock = fakeClock();
    const t = ports({ state: 'installed', postMessage: () => undefined }, false);
    const status: ReloadStatus[] = [];
    const done = reloadToUpdate({ ...t.ports, clock, onStatus: (s) => status.push(s) });
    await clock.advance(TAKEOVER_CAP_MS - 1);
    expect(status).toEqual(['updating']);
    await clock.advance(TAKEOVER_WAIT_MS);
    await done;
    expect(status).toEqual(['updating', 'stuck']);
    expect(t.log).not.toContain('reload');
    expect(t.listeners.size).toBe(0);
    expect(t.messages.size).toBe(0);
    expect(clock.pending()).toBe(0);
  });

  it('says it is stuck, without reloading, when the new worker failed and became redundant', async () => {
    const clock = fakeClock();
    const worker = { state: 'installed', postMessage: () => undefined };
    const t = ports(worker, false);
    const status: ReloadStatus[] = [];
    const done = reloadToUpdate({ ...t.ports, clock, onStatus: (s) => status.push(s) });
    worker.state = 'redundant';
    await clock.advance(TAKEOVER_WAIT_MS);
    await done;
    expect(status).toEqual(['updating', 'stuck']);
    expect(t.log).not.toContain('reload');
  });

  it('keeps waiting when making the re-arm frame throws, and still ends at the cap', async () => {
    const clock = fakeClock();
    const worker = { state: 'installed', postMessage: () => undefined };
    const t = ports(worker, false, true);
    const status: ReloadStatus[] = [];
    let tries = 0;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const done = reloadToUpdate({ ...t.ports, clock, onStatus: (s) => status.push(s), rearm: () => { tries += 1; throw new Error('no frame'); } });
    await clock.advance(TAKEOVER_CAP_MS + TAKEOVER_WAIT_MS);
    await done;
    errors.mockRestore();
    expect(tries).toBeGreaterThan(1);
    expect(status).toEqual(['updating', 'stuck']);
    expect(t.log).not.toContain('reload');
    expect(clock.pending()).toBe(0);
  });
});

describe('rearmInFrame', () => {
  it('loads the inert precached document in a hidden, script-less, same-origin frame, and removes it', () => {
    const body: unknown[] = [];
    const attrs: Record<string, string> = {};
    const frame = { hidden: false, src: '', setAttribute: (k: string, v: string) => void (attrs[k] = v), remove: () => void body.splice(body.indexOf(frame), 1) };
    const doc = { createElement: (tag: string) => (tag === 'iframe' ? frame : null), body: { append: (el: unknown) => void body.push(el) } } as unknown as Document;
    const remove = rearmInFrame(doc);
    expect(body).toEqual([frame]);
    expect(frame.hidden).toBe(true);
    expect(frame.src).toBe(REARM_URL);
    expect(REARM_URL).not.toBe('/'); // never the app shell: nothing boots in the frame
    expect(attrs['sandbox']).toBe('allow-same-origin');
    remove();
    expect(body).toEqual([]);
  });
});

/** A clock the test moves by hand. */
function fakeClock() {
  let now = 0;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (id: unknown) => void timers.delete(id as number),
    pending: () => timers.size,
    async advance(ms: number): Promise<void> {
      await new Promise((r) => setTimeout(r, 0)); // let the registration lookup finish and the first timer be set
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
        await Promise.resolve();
      }
      now = target;
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}
