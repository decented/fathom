import { afterEach, expect, it, vi } from 'vitest';
import { timestampsKey } from '../../app/device-db';

// Review minor 4: the page's stamp host in a tab that opened while timestamps were off. When the tab that turned them on closes and this one becomes the
// writer, the host reads the setting again and starts the service here. The service and the shell are stand-ins; the session is a stand-in with the
// runtime's `state`/`subscribe` shape.

const settings = new Map<string, string>();
const created: string[] = [];
const runs: string[] = [];
vi.mock('../shell/shell.svelte', () => ({ shell: { setting: async (k: string) => settings.get(k) ?? null, putSetting: async () => undefined, after: () => () => undefined, snap: { profiles: [] } } }));
vi.mock('../../app/stamp', () => ({
  sessionView: () => ({}),
  createStamper: (profile: { id: string }) => {
    created.push(profile.id);
    return { isOn: async () => settings.has(timestampsKey(profile.id)), waiting: async () => 0, stop: () => undefined, enable: async () => undefined, disable: async () => undefined, run: async () => { runs.push(profile.id); } };
  },
}));
vi.mock('../../platform/browser/calendar-fetch', () => ({ calendarFetch: () => async () => new Uint8Array() }));
const { stampHost } = await import('./host.svelte');

function session(readOnly: boolean) {
  const listeners = new Set<(s: { readOnly: boolean }) => void>();
  let state = { readOnly };
  return {
    profile: { id: 'p1', role: 'adult', person: 'aa'.repeat(32), device: 'dd'.repeat(32) },
    closed: false,
    state: () => state,
    subscribe: (fn: (s: { readOnly: boolean }) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    become: (next: boolean) => { state = { readOnly: next }; for (const fn of listeners) fn(state); },
    listeners,
  };
}

afterEach(() => { stampHost.stop(); settings.clear(); created.length = 0; runs.length = 0; vi.unstubAllGlobals(); });

it('a read-only tab that opened with timestamps off starts the service when it becomes the writer and the setting is on', async () => {
  vi.stubGlobal('window', { fetch: async () => new Response() });
  const s = session(true);
  stampHost.start(s as never);
  await vi.waitFor(() => expect(stampHost.ready).toBe(true));
  expect(created).toEqual([]);
  // Turned on in the writer tab meanwhile; that tab then closes and this one is promoted.
  settings.set(timestampsKey('p1'), JSON.stringify({ v: 1, on: 1, seen: {}, items: [] }));
  s.become(false);
  await vi.waitFor(() => expect(created).toEqual(['p1']));
  await vi.waitFor(() => expect(stampHost.on).toBe(true));
});

it('becoming the writer with the setting still off starts nothing, and a closed host stops listening', async () => {
  vi.stubGlobal('window', { fetch: async () => new Response() });
  const s = session(true);
  stampHost.start(s as never);
  await vi.waitFor(() => expect(stampHost.ready).toBe(true));
  s.become(false);
  await new Promise((next) => setTimeout(next, 20));
  expect(created).toEqual([]);
  stampHost.stop();
  expect(s.listeners.size).toBe(0);
});

it('a read-only tab that opened with timestamps on runs its service when it becomes the writer', async () => {
  vi.stubGlobal('window', { fetch: async () => new Response() });
  settings.set(timestampsKey('p1'), JSON.stringify({ v: 1, on: 1, seen: {}, items: [] }));
  const s = session(true);
  stampHost.start(s as never);
  await vi.waitFor(() => expect(created).toEqual(['p1']));
  expect(runs).toEqual([]);
  s.become(false);
  expect(runs).toEqual(['p1']);
  expect(created).toEqual(['p1']);
});
