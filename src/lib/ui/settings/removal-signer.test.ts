import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { snapshotOf } from '../../../../test/fixtures/views';
import type { DeviceRemovalProgress, RerootStep } from '../../app/device-removal';

// What the row of a device being removed says while the removal waits for the signer (04 §6), and the connect page meanwhile (01 §2).
const state = vi.hoisted(() => ({ signer: 'unreachable' as string, link: null as string | null, cleared: null as string | null, waits: 'cant-reach-signer' as string | undefined, removal: null as unknown }));
vi.mock('../shell/shell.svelte', () => ({ shell: { retryWork: vi.fn(), get snap() { return { profile: null, profiles: [], sessionState: { signer: state.signer, signerLink: state.link, signerTrouble: null, signerCleared: state.cleared, readOnly: false } }; } } }));
vi.mock('./family-host.svelte', () => ({ familyHost: { waitingFor: () => (state.waits === undefined ? undefined : { what: 'device-removal', reason: state.waits }), get deviceRemoval() { return state.removal; } } }));
const { default: RemovalSigner } = await import('./RemovalSigner.svelte');
const { default: SignerAgain } = await import('./SignerAgain.svelte');

const VAULT: RerootStep = { vaultId: 'ab'.repeat(16), owner: 'cd'.repeat(32), fp: null, n: 2, locked: false, configured: false, hello: false }, DONE: RerootStep = { ...VAULT, fp: 'ef'.repeat(32), locked: true, configured: true };
/** Mum's phone, with her tablet being removed: not yet cut, cut by a device, or cut by her identity too. */
const family = (cut: 'none' | 'by a device' | 'signed') => {
  const s = scenario(); s.standardFamily(); const tablet = s.fx.devices.dadPhone.pubkey, snapshot = snapshotOf(s), bound = snapshot.ledger.devices.get(tablet)!;
  const cuts = cut === 'none' ? [] : [{ cut: '3:' + 'a'.repeat(64), by: cut === 'signed' ? 'identity' : 'device' }];
  const ledger = { ...snapshot.ledger, devices: new Map<string, unknown>([...snapshot.ledger.devices, [tablet, { ...bound, cut: cuts[0]?.cut ?? null, cuts }]]), identityCuts: () => cuts.filter((one) => one.by === 'identity') };
  return { snapshot: { ...snapshot, ledger } as unknown as typeof snapshot, tablet };
};
const row = (cut: Parameters<typeof family>[0], o: { confirmed?: boolean; vaults?: RerootStep[] } = {}): string => {
  const { snapshot, tablet } = family(cut), removal: DeviceRemovalProgress = { v: 1, device: tablet, confirmed: o.confirmed ?? true, vaults: o.vaults ?? [VAULT], record: null, stay: [] };
  return render(RemovalSigner, { props: { snapshot, removal } }).body.replace(/<!--.*?-->/g, '');
};
const text = (html: string): string => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const CONNECT = '<a class="button" href="/settings/this-device/connect">Connect My Signet</a>';

describe('the row of a device being removed, while the removal waits for My Signet', () => {
  beforeEach(() => { Object.assign(state, { signer: 'unreachable', link: null, cleared: null, waits: 'cant-reach-signer' }); });
  it('without a signer it says what holds and what doesn\'t at each stage, and offers to connect one', () => {
    for (const signer of ['unreachable', 'none']) {
      state.signer = signer;
      const said = [row('none', { confirmed: false, vaults: [] }), row('none'), row('by a device'), row('by a device', { vaults: [DONE] })];
      expect(said.map((html) => html.includes(CONNECT))).toEqual([true, true, true, true]);
      expect(said.map((html) => /nothing has changed yet: .* still gets everything/.test(text(html)))).toEqual([true, false, false, false]);
      expect(said.map((html) => /a phone that knows of this removal sends .* no new keys\. But it doesn’t take effect until you sign/.test(text(html)))).toEqual([false, true, false, false]);
      expect(said.map((html) => /your keys aren’t changed yet/.test(text(html)))).toEqual([false, false, true, false]);
      expect(said.map((html) => /your keys are changed, and .* is sent none of them\. But until you sign/.test(text(html)))).toEqual([false, false, false, true]);
    }
  });
  it('with a connection that doesn\'t answer it offers to sign, and to connect again in case My Signet was on the removed device', () => {
    Object.assign(state, { signer: 'connected', waits: 'signer-asleep' });
    const html = row('by a device'); expect(text(html)).toBe('If My Signet was on the device you’re removing, connect it again. The removal carries on from where it is. Sign with My Signet Connect My Signet'); expect(html).toContain(CONNECT);
    state.link = 'nip55'; expect(text(row('by a device'))).toBe('Sign with My Signet');
  });
  it('says nothing while the removal is at work, once it was refused (that has its own "Try again"), or once it is signed', () => {
    for (const waits of [undefined, 'working', 'signer-refused']) { Object.assign(state, { signer: 'connected', waits }); expect(text(row('by a device'))).toBe(''); }
    Object.assign(state, { signer: 'unreachable', waits: undefined }); expect(text(row('signed'))).toBe('');
  });
});

describe('the connect page while a removal waits', () => {
  beforeEach(() => { Object.assign(state, { signer: 'unreachable', link: null, cleared: null, waits: 'cant-reach-signer', removal: { device: 'ab'.repeat(32) } }); });
  it('pairs though the stored link is still there, and says that the removal carries on', () => {
    for (const signer of ['unreachable', 'connected']) { state.signer = signer; const said = text(render(SignerAgain).body); expect(said).toContain('A device is being removed, and that waits for your signature.'); expect(said).not.toContain('nothing to do here'); }
    state.removal = null; expect(text(render(SignerAgain).body)).toContain('There is nothing to do here.');
  });
  it('asks for a new link in the old one\'s place only while a removal waits, and leads back to it', () => {
    const source = readFileSync('src/lib/ui/settings/SignerAgain.svelte', 'utf8'); expect(source).toContain('shell.pairAgain(mode, hooks, signal, removal)'); expect(source).not.toContain('href="/settings/this-device"');
    expect(readFileSync('src/lib/ui/shell/shell.svelte.ts', 'utf8')).toMatch(/signal: AbortSignal, replace = false\)[^]*pairAgainPorts\(mode, hooks\), signal, \{ replace \}\)/);
  });
  it('leaves My Signet on this phone its own way out', () => { state.link = 'nip55'; expect(text(render(SignerAgain).body)).toContain('Fathom cannot reach My Signet on this phone'); });
});
