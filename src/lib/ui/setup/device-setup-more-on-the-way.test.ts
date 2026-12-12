import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';

// The new device says once, where setup data is saved and before Continue, that some things may still be on their way (02 §3): nothing on this device can see when the other one has finished,
// so a sentence that stayed on Today or the Sync panel would outlast what is true, or show on a device that never came by set-up. Rendered on the server, from the states those screens have.
vi.mock('../../platform/browser/setup-network-status', () => ({ onSetupNetworkWaiting: () => () => {}, setupNetworkWaiting: () => false }));
const { default: Target } = await import('./DeviceSetupTarget.svelte');
const { default: Pending } = await import('./DeviceSetupPending.svelte');
const SAYING = "Some things may still be on their way from your other device. If it's still showing set-up, press Back or Reload on it.";
const clock = { nowSeconds: () => 100 }, timers = { schedule: () => () => {} };
const saved = { profile: 'a'.repeat(32), reservation: 'b'.repeat(32), hello: 'staged', held: null };
const stored = { known: { added: 1, nativeStarted: true }, result: { kind: 'stored' } };
const count = (html: string): number => html.replace(/&#39;|&#x27;/g, "'").split(SAYING).length - 1;
const target = (state: object): string => render(Target, { props: { entry: { kind: 'camera', controller: { state: { phase: 'pending', uri: null, dialogue: null, error: null, pending: saved, ...state }, inputAvailable: true, close: async () => {} } } as never, clock: clock as never, timers: timers as never, oncontinue: () => {} } }).body;
const pending = (state: object, props: object = {}): string => render(Pending, { props: { controller: { state: { phase: 'incoming', route: 'incoming', error: null, knownRemoval: null, knownRetired: false, knownCleared: false, lapsed: null, ...state }, initialState: null, inputAvailable: true, stuck: false, close: async () => {} } as never,
  ...saved, clock: clock as never, timers: timers as never, onfinished: () => {}, ...props } }).body;

describe('the new device, where setup data is saved', () => {
  it('says it once, in its own paragraph beside the saved sentence, before Continue', () => {
    const html = target({ input: stored });
    expect(count(html)).toBe(1);
    expect(html).toMatch(/Continue to finish setup\.<\/p>\s*(<!--[^>]*-->\s*)*<p id="device-setup-more-on-the-way">/);
    expect(html.replace(/&#39;/g, "'").indexOf(SAYING)).toBeLessThan(html.indexOf('>Continue<'));
  });
  it('says it on a saved setup that reaches its data, and beside a stored receive there, once either way', () => {
    expect(count(pending({}))).toBe(1);
    expect(count(pending({ input: stored }))).toBe(1);
  });
  it('says nothing before anything is stored, while held, or when the step is closing', () => {
    expect(count(target({ input: { known: stored.known, result: { kind: 'waiting' } } }))).toBe(0);
    expect(count(target({}))).toBe(0);
    expect(count(target({ input: stored, phase: 'held', error: 'busy' }))).toBe(0);
    expect(count(target({ input: stored, pending: { ...saved, held: 'storage-error' } }))).toBe(0);
    expect(count(target({ input: stored, phase: 'closing' }))).toBe(0);
    expect(count(pending({ phase: 'held', input: stored, error: new Error('x') }))).toBe(0);
    expect(count(pending({ phase: 'incoming', route: 'incoming', lapsed: 'unsent' }))).toBe(0);
    expect(count(pending({ phase: 'closing' }))).toBe(0);
  });
  it('says nothing on a removal, whichever way it is reached', () => {
    expect(count(pending({ input: stored }, { removing: true, remove: true }))).toBe(0);
    expect(count(pending({ phase: 'removing', input: stored }))).toBe(0);
    expect(count(pending({ phase: 'removed', knownRemoval: { registry: true }, input: stored }))).toBe(0);
    expect(count(pending({ phase: 'held', removalFailed: true, input: stored }, { remove: true }))).toBe(0);
  });
});

describe('nowhere else', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap(name => { const path = join(dir, name); return statSync(path).isDirectory() ? (name.startsWith('paraglide') ? [] : files(path)) : /\.(svelte|ts)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : []; });
  const root = new URL('../..', import.meta.url).pathname;
  it('only the two screens where setup data is saved name it', () => {
    const naming = files(root).filter(file => readFileSync(file, 'utf8').includes('setup.device.moreOnTheWay')).map(file => file.slice(root.length));
    expect(naming.sort()).toEqual(['ui/setup/DeviceSetupPending.svelte', 'ui/setup/DeviceSetupTarget.svelte']);
  });
  it('and those two screens are the only ones that tell a person setup data is saved', () => {
    const naming = files(root).filter(file => /setup\.device\.input\.saved|setup\.device\.pending\.incoming/.test(readFileSync(file, 'utf8'))).map(file => file.slice(root.length));
    expect(naming.sort()).toEqual(['ui/setup/DeviceSetupPending.svelte', 'ui/setup/DeviceSetupTarget.svelte']);
  });
  it('Today and the Sync panel carry no sentence about entries on their way, and the old message is gone', () => {
    for (const file of ['today/TodayScreen.svelte', 'settings/SyncSection.svelte']) expect(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')).not.toMatch(/OnTheWay|on-the-way|entriesOnTheWay/);
    expect(readFileSync(new URL('../../../../messages/en-GB.json', import.meta.url), 'utf8')).not.toContain('entriesOnTheWay');
  });
});
