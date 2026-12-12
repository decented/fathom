import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { encodeDeviceSetupQr } from '../../core/sync/device-setup-qr';
import { createChildDeviceSetupSource } from './child-device-setup-source.svelte';
import { childTargetLimited } from './child-device-setup-target.svelte';

// As the server renderer draws it (the repository has no DOM test environment; the hint stages and the presses are driven by test/e2e/child-device-scan.spec.ts).
vi.mock('../../platform/browser/setup-network-status', () => ({ onSetupNetworkWaiting: () => () => {}, setupNetworkWaiting: () => false }));
const { default: ChildTarget } = await import('./ChildDeviceSetupTarget.svelte');
const childScreen = (state: object): string => render(ChildTarget, { props: { controller: { state: { phase: 'idle', words: null, hello: null, installing: false, error: null, ...state }, start: async () => {}, close: async () => {} } as never,
  clock: { nowSeconds: () => 100 } as never, timers: { schedule: () => () => {} } as never } }).body;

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
