import { describe, expect, it } from 'vitest';
import type { EnvEvent } from '../../app/runtime-ports';
import { browserEnvironment, browserWriterChannel, systemTimers } from './runtime-ports';

// The browser adapters of the runtime's ports (spec 03 §3 triggers, 05 §4 writer channel), on fake page globals.

function page() {
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const win = new EventTarget();
  const nav = { onLine: true };
  return { doc, win, nav, g: { document: doc, window: win, navigator: nav } };
}

describe('browserEnvironment', () => {
  it('reports visibility and connectivity, and turns the page events into triggers', () => {
    const { doc, win, nav, g } = page();
    const env = browserEnvironment(g);
    const seen: EnvEvent[] = [];
    const off = env.subscribe((e) => seen.push(e));
    expect(env.visible()).toBe(true);
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(env.visible()).toBe(false);
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    nav.onLine = false;
    win.dispatchEvent(new Event('offline'));
    expect(env.online()).toBe(false);
    nav.onLine = true;
    win.dispatchEvent(new Event('online'));
    win.dispatchEvent(new Event('focus'));
    expect(seen).toEqual(['hidden', 'visible', 'offline', 'online', 'focus']);
    off();
    win.dispatchEvent(new Event('focus'));
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(seen).toHaveLength(5);
  });
});

describe('browserWriterChannel', () => {
  it('sends a writer-closed message to other tabs on the fathom-writer channel, and ignores anything else', async () => {
    const bus = new Map<string, Set<{ fire(data: unknown): void }>>();
    const names: string[] = [];
    class Fake {
      private fns = new Set<(e: { data: unknown }) => void>();
      private me = { fire: (data: unknown) => this.fns.forEach((f) => f({ data })) };
      constructor(name: string) {
        names.push(name);
        const set = bus.get(name) ?? new Set();
        set.add(this.me);
        bus.set(name, set);
        this.name = name;
      }
      readonly name: string;
      postMessage(data: unknown): void {
        for (const o of bus.get(this.name) ?? []) if (o !== this.me) o.fire(data);
      }
      addEventListener(_t: 'message', fn: (e: { data: unknown }) => void): void {
        this.fns.add(fn);
      }
      removeEventListener(_t: 'message', fn: (e: { data: unknown }) => void): void {
        this.fns.delete(fn);
      }
      close(): void {}
    }
    const a = browserWriterChannel(Fake);
    const b = browserWriterChannel(Fake);
    expect(names).toEqual(['fathom-writer', 'fathom-writer']);
    const got: unknown[] = [];
    const off = b.subscribe((m) => got.push(m));
    a.post({ type: 'writer-closed', profile: 'p1' });
    a.post({ type: 'commit', profile: 'p1' }); // the writer's commit notice (15 §3 read-only tabs)
    // Another tab of the same origin is still outside input: a malformed message is dropped.
    for (const o of bus.get('fathom-writer')!) {
      o.fire(null);
      o.fire({ type: 'other', profile: 'p2' });
      o.fire({ type: 'writer-closed', profile: 7 });
    }
    expect(got).toEqual([{ type: 'writer-closed', profile: 'p1' }, { type: 'commit', profile: 'p1' }]);
    off();
    a.post({ type: 'writer-closed', profile: 'p3' });
    expect(got).toHaveLength(2);
  });
});

describe('systemTimers', () => {
  it('schedules and cancels through the globals it is given', () => {
    const log: string[] = [];
    const timers = systemTimers({
      setTimeout: (fn, ms) => (log.push(`set ${ms}`), fn, 7),
      clearTimeout: (h) => void log.push(`clear ${String(h)}`),
    });
    const cancel = timers.schedule(5000, () => {});
    cancel();
    expect(log).toEqual(['set 5000', 'clear 7']);
  });
});
