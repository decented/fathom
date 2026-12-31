import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LookResult } from '../../app/look-for-sync';

// Spec 05 §1 "Sync turned off, and on again": the section that offers the press, and what it says for each outcome. The real component; only the open profile and its session are stood in for.

const mocks = vi.hoisted(() => ({ session: null as object | null, role: 'guardian' as string, person: 'dad', snapshot: null as unknown }));
vi.mock('../shell/shell.svelte', () => ({ shell: { editsHeld: false, snap: { get session() { return mocks.session; }, get profile() { return { id: 'p', person: mocks.person, device: 'phone', role: mocks.role }; } } } }));
vi.mock('./local-state.svelte', () => ({ localSettingsState: () => ({ get snapshot() { return mocks.snapshot; } }) }));

import LookForSync from './LookForSync.svelte';
import { syncLook } from './look-for-sync.svelte';

const ONE = 'wss://one.example', TWO = 'wss://two.example';
const FOUND: LookResult = { kind: 'looked', sync: 'on', unread: [], gap: false, more: false }, OFF: LookResult = { ...FOUND, sync: 'off' };
const HELP = 'Sync is off, so this device asks no relay by itself.', ON_AGAIN = 'Sync is on again. What was written in between now goes out and comes in by itself.', STILL = 'Sync is still off in the newest version';
const html = (): string => render(LookForSync, { props: {} }).body.replace(/<!--[\s\S]*?-->/g, '');
const text = (): string => html().replace(/<[^>]*>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/\s+/g, ' ').trim();
/** What the section says of a look: the words in its live region. */
const said = (): string => { const body = html(), at = body.indexOf('role="status"'); return at < 0 ? '' : body.slice(body.indexOf('>', at) + 1, body.lastIndexOf('</section>')).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(); };

/** The versions a phone holds, as their storage; `listed`: whether the newest lists this phone. */
function holds(modes: readonly (1 | 2)[], o: { managing?: string; listed?: boolean; others?: boolean } = {}): void {
  const records = modes.map((mode, n) => ({ eventId: `v${n + 1}`, version: n + 1, storage: mode === 1 ? { mode } : { mode, relays: [ONE, TWO], media: [] } }));
  mocks.snapshot = { records, ledger: { devices: new Map(), identityCuts: () => [], record: { ...records.at(-1)!, managing: o.managing ?? 'mum', guardians: [{ pubkey: 'mum' }, { pubkey: 'dad' }], devices: { [mocks.person]: [...(o.listed === false ? [] : ['phone']), ...(o.others ? ['laptop'] : [])] } } } };
}
/** One press, which ends with `result`. */
async function press(result: LookResult | Promise<LookResult>): Promise<{ cancelled: () => number }> {
  let cancelled = 0;
  mocks.session ??= { closed: false, snapshot: () => mocks.snapshot };
  Object.assign(mocks.session, { lookForSync: () => ({ result: Promise.resolve(result), settled: Promise.resolve(), cancel: () => { cancelled++; } }) });
  syncLook.press(mocks.session as never);
  for (let n = 0; n < 5; n++) await Promise.resolve();
  return { cancelled: () => cancelled };
}
beforeEach(() => { mocks.session = null; mocks.role = 'guardian'; mocks.person = 'dad'; syncLook.watch({}); syncLook.watch(null); holds([2, 1]); });

describe('where it is offered', () => {
  it('with sync off that was on before: what a press does, the relays it asks and what they see, before the press', () => {
    const words = text();
    for (const part of ['Has sync been turned on again?', HELP, 'press “Look for it now” once', 'A press asks these relays, once', "They see this device's internet address and its public key".replace("'", '’'), 'Nothing you wrote is sent', ONE, TWO, 'Look for it now']) expect(words).toContain(part);
    expect(words).not.toContain('My Signet'); expect(said()).toBe('');
  });
  it('not while sync is on, nor where it never was', () => {
    for (const modes of [[2], [1], [1, 1], [2, 1, 2]] as const) { holds(modes); expect(html().trim()).toBe(''); }
  });
  it('not to the managing guardian whose record lists no other device of theirs, but beside "Turn on sync" where it does', () => {
    holds([2, 1], { managing: 'dad' }); expect(html().trim()).toBe('');
    holds([2, 1], { managing: 'dad', others: true }); expect(text()).toContain('Look for it now');
  });
  it('says that My Signet is asked where the family\'s settings do not list the phone, and only to a guardian or an adult', () => {
    holds([2, 1], { listed: false }); expect(text()).toContain('Fathom also asks for messages to you, and My Signet is asked to open them. The relays then see your public key too.');
    mocks.role = 'adult'; expect(text()).toContain("Your settings don't list this device yet".replace("'", '’'));
    mocks.role = 'child'; mocks.person = 'sam'; holds([2, 1], { listed: false }); expect(text()).not.toContain('My Signet'); expect(text()).toContain('Look for it now');
  });
  it('speaks of one\'s own devices to an adult alone', () => { mocks.role = 'adult'; expect(text()).toContain('If you have turned sync on again on another device'); expect(text()).not.toContain('managing guardian'); });
});

