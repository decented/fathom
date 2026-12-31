import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { snapshotOf } from '../../../../test/fixtures/views';
import { deviceItemId } from '../../core';
import { newDeviceKey } from '../../core/events/fact-event';
import { insecureSeededRng } from '../../core/ports';
import WaitsLine from '../settings/WaitsLine.svelte';
import { waitsFor } from './waits-line';

// The line of a device that waits for a yes (spec 15 §1, 04 §5): when it is due, and what it and the pages under it say. The whole app is in app/waits-says-so.test.ts.
const said = (by: string | null): string => render(WaitsLine, { props: { by } }).body.replace(/<!--.*?-->/g, '').replaceAll('&#39;', "'");

/** A new device of Mum's and one of Dad's, each bound and in no version of the record. */
function waiting(o: { offline?: true } = {}) {
  const mums = newDeviceKey(insecureSeededRng('waits-line-mum')), dads = newDeviceKey(insecureSeededRng('waits-line-dad'));
  const s = scenario({ mums: { key: mums, owner: 'mum' }, dads: { key: dads, owner: 'dad' } }, o); s.standardFamily(); s.bindChild('mumPhone', mums); s.batch('mumPhone'); s.bindChild('dadPhone', dads); s.batch('dadPhone');
  const { mum, dad, sam } = s.fx.people;
  return { s, mums, dads, mum: { person: mum.pubkey, device: mums.pubkey }, dad: { person: dad.pubkey, device: dads.pubkey }, sam: { person: sam.pubkey, device: s.fx.devices.samPhone.pubkey } };
}

describe('when a device says that it waits for a yes', () => {
  it('while the record doesn\'t list it: the managing parent\'s name for another parent, nobody\'s for the managing parent\'s own', () => {
    const { s, mum, dad } = waiting(), snap = snapshotOf(s);
    expect([waitsFor(snap, dad), waitsFor(snap, mum)]).toEqual([{ by: 'Mum' }, { by: null }]);
  });
  it('never on a listed device, a child\'s or a parent\'s, nor before there is a record or a binding to read', () => {
    const { s, mum, sam } = waiting(), snap = snapshotOf(s), listed = { ...mum, device: s.fx.devices.mumPhone.pubkey };
    expect([waitsFor(snap, sam), waitsFor(snap, listed), waitsFor(null, mum), waitsFor(snap, null), waitsFor(snap, { ...mum, device: 'a'.repeat(64) })]).toEqual([null, null, null, null, null]);
  });
  it('never with sync off: no record travels, so no yes could arrive', () => {
    const { s, mum, dad } = waiting({ offline: true }), snap = snapshotOf(s);
    expect([waitsFor(snap, dad), waitsFor(snap, mum)]).toEqual([null, null]);
  });
  it('never on a removed device, whose own line stands there', () => {
    const { s, dad, dads } = waiting();
    s.removeByIdentity('mumPhone', dads, 'dad', '0'); s.batch('mumPhone');
    expect(waitsFor(snapshotOf(s), dad)).toBeNull();
  });
  it('never on a signer-only device, which is sent no keys, nor in a profile the family doesn\'t have', () => {
    const { s, mum, dad, mums } = waiting();
    expect(waitsFor(snapshotOf(s), { ...dad, unlisted: true })).toBeNull();
    expect(waitsFor(snapshotOf(s), { ...dad, unlisted: true, inFamily: true })).toEqual({ by: 'Mum' });
    s.fact(mums, 'mum', 'family', { type: 'device', item: deviceItemId(mum.device), op: 'edit', set: { signer_only: true } }); s.batch(mums);
    expect(waitsFor(snapshotOf(s), mum)).toBeNull();
  });
  it('not for the managing parent\'s own where every other listed device of theirs is removed: there is none to say yes on', () => {
    const { s, mum, dad } = waiting();
    s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'); s.batch('dadPhone');
    expect([waitsFor(snapshotOf(s), mum), waitsFor(snapshotOf(s), dad)]).toEqual([null, { by: 'Mum' }]);
  });
  it('not for the managing parent\'s own while a restore is being finished, which lists the device as its last step', () => {
    const { s, mum, dad } = waiting(), snap = snapshotOf(s);
    expect([waitsFor(snap, mum, true), waitsFor(snap, dad, true)]).toEqual([null, { by: 'Mum' }]);
  });
});

describe('the words of a device that waits', () => {
  it('for a child or another guardian: whose yes', () => {
    expect(said('Mum')).toMatch(/^<div class="line[^"]*" role="status"><p>Mum hasn’t said yes to this device yet\. Until then, what was written on other devices may be missing here\.<\/p><\/div>$/);
  });
  it('for the managing guardian, or somebody alone: where to say it', () => {
    expect(said(null)).toContain('<p>You haven’t said yes to this device yet. Do that when Fathom asks, here or on your other device. Until then, what was written elsewhere may be missing here.</p>');
  });
  it('in place of saying that nothing was ever written', () => {
    expect(JSON.parse(readFileSync(new URL('../../../../messages/en-GB.json', import.meta.url), 'utf8'))['waits.nothingHere']).toBe('Nothing to show on this device yet.');
    const pages = ['log/LogList', 'timeline/TimelineScreen', 'timeline/PortfolioPanel', 'plan/ProjectList', 'plan/TodoList', 'plan/HabitsScreen', 'today/TodayScreen', 'settings/CalendarsSection'];
    expect(pages.filter((page) => !readFileSync(new URL(`../${page}.svelte`, import.meta.url), 'utf8').includes("t('waits.nothingHere')"))).toEqual([]);
  });
  it('is in the page of the signed-in frame, loaded only where it is needed', () => {
    const frame = readFileSync(new URL('./AppFrame.svelte', import.meta.url), 'utf8');
    expect(frame.indexOf("part(import('../settings/WaitsLine.svelte'))")).toBeGreaterThan(frame.indexOf('<main id="main"'));
    expect(frame).toMatch(/\{#if waits\}\{#await part\(import\('\.\.\/settings\/WaitsLine\.svelte'\)\)/);
    expect(frame).not.toContain('waits.guardian');
  });
});
