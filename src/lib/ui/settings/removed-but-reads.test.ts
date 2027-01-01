import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { currentCut, successorConfig } from '../../app/device-removal';
import { familyFact } from '../../app/records';
import { rotationConfig } from '../../app/tier-rotation';
import { newDeviceKey, parseFamilyRecord, rootFingerprint, type Snapshot } from '../../core';
import { buildLedger } from '../../core/model/ledger';
import { buildModel } from '../../core/model/model';
import { insecureSeededRng } from '../../core/ports';

// What the Devices screen says of a removed device for as long as a vault this person writes in is still on keys that device has (spec 04 §6): the real section over the accepted facts, with only the shell and the
// flows of this session stood in for.

const mocks = vi.hoisted(() => ({ snap: null as unknown, me: { person: '', device: '' }, done: [] as string[], cutDone: [] as string[], keysWaiting: null as string | null }));
vi.mock('../shell/shell.svelte', () => ({ shell: { db: null, after: () => () => undefined, snap: { get profile() { return { id: 'p', ...mocks.me, role: 'guardian' }; }, profiles: [], session: null, sessionState: { signer: 'ok', signerLink: 'nip46', scheduler: { waiting: [] } } } } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return mocks.snap; } }) }));
vi.mock('./local-state.svelte', () => ({ localSettingsState: () => ({ get status() { return { kind: 'loading' }; } }) }));
vi.mock('./family-host.svelte', () => ({
  cutId: (device: string) => `cut-${device}`,
  familyHost: { cuts: [], get cutDone() { return mocks.cutDone; }, cutting: new Set<string>(), get devicesRemoved() { return mocks.done; }, removalWaits: {}, deviceRemoval: null, waitingFor: () => null },
}));

import DevicesSection from './DevicesSection.svelte';