describe('what it says', () => {
  it('while it looks, with a press to stop it', async () => {
    const { cancelled } = await press(new Promise<LookResult>(() => undefined));
    expect(said()).toBe('Looking on the relays. This can take up to three minutes.'); expect(html()).toMatch(/aria-busy="true"/); expect(text()).toContain('Stop looking');
    syncLook.press(mocks.session as never); syncLook.stop(); expect(cancelled()).toBe(1);
  });
  it('stays in place while the version that turned sync on is taken, before the look has ended', async () => {
    await press(new Promise<LookResult>(() => undefined)); holds([2, 1, 2]); expect(said()).toBe('Looking on the relays. This can take up to three minutes.');
  });
  it('once sync is on: that it is, without the button', async () => {
    const waits = press(FOUND); holds([2, 1, 2]); await waits; expect(said()).toBe(ON_AGAIN); expect(text()).not.toContain('Look for it now'); expect(html()).toContain('id="look-h" tabindex="-1"');
  });
  it.each<[string, LookResult, string[], string[]]>([
    ['still off', OFF, [STILL, 'If it was turned on only just now, look again later.'], ['could not be reached']],
    ['a relay that was not read', { ...OFF, unread: [TWO] }, ['These relays could not be reached, or not read to the end', TWO], [STILL, ONE]],
    ['a version it can not take', { ...OFF, gap: true }, ['There is a newer version of your family’s settings, but this device can’t take it yet.'], [STILL]],
    ['a version it can not take, and a relay not read', { ...OFF, gap: true, unread: [ONE] }, ['There is a newer version', 'These relays could not be reached', ONE], [STILL]],
    ['My Signet said no', { ...OFF, signer: true }, ['My Signet did not open the messages to you'], [STILL]],
    ['more messages than a press opens', { ...OFF, more: true }, ['Press again to go on.'], [STILL, 'My Signet did not']],
    ['stopped', { kind: 'stopped' }, ['The look ended before it was done. Press again to look.'], [STILL]],
    ['offline', { kind: 'refused', reason: 'offline' }, ['This device is offline. Look again once it is online.'], [STILL]],
    ['not now', { kind: 'refused', reason: 'not-now' }, ['Fathom can’t look just now. Try again in a moment.'], [STILL]],
  ])('%s', async (_name, result, says, not) => {
    await press(result); const words = said();
    for (const part of says) expect(words).toContain(part);
    for (const part of not) expect(words).not.toContain(part);
    expect(words).not.toContain(ON_AGAIN); expect(text()).toContain('Look for it now');
  });
  it('says nothing of an earlier look once the version has changed since', async () => {
    const waits = press(FOUND); holds([2, 1, 2]); await waits; expect(said()).toBe(ON_AGAIN);
    // Other settings change, and sync is still on.
    holds([2, 1, 2, 2]); expect(said()).toBe(ON_AGAIN);
    holds([2, 1, 2, 2, 1]); expect(said()).toBe(''); expect(text()).toContain('Look for it now');
    await press(OFF); expect(said()).toContain(STILL);
    holds([2, 1, 2, 2, 1, 2]); expect(html().trim()).toBe('');
    holds([2, 1, 2, 2, 1, 2, 1]); expect(said()).toBe('');
  });
  it('nor of one in another session', async () => {
    await press(OFF); expect(said()).toContain(STILL); mocks.session = { closed: false, snapshot: () => mocks.snapshot }; expect(said()).toBe('');
  });
});
