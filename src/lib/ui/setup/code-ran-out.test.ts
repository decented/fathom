import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { createCodeClock } from './code-clock';

// Spec 02 §3: when the code's 10 minutes pass, each screen says so, that nothing is lost, and how to get a new code; and neither says it of a set-up whose words may have been confirmed.
vi.mock('../../platform/browser/setup-network-status', () => ({ onSetupNetworkWaiting: () => () => {}, setupNetworkWaiting: () => false }));
const { default: Source } = await import('./DeviceSetupSource.svelte');
const messages = JSON.parse(readFileSync(new URL('../../../../messages/en-GB.json', import.meta.url), 'utf8')) as Record<string, string>;
const screen = (state: object): string => render(Source, { props: { clock: { nowSeconds: () => 1600 }, timers: { schedule: () => () => {} }, controller: { relay: null, settled: async () => {}, close: async () => {}, inspect: async () => {},
  state: { phase: 'closed', qr: null, words: null, expiresAt: 1600, bound: null, staged: null, error: 'state-not-ready', retirement: 'cancelled', preparations: [], selected: null, lapsed: null, ...state } } as never } }).body;

describe('the existing device', () => {
  it.each([['waiting', /This set-up code has run out: a code lasts 10 minutes\. Nothing is lost\..*new code/], ['checking', /ran out while this device was still checking.*Nothing is lost\..*new code.*faster/]] as const)('says a code that ran out while %s has run out', (lapsed, words) => {
    for (const phase of ['held', 'closed']) { const html = screen({ phase, lapsed }); expect(html).toMatch(words); expect(html).not.toContain('Setup has paused'); expect(html).not.toContain('This setup code is closed'); }
  });
  it('says linked, and nothing of time, once the binding is known', () => {
    const html = screen({ bound: { kind: 'bound', fact: 'a'.repeat(64) }, lapsed: 'checking' }); expect(html).toContain('The device is linked'); expect(html).not.toMatch(/ran out|run out|10 minutes/);
  });
});

describe('the new device', () => {
  it('tells its own clock running past the code from a clock that can’t be trusted', () => {
    let now = 1000; const clock = createCodeClock({ nowSeconds: () => { if (now < 0) throw Error('no clock'); return now; } });
    expect(clock.read(1600)).toBe('live'); now = 1599; expect(clock.read(1600)).toBe('live'); now = 1598; expect(clock.read(1600)).toBe('clock'); now = -1; expect(clock.read(1600)).toBe('clock'); now = 1600; expect(clock.read(1600)).toBe('ran-out');
  });
  it('says the code has had its time without calling the set-up expired, puts Receive first and says nothing of Remove', () => {
    const said = messages['setup.device.target.ranOut']!;
    expect(said).toMatch(/had its 10 minutes\. Nothing is lost\. If the words were confirmed there, .*Continue this set-up, then Receive setup data\. If they weren’t, make a new code/);
    expect(said).not.toMatch(/expired|remove/i);
  });
  it.each(['DeviceSetupTarget.svelte', 'DeviceSetupPending.svelte'])('%s says it only when it closed itself for that', (file) => {
    const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
    expect(source).toMatch(/if \(time !== 'live'\) \{ ranOut = time === 'ran-out'; (stop|close)\(\); \}/); expect(source.match(/ranOut = /g)).toHaveLength(2);
    expect(source).toContain("ranOut ? 'setup.device.target.ranOut' : 'setup.device.target.closed'");
  });
});
