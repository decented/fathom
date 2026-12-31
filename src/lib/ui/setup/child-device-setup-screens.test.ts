import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { encodeDeviceSetupQr } from '../../core/sync/device-setup-qr';
import { createChildDeviceSetupSource } from './child-device-setup-source.svelte';
import { childTargetLimited } from './child-device-setup-target.svelte';

// As the server renderer draws it (the repository has no DOM test environment; the hint stages and the presses are driven by test/e2e/child-device-scan.spec.ts).
vi.mock('../../platform/browser/setup-network-status', () => ({ onSetupNetworkWaiting: () => () => {}, setupNetworkWaiting: () => false }));
const { default: ChildTarget } = await import('./ChildDeviceSetupTarget.svelte');
const childScreen = (state: object): string => render(ChildTarget, { props: { controller: { state: { phase: 'idle', words: null, hello: null, installing: false, by: null, error: null, ...state }, start: async () => {}, close: async () => {} } as never,
  clock: { nowSeconds: () => 100 } as never, timers: { schedule: () => () => {} } as never } }).body;

const { default: ChildSource } = await import('./ChildDeviceSetupSource.svelte');
const guardianScreen = (state: object): string => render(ChildSource, { props: { name: 'Sam', controller: { state: { phase: 'idle', qr: null, words: null, held: null, relay: null, why: null, error: null, ...state }, start: async () => {}, close: async () => {} } as never,
  clock: { nowSeconds: () => 100 } as never, timers: { schedule: () => () => {} } as never } }).body.replace(/&#39;/g, '’');

// What the core issues for a child's device: the canonical payload, drawn in its compact form.
const childWire = encodeDeviceSetupQr({ v: 1, type: 'fathom-child-device-setup', familyId: '01'.repeat(16), person: 'a'.repeat(64), manager: '03'.repeat(32), device: 'd'.repeat(64),
  code: '05'.repeat(16), issuedAt: 1000, expiresAt: 1600, anchor: '06'.repeat(32), floorVersion: 1, head: '07'.repeat(32), headVersion: 1, chainDigest: '08'.repeat(32), relays: ['wss://one.example'] }, () => {});

describe('a child\'s set-up source past the hidden limit', () => {
  it('draws no code or words from the moment it closes, however long the reader takes to stop', async () => {
    let stopped!: () => void;
    const reading = new Promise<void>(resolve => { stopped = resolve; });
    const core = { issueChildDeviceSetup: async () => ({ ok: true, ceremony: 'c', qr: childWire }), closeChildDeviceSetup: vi.fn(), authenticateRelay: vi.fn() };
    const source = createChildDeviceSetupSource(core as never, 'a'.repeat(64), { collect: (() => reading) as never });
    await source.start();
    expect(source.state.phase).toBe('showing'); expect(source.state.qr).not.toBeNull();
    const closing = source.close();
    // Before the reader has stopped.
    expect(source.state).toMatchObject({ phase: 'closed', qr: null, words: null });
    expect(core.closeChildDeviceSetup).not.toHaveBeenCalled();
    stopped(); await closing;
    expect(core.closeChildDeviceSetup).toHaveBeenCalledWith('c');
  });
});

describe('a child\'s set-up target and the hidden limit', () => {
  it('the limit applies to the words and to receiving, and not once the install has begun: closing under it would zero the key being written', () => {
    expect(childTargetLimited({ phase: 'words', words: ['a'], installing: false })).toBe(true);
    expect(childTargetLimited({ phase: 'receiving', words: ['a'], installing: false })).toBe(true);
    expect(childTargetLimited({ phase: 'receiving', words: ['a'], installing: true })).toBe(false);
    expect(childTargetLimited({ phase: 'idle', words: null, installing: false })).toBe(false);
  });
});

describe('a child\'s scan screen before the preview plays', () => {
  it('says it is loading, as the adult\'s does, rather than showing an empty box', () => {
    const html = childScreen({ phase: 'camera' });
    expect(html).toContain('<p role="status">Loading</p>'); expect(html).not.toContain('Hold the other device');
    expect(html).not.toContain('Scan the guardian'); // the scan has begun: no second Scan button
  });
  it('offers the Scan button and no Loading before the scan begins', () => {
    const html = childScreen({ phase: 'idle' });
    expect(html).toContain('Scan the guardian’s code'); expect(html).not.toContain('Loading');
  });
});

describe('a child\'s scan that ends without a usable code', () => {
  it('an expired code says so, as the adult\'s does, and shows no scan button or words', () => {
    const html = childScreen({ phase: 'expired' });
    expect(html).toContain('That set-up code has expired. On the other device, make a new code. Then press Back and scan the new one. If this keeps happening, check the date and time in this device');
    expect(html).not.toContain('Scan the guardian'); expect(html).not.toContain('Setup has paused');
  });
  it('a clock that went backwards says to check the date and time', () => {
    const html = childScreen({ phase: 'held', error: 'clock-rollback' }).replace(/&#39;/g, '’');
    expect(html).toContain('Check the date and time in this device’s settings'); expect(html).not.toContain('Setup has paused');
  });
  it('a failure with no reason still says the pause', () => {
    const html = childScreen({ phase: 'held', error: new Error('x') });
    expect(html).toContain('Setup has paused. Nothing is lost. Press Back, then start this step again.'); expect(html).not.toContain('expired');
  });
  it('a send again that was refused says why and keeps Receive; a second try only where the clock can be put right', () => {
    const html = childScreen({ phase: 'words', words: ['a', 'b', 'c', 'd'], hello: 'refused', error: 'expired' }).replace(/&#39;/g, '’');
    expect(html).toContain('This set-up code has run out, so the words can’t be sent again.'); expect(html).not.toContain('Send them again'); expect(html).toContain('Receive setup data');
    const clock = childScreen({ phase: 'words', words: ['a', 'b', 'c', 'd'], hello: 'refused', error: 'clock-rollback' }).replace(/&#39;/g, '’');
    expect(clock).toContain('Check the date and time in this device’s settings, then press Send them again.'); expect(clock).not.toContain('run out');
    expect(clock).toContain('<button type="button">Send them again</button>'); expect(clock).toContain('Receive setup data');
  });
  it('Send again is offered only where it can go: not during a receive or an install', () => {
    const words = ['a', 'b', 'c', 'd'];
    expect(childScreen({ phase: 'words', words, hello: 'failed' })).toContain('Send them again');
    expect(childScreen({ phase: 'none', words, hello: 'failed' })).toContain('Send them again');
    expect(childScreen({ phase: 'receiving', words, hello: 'failed' })).not.toContain('Send them again');
    expect(childScreen({ phase: 'receiving', words, hello: 'failed', installing: true })).not.toContain('Send them again');
  });
});

describe('a guardian\'s screen when a step of a child\'s set-up fails', () => {
  const only = 'Only a guardian’s own device', servers = 'could not reach the family’s servers';
  it.each([['other-tab', 'Fathom is open in another tab'], ['busy', 'several setup codes waiting'], ['not-ready', 'isn’t ready for this yet']])('no code (%s): the reason and Try again', (why, words) => {
    const html = guardianScreen({ phase: 'not-started', why });
    expect(html).toContain(words); expect(html).toContain('Try again'); expect(html).not.toContain(only); expect(html).not.toContain('Loading');
  });
  it('a confirmation that did not go through: Try again, and not only a guardian\'s device', () => {
    const html = guardianScreen({ phase: 'not-confirmed', why: 'not-ready', words: ['a', 'b', 'c', 'd'] });
    expect(html).toContain('isn’t ready for this yet'); expect(html).toContain('Try again'); expect(html).not.toContain(only);
  });
  it('setup data that could not be made ready says so, and only a failed transport names the servers', () => {
    const html = guardianScreen({ phase: 'send-failed', why: 'not-prepared' });
    expect(html).toContain('couldn’t be made ready on this device'); expect(html).not.toContain(servers); expect(html).toContain('Send the setup data again');
    expect(guardianScreen({ phase: 'send-failed', why: 'other-tab' })).toContain('Fathom is open in another tab');
    const failed = guardianScreen({ phase: 'send-failed', why: 'network' }); expect(failed).toContain(servers); expect(failed).toContain('Send the setup data again');
  });
  it('a new device that was removed meanwhile, and a family too large, are said as they are', () => {
    expect(guardianScreen({ phase: 'refused', why: 'removed' })).toContain('it has been removed'); expect(guardianScreen({ phase: 'refused', why: 'too-large' })).toContain('holds too much');
    expect(guardianScreen({ phase: 'refused', why: 'code-too-large' })).toContain('too long to fit in one setup code');
    expect(guardianScreen({ phase: 'refused' })).toContain(only);
  });
});

describe('a child\'s screen when receiving fails', () => {
  const words = ['a', 'b', 'c', 'd'], screen = (state: object): string => childScreen({ words, ...state }).replace(/&#39;/g, '’');
  it('data that could not be fetched is not told as data that has not arrived, and Receive stays', () => {
    const html = screen({ phase: 'not-fetched' });
    expect(html).toContain('couldn’t be fetched'); expect(html).not.toContain('No setup data arrived yet'); expect(html).toContain('>Receive setup data</button>'); expect(html).not.toContain('Receiving');
  });
  it('data that could not be saved says so, and Receive stays', () => {
    const html = screen({ phase: 'not-saved' });
    expect(html).toContain('couldn’t be saved on this device'); expect(html).toContain('>Receive setup data</button>'); expect(html).not.toContain('Setup has paused'); expect(html).not.toContain('Receiving');
  });
  it('a guardian\'s unfinished request names the guardian and what to do, and takes Receive away', () => {
    const html = screen({ phase: 'being-made', by: 'Alex', words: null });
    expect(html).toContain('Alex’s Fathom on this device'); expect(html).toContain('Open Alex’s Fathom'); expect(html).toContain('new code'); expect(html).not.toContain('already has a profile'); expect(html).not.toContain('>Receive setup data</button>');
  });
});
