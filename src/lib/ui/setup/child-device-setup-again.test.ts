import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeDeviceSetupQr, parseChildDeviceSetupQr } from '../../core/sync/device-setup-qr';
import { fixedClock, insecureSeededRng } from '../../core/ports';

// The question on a phone whose profile of the child was removed (spec 01 §7 "The same phone again"), as the controller and the screen hold it. The install itself is app/set-up-again.test.ts,
// and the whole way from the removed line to the new profile app/set-up-again-family.test.ts.
const fake = vi.hoisted(() => ({ qr: null as unknown, install: vi.fn(), prove: vi.fn() }));
vi.mock('../../platform/browser/device-setup-camera', () => ({ captureDeviceSetupCamera: async () => ({}), consumeDeviceSetupCameraScan: () => fake.qr }));
vi.mock('../../platform/browser/setup-network-status', () => ({ onSetupNetworkWaiting: () => () => {}, setupNetworkWaiting: () => false }));
vi.mock('../../core/sync/child-device-setup', () => ({ proveChildDeviceSetup: fake.prove }));
vi.mock('../../app/child-device-setup', () => ({ installChildDevice: fake.install }));
const { childTargetLimited, childTargetReceives, createChildDeviceSetupTarget } = await import('./child-device-setup-target.svelte');
const { default: Screen } = await import('./ChildDeviceSetupTarget.svelte');

fake.qr = parseChildDeviceSetupQr(encodeDeviceSetupQr({ v: 1, type: 'fathom-child-device-setup', familyId: '01'.repeat(16), person: 'a'.repeat(64), manager: '03'.repeat(32), device: 'd'.repeat(64),
  code: '05'.repeat(16), issuedAt: 1000, expiresAt: 1600, anchor: '06'.repeat(32), floorVersion: 1, head: '07'.repeat(32), headVersion: 1, chainDigest: '08'.repeat(32), relays: ['wss://one.example'] }, () => {}));
const REMOVED = { ok: false, reason: 'removed-here', name: 'Sam', profiles: ['p1'] };

async function asked() {
  const collect = vi.fn(async ({ accept }: { accept(wire: string): void }) => { accept('data'); });
  const target = createChildDeviceSetupTarget({ send: (async () => {}) as never, collect: collect as never, install: { rng: insecureSeededRng('again'), clock: fixedClock(1100) } as never });
  await target.start({ video: {} as HTMLVideoElement });
  fake.install.mockResolvedValueOnce(REMOVED);
  await target.receive();
  return { target, collect };
}
const drawn = (controller: object): string => render(Screen, { props: { controller, clock: fixedClock(1100), timers: { schedule: () => () => {} } } as never }).body.replace(/<!--.*?-->/g, '');

describe('the question before a removed profile is replaced', () => {
  beforeEach(() => { fake.install.mockReset(); fake.prove.mockReset().mockImplementation(({ wires }: { wires: string[] }) => ({ wires })); });

  it('names the child and what is lost, has a yes and a Cancel, and no words, Receive or time limit', async () => {
    const { target } = await asked();
    expect(target.state).toMatchObject({ phase: 'removed-here', child: 'Sam', words: null, installing: false, error: null });
    expect([childTargetLimited(target.state), childTargetReceives(target.state.phase)]).toEqual([false, false]);
    const html = drawn(target);
    expect(html).toContain('Sam’s earlier profile on this phone was removed from your family. Setting Sam up again deletes it here. What your family has comes back by itself. What Sam wrote on this phone that your family doesn’t have is then gone for good.');
    expect(html).toMatch(/Set up again<\/button> *<button[^>]*>Cancel<\/button>/);
    expect(html).not.toContain('Receive setup data');
    expect(fake.install.mock.calls[0]![1]).not.toHaveProperty('replaces');
  });

  it('a yes installs the same data for the profiles that were asked about, without asking the relays again', async () => {
    const { target, collect } = await asked();
    fake.install.mockResolvedValueOnce({ ok: true, profile: {} });
    const yes = target.setUpAgain(); expect(target.setUpAgain()).toBe(yes); await yes;
    expect(target.state).toMatchObject({ phase: 'done', child: null });
    expect(fake.install).toHaveBeenCalledTimes(2);
    expect(fake.install.mock.calls[1]![1]).toMatchObject({ replaces: ['p1'], proof: { wires: ['data'] } });
    expect(collect).toHaveBeenCalledTimes(1);
  });

  it('leaving without a yes replaces nothing, and a yes after that does nothing', async () => {
    const { target } = await asked();
    await target.close(); await target.setUpAgain();
    expect(target.state.phase).toBe('closed');
    expect(fake.install).toHaveBeenCalledTimes(1);
  });

  it('there is no yes before the question', async () => {
    const target = createChildDeviceSetupTarget({ send: (async () => {}) as never, collect: (async () => {}) as never, install: { rng: insecureSeededRng('none'), clock: fixedClock(1100) } as never });
    await target.setUpAgain(); await target.start({ video: {} as HTMLVideoElement }); await target.setUpAgain();
    expect(target.state.phase).toBe('words'); expect(fake.install).not.toHaveBeenCalled();
  });

  it('says that the old profile is open in another tab, and takes the yes again', async () => {
    const { target } = await asked();
    fake.install.mockResolvedValueOnce({ ok: false, reason: 'open-elsewhere' });
    await target.setUpAgain();
    expect(target.state).toMatchObject({ phase: 'removed-here', child: 'Sam', error: 'open-elsewhere' });
    expect(drawn(target)).toContain('Fathom is open in another tab or window. Close it, then press Set up again.');
    fake.install.mockResolvedValueOnce({ ok: true, profile: {} });
    await target.setUpAgain();
    expect(target.state.phase).toBe('done');
  });

  it('after a failed save the data can be received again, and the question comes again', async () => {
    const { target } = await asked();
    fake.install.mockRejectedValueOnce(new Error('no space'));
    await expect(target.setUpAgain()).rejects.toThrow('no space');
    expect(target.state).toMatchObject({ phase: 'not-saved', installing: false });
    fake.install.mockResolvedValueOnce(REMOVED);
    await target.receive();
    expect(target.state.phase).toBe('removed-here');
    expect(fake.install.mock.calls.at(-1)![1]).not.toHaveProperty('replaces');
  });
});
