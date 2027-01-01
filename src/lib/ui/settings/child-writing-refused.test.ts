import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { snapshotOf } from '../../../../test/fixtures/views';

// A child's device whose removal has stopped before anything was cut (spec 02 §4 "Closed before it is cut"): its row says so and offers both ways on. Only the row's data sources are stood in for.
const s = scenario(); s.standardFamily(); for (const n of [1, 2, 3]) s.fact('samPhone', 'sam', 'own', { type: 'entry', item: n.toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
const snapshot = snapshotOf(s), { mum } = s.fx.people, { mumPhone, samPhone } = s.fx.devices;
const mocks = vi.hoisted(() => ({ waiting: undefined as unknown, snap: null as unknown, person: '', device: '' }));
vi.mock('../shell/shell.svelte', () => ({ shell: { db: null, after: () => () => undefined, snap: { get profile() { return { id: 'p', person: mocks.person, device: mocks.device, role: 'guardian' }; }, profiles: [], session: null, sessionState: { signer: 'ok', signerLink: 'nip46', scheduler: { waiting: [] } } } } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return mocks.snap; } }) }));
vi.mock('./family-host.svelte', () => ({
  cutId: (device: string) => `cut-${device}`,
  familyHost: { cuts: [], cutDone: [], cutting: new Set<string>(), devicesRemoved: [], removalWaits: {}, deviceRemoval: null, waitingFor: () => mocks.waiting },
}));
import DevicesSection from './DevicesSection.svelte';

const page = (detail?: string): { said: string; buttons: string[] } => {
  mocks.waiting = detail === undefined ? undefined : { what: `cut-${samPhone.pubkey}`, reason: 'refused', detail };
  const html = render(DevicesSection, { props: {} }).body.replace(/<!--[^]*?-->/g, ''), plain = (x: string): string => x.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return { said: plain(html), buttons: [...html.matchAll(/<button[^>]*>([^]*?)<\/button>/g)].map((m) => plain(m[1]!)) };
};
beforeEach(() => { mocks.snap = snapshot; mocks.person = mum.pubkey; mocks.device = mumPhone.pubkey; });

describe('Devices, a child\'s device', () => {
  const name = snapshot.records.at(-1)!.children.find((c) => c.pubkey === s.fx.people.sam.pubkey)!.name;
  it('My Signet said no: nothing is removed yet, how much isn\'t confirmed, and both ways on in place of the ordinary button', () => {
    const before = page(), after = page('child-writing-refused'), count = (o: { buttons: string[] }, b: string): number => o.buttons.filter((x) => x === b).length;
    expect(after.said).toContain(`My Signet didn’t confirm what ${name} wrote on it, so nothing has been removed yet. Try again, or remove it anyway: everything ${name} wrote on it that isn’t confirmed yet (3) is then hidden for your whole family, for good.`);
    expect(count(after, 'Try again')).toBeGreaterThan(0); expect(count(after, 'Remove it anyway')).toBeGreaterThan(0); expect(count(before, 'Remove it anyway')).toBe(0);
    expect(before.said).not.toContain('didn’t confirm'); expect(count(after, 'Remove this device')).toBeLessThan(count(before, 'Remove this device'));
  });
  it('it couldn\'t be saved: the same, in other words', () => { expect(page('child-writing-stuck').said).toContain(`Fathom couldn’t keep what ${name} wrote on it, so nothing has been removed yet.`); });
});