const rng = insecureSeededRng('removed but reads'), fresh = newDeviceKey(rng), laptop = newDeviceKey(rng), fps = ['5e', '6e', '7e'].map((x) => rootFingerprint(x.repeat(32)));
type S = ReturnType<typeof scenario>;
type Kid = 'sam' | 'ada';
const view = (s: S): Snapshot => { const ledger = buildLedger(s.input(s.events)); return { ledger, model: buildModel(ledger), records: s.fx.records, highWater: ledger.openedHighWater }; };
const entryOf = (s: S, who: 'mum' | 'dad' | Kid) => view(s).ledger.record.vaults.find((v) => v.pubkey === s.fx.vaults[who].owner)!;
const moves = (s: S, by: 'mumPhone' | 'dadPhone', who: 'mum' | 'dad' | Kid, tier: 'own' | 'family', gone: string) => s.fact(by, who, who === 'sam' || who === 'ada' ? 'keepers' : 'private', rotationConfig(view(s), entryOf(s, who), [tier], [gone])!.req.content as never);
const family = (noLink?: [Kid, 'mum' | 'dad'][]) => { const s = scenario({ fresh: { key: fresh, owner: 'dad' }, laptop: { key: laptop, owner: 'dad' } }, noLink ? { noLink } : {}); s.standardFamily(); return s; };
/** The row of `device` as `who` sees it on that phone. */
function row(s: S, who: 'mum' | 'dad', on: string, device: string): string | null {
  mocks.snap = view(s); mocks.me = { person: s.fx.people[who].pubkey, device: on };
  const at = [...(mocks.snap as Snapshot).model.items.values()].find((i) => i.type === 'device' && i.result.state?.fields['device'] === device); if (!at) throw new Error('no such device');
  const name = device === s.fx.devices.samPhone.pubkey ? 'Sam' : device === s.fx.devices.tabletAda.pubkey ? 'Ada' : 'Dad';
  const section = render(DevicesSection, { props: {} }).body.split('<section').find((x) => new RegExp(`</[^>]*>[^<]*${name}|> ?${name}`).test(x.split('</h2>')[0]!)); if (!section) return null;
  return section.split('<li').slice(1).map((li) => li.replace(/^[^>]*>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).filter((li) => /Removed|Being removed/.test(li)).join(' | ') || null;
}
const READS = 'can still read what your family writes', NOT_YET = 'Being removed, not finished yet';
beforeEach(() => { mocks.done = []; mocks.cutDone = []; });

describe('a child\'s removed device', () => {
  it('is "Removed" on a parent\'s phone only once the child\'s own keys and that parent\'s have moved on without it', () => {
    const s = family(), gone = s.fx.devices.samPhone.pubkey, mum = s.fx.devices.mumPhone.pubkey, dad = s.fx.devices.dadPhone.pubkey;
    s.removeByIdentity('mumPhone', 'samPhone', 'mum', '0'); s.batch('mumPhone');
    for (const [who, on] of [['mum', mum], ['dad', dad]] as const) { expect(row(s, who, on, gone), who).toContain(NOT_YET); expect(row(s, who, on, gone), who).toContain(READS); }
    moves(s, 'mumPhone', 'sam', 'own', gone); moves(s, 'mumPhone', 'mum', 'family', gone);
    expect(row(s, 'mum', mum, gone)).toMatch(/^Device Web browser Removed/); expect(row(s, 'mum', mum, gone)).not.toContain(READS);
    // What Dad himself writes is still under the keys it has.
    expect(row(s, 'dad', dad, gone)).toContain(NOT_YET); expect(row(s, 'dad', dad, gone)).toContain(READS);
    moves(s, 'dadPhone', 'dad', 'family', gone); expect(row(s, 'dad', dad, gone)).toMatch(/^Device Web browser Removed/); expect(row(s, 'dad', dad, gone)).not.toContain(READS);
  });
  it('the child\'s own keys count for a parent the child has no link to as well', () => {
    const s = family([['sam', 'dad']]), gone = s.fx.devices.samPhone.pubkey, dad = s.fx.devices.dadPhone.pubkey;
    s.removeByIdentity('mumPhone', 'samPhone', 'mum', '0'); s.batch('mumPhone'); moves(s, 'dadPhone', 'dad', 'family', gone);
    expect(row(s, 'dad', dad, gone)).toContain(NOT_YET); moves(s, 'mumPhone', 'sam', 'own', gone); expect(row(s, 'dad', dad, gone)).toMatch(/^Device Web browser Removed/);
  });
  it('nor where the child has a link to no parent, so that nobody moves the child\'s keys on', () => {
    const s = family([['sam', 'mum'], ['sam', 'dad']]), gone = s.fx.devices.samPhone.pubkey, dad = s.fx.devices.dadPhone.pubkey;
    s.removeByDevice('dadPhone', 'samPhone', '0'); s.batch('dadPhone'); moves(s, 'dadPhone', 'dad', 'family', gone); expect(row(s, 'dad', dad, gone)).toContain(NOT_YET); expect(row(s, 'dad', dad, gone)).toContain(READS);
  });
  it('a child\'s device that is done says nothing of one that isn\'t', () => {
    const s = family(), ada = s.fx.devices.tabletAda.pubkey, sam = s.fx.devices.samPhone.pubkey, mum = s.fx.devices.mumPhone.pubkey;
    s.removeByIdentity('mumPhone', 'samPhone', 'mum', '0'); s.batch('mumPhone'); moves(s, 'mumPhone', 'sam', 'own', sam); moves(s, 'mumPhone', 'mum', 'family', sam);
    s.removeByIdentity('mumPhone', 'tabletAda', 'mum', '0'); s.batch('mumPhone');
    expect(row(s, 'mum', mum, sam)).toMatch(/^Device Web browser Removed/); expect(row(s, 'mum', mum, ada)).toContain(NOT_YET);
  });
});

describe('a parent\'s own removed device', () => {
  const removed = (word: 'device' | 'identity') => {
    const s = family(); s.bindChild('dadPhone', laptop); s.batch('dadPhone'); const phone = s.fx.devices.dadPhone.pubkey, cut = currentCut(view(s), phone, s.fx.people.dad.pubkey);
    if (word === 'device') s.removeByDevice(laptop, 'dadPhone', cut); else s.removeByIdentity(laptop, 'dadPhone', 'dad', cut);
    s.batch(laptop); s.selfBind(fresh); return { s, phone };
  };
  it.each(['device', 'identity'] as const)('isn\'t "Removed" before every vault it had the root of has the next one, on any of their phones, whoever signed it: %s', (word) => {
    const { s, phone } = removed(word);
    for (const on of [fresh.pubkey, laptop.pubkey]) { expect(row(s, 'dad', on, phone)).toContain(NOT_YET); expect(row(s, 'dad', on, phone)).toMatch(/can still read what (your family|you)/); }
    for (const [i, who] of (['dad', 'sam', 'ada'] as const).entries()) {
      expect(row(s, 'dad', fresh.pubkey, phone), who).toContain(NOT_YET);
      s.fact(laptop, who, who === 'dad' ? 'private' : 'keepers', successorConfig(view(s), entryOf(s, who), fps[i]!, 2, '2026-01-01T00:00:00.000Z').req.content as never);
    }
    for (const on of [fresh.pubkey, laptop.pubkey]) { expect(row(s, 'dad', on, phone)).toMatch(/^Device Web browser Removed/); expect(row(s, 'dad', on, phone)).not.toContain('can still read'); }
  });
  it('has the button to have the new keys made now in its own row, once they have been waited for for hours', () => {
    const { s, phone } = removed('identity'); listDevices(s, 'dad', fresh, laptop); s.fx.records.push(parseFamilyRecord(s.fx.recordEvents.at(-1)!)!); s.fact('mumPhone', 'mum', 'family', familyFact(s.fx.recordEvents.at(-1)!).content); const now = row(s, 'dad', fresh.pubkey, phone); expect(now).toContain('You can press “Remove this device” below to use them now.');
    expect(render(DevicesSection, { props: {} }).body.split('<li').find((li) => li.includes('to use them now'))).toMatch(/<button type="button" class="danger">[^<]*Remove this device/);
  });
  it('has no row on the other parent\'s phone', () => {
    const { s, phone } = removed('identity'); expect(row(s, 'mum', s.fx.devices.mumPhone.pubkey, phone)).toBeNull();
  });
});

describe('what the screen says once a removal has ended here', () => {
  const text = (): string => render(DevicesSection, { props: {} }).body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  it('never that an old device of a child is removed while it can still read', () => {
    const s = family(), gone = s.fx.devices.samPhone.pubkey, mum = s.fx.devices.mumPhone.pubkey; mocks.cutDone = [s.fx.people.sam.pubkey];
    s.removeByIdentity('mumPhone', 'samPhone', 'mum', '0'); s.batch('mumPhone'); row(s, 'mum', mum, gone);
    expect(text()).not.toContain('Sam\'s old device is removed.'); expect(text()).toContain('Sam’s old device is being removed. Until the new keys are made, it can still read what your family writes.');
    moves(s, 'mumPhone', 'sam', 'own', gone); moves(s, 'mumPhone', 'mum', 'family', gone); row(s, 'mum', mum, gone); expect(text()).toContain('Sam\'s old device is removed.'); expect(text()).not.toContain('is being removed');
  });
});
