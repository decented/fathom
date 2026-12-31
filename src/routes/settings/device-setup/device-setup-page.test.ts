import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { expect, it, vi } from 'vitest';

// Spec 05 §1: mode 2 is how a family gets more than one device. Without it the core refuses the set-up, so the page says what is missing instead of starting one.
const state = vi.hoisted(() => ({ mode: null as number | null, devices: 0 }));
vi.mock('../../../lib/ui/shell/shell.svelte', () => ({ shell: { ready: true, snap: { session: { profile: { person: 'me' } } }, startDeviceSetupSource: async () => undefined, readyForDeviceSetupSource: async () => null } }));
vi.mock('../../../lib/ui/log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return state.mode === null ? null : { ledger: { record: { storage: { mode: state.mode }, devices: { me: Array.from({ length: state.devices }, () => 'd') } } } }; } }) }));
const { default: Page } = await import('./+page.svelte');
const WORDS = 'Turn on sync first, in Settings, Storage. A new device gets your data through sync.';

it.each([1, 3])('mode %i: says to turn on sync first, with the way to Storage', (mode) => {
  state.mode = mode;
  const html = render(Page).body;
  expect(html).toContain(WORDS);
  expect(html).toContain('href="/settings/storage"');
  expect(html).toContain('<h1');
  expect(html).not.toContain('Loading');
});
it.each([[2, 'Reading what your family wrote'], [null, 'Loading']])('mode %s: says what it does meanwhile', (mode, words) => {
  state.mode = mode;
  const html = render(Page).body;
  expect(html).not.toContain(WORDS);
  expect(html).toContain(words);
  if (mode === 2) expect(html).toContain('href="/settings"');
});
it('starts the set-up only once the accepted record says mode 2', () => {
  const source = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
  expect(source).toMatch(/if \(shell\.ready && mode === 2 && !full && !begun\) void begin\(\);/);
  // The set-up stops the sync, so what is waited for comes first.
  expect(source).toMatch(/if \(found\.ready\) await shell\.startDeviceSetupSource\(\); else refused/);
});
it('with no room left in this person\'s list, says so and begins nothing', () => {
  state.mode = 2; state.devices = 63;
  expect(render(Page).body).not.toContain('no room for another device');
  state.devices = 64;
  const html = render(Page).body; state.devices = 0;
  expect(html).toContain('no room for another device'); expect(html).not.toContain('Loading');
  expect(html).toContain('<h1');
});
