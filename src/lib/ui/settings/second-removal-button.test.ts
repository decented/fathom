import { render } from 'svelte/server';
import { expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { currentCut, type DeviceRemovalProgress, successorConfig } from '../../app/device-removal';
import { newDeviceKey, rootFingerprint, type Snapshot } from '../../core';
import { buildLedger } from '../../core/model/ledger';
import { buildModel } from '../../core/model/model';
import { insecureSeededRng } from '../../core/ports';

// While one removal is under way the others' buttons are off, but for the device whose root that one waits for (spec 04 §6 step 4): the real section over the accepted facts.

const mocks = vi.hoisted(() => ({ snap: null as unknown, me: { person: '', device: '' }, removal: null as unknown, waits: {} as Record<string, unknown> }));
vi.mock('../shell/shell.svelte', () => ({ shell: { db: null, after: () => () => undefined, snap: { get profile() { return { id: 'p', ...mocks.me, role: 'guardian' }; }, profiles: [], session: null, sessionState: { signer: 'ok', signerLink: 'nip46', scheduler: { waiting: [] } } } } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return mocks.snap; } }) }));
vi.mock('./local-state.svelte', () => ({ localSettingsState: () => ({ get status() { return { kind: 'loading' }; } }) }));
vi.mock('./family-host.svelte', () => ({
  cutId: (device: string) => `cut-${device}`,
  familyHost: { cuts: [], cutDone: [], cutting: new Set<string>(), devicesRemoved: [], get removalWaits() { return mocks.waits; }, get deviceRemoval() { return mocks.removal; }, waitingFor: () => null },
}));

import DevicesSection from './DevicesSection.svelte';

it('the button is on for the device whose root the removal under way waits for, and off for any other', () => {
  const rng = insecureSeededRng('second button'), keys = { here: newDeviceKey(rng), lost: newDeviceKey(rng), maker: newDeviceKey(rng), other: newDeviceKey(rng) };
  const s = scenario(Object.fromEntries(Object.entries(keys).map(([k, key]) => [k, { key, owner: 'dad' }])) as never); s.standardFamily(); for (const k of Object.values(keys)) s.bindChild('dadPhone', k); s.batch('dadPhone');
  const view = (): Snapshot => { const ledger = buildLedger(s.input()); return { ledger, model: buildModel(ledger), records: s.fx.records, highWater: ledger.openedHighWater }; };
  const dad = s.fx.people.dad.pubkey, entry = view().ledger.record.vaults.find((v) => v.pubkey === dad)!;
  s.fact(keys.maker, 'dad', 'private', successorConfig(view(), entry, rootFingerprint('5e'.repeat(32)), 2, '2026-01-01T00:00:00.000Z').req.content as never);
  const step = { vaultId: entry.vaultId, owner: dad, fp: null, n: 0, locked: false, configured: false, hello: false };
  const removal: DeviceRemovalProgress = { v: 1, device: keys.lost.pubkey, confirmed: true, vaults: [step], record: null, stay: [], cut: currentCut(view(), keys.lost.pubkey, dad) };
  mocks.snap = view(); mocks.me = { person: dad, device: keys.here.pubkey };
  /** How many of the buttons in this parent's own part are on, of all that are there. */
  const on = (p: DeviceRemovalProgress | null): [number, number] => { mocks.removal = p; const own = render(DevicesSection, { props: {} }).body.split('<section').find((x) => x.split('</h2>')[0]!.includes('Dad'))!, all = [...own.matchAll(/<button type="button" class="danger"( disabled[^>]*)?>[^<]*(?:<!--[^]*?-->)*Remove this device/g)]; return [all.filter((m) => m[1] === undefined).length, all.length]; };
  const [, all] = on(null); expect(all).toBeGreaterThan(2); expect(on(null)).toEqual([all, all]);
  // The root is here, or it isn't known yet that it is missing.
  expect(on(removal)[0]).toBe(0);
  mocks.waits = { [keys.lost.pubkey]: { kind: 'keys', names: [''] }, [keys.maker.pubkey]: { kind: 'keys', names: [''] } }; expect(on(removal)[0]).toBe(1);
  // Before the yes, with its root named, for the one being removed itself, and with two under way already: none.
  for (const p of [{ ...removal, confirmed: false }, { ...removal, vaults: [{ ...step, configured: true }] }, { ...removal, device: keys.maker.pubkey }, { ...removal, beside: removal }]) expect(on(p)[0]).toBe(0);
});
