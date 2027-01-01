import { describe, expect, it } from 'vitest';
import type { SyncStatusState } from '../../app/sync-status';
import { statusForProfile } from './status-for-profile';
import { keyRefusalReason, laneMessages, networkMessage, queueBlockerMessage, relayHost, relayStateMessage, serverText } from './sync-status';
import { keysAreOpen, SYNC_TRANSPORT_OFF } from '../../app/sync-status';

const ready: SyncStatusState = {
  kind: 'ready', recordId: 'accepted-record', mode: 2, transport: { network: 'off', publish: 'off', live: 'off', ingress: 'idle', media: 'idle', lastSyncAtSec: null, poolFailed: false, poolKeepsFailing: false, relays: [], lastCatchUpAtSec: null, checks: [], wrapBlocker: null, keysWaiting: null, keysRefused: null, identityRefused: false, inbox: null }, lastBatchAtSec: 123,
  readOnly: false,
  queue: { revision: 'queue', configurationRevision: 'configuration', servers: [], mediaBelowQuorum: [], keyDeliveryRefusals: [], unsent: 0, refused: 0,
    events: { total: 1, acceptedEnough: 0, acceptedEverywhere: 0, allTargetsRefused: 0, blocked: [], tooLarge: { count: 0, relays: [] } },
    blobs: { total: 0, acceptedEnough: 0, acceptedEverywhere: 0, allTargetsRefused: 0, blocked: [], tooLarge: { count: 0, relays: [] } } },
};

describe('local sync status UI ownership', () => {
  it('never reuses a sibling profile queue even when both share the exact family record', () => {
    const guardian = {}, child = {};
    expect(statusForProfile(ready, guardian, child, ready.recordId)).toEqual({ kind: 'loading' });
    expect(statusForProfile(ready, guardian, null, ready.recordId)).toEqual({ kind: 'closed' });
    expect(statusForProfile(ready, guardian, guardian, ready.recordId)).toBe(ready);
  });
  it('hides queue and last-batch metadata when the accepted record changes during a local read', () => {
    const current = {};
    expect(statusForProfile(ready, current, current, 'replacement-record')).toEqual({ kind: 'loading' });
    expect(statusForProfile({ kind: 'failed', reason: 'local-status-unavailable' }, current, current, 'replacement-record')).toEqual({ kind: 'failed', reason: 'local-status-unavailable' });
  });
});

describe('server text and named queue waits', () => {
  it('makes hidden controls visible while leaving markup as ordinary text for Svelte escaping', () => {
    expect(serverText('<img src=x onerror=alert(1)>')).toBe('<img src=x onerror=alert(1)>');
    expect(serverText('wss://relay.example/\n\u202ehost\u2069')).toBe('wss://relay.example/\\u000a\\u202ehost\\u2069');
    expect(serverText('wss://relay.example//vault/?z=2&a=1')).toBe('wss://relay.example//vault/?z=2&a=1');
  });
  it('names the unsupported, authorization and media-policy blockers without claiming publication or retained payload', () => {
    expect(queueBlockerMessage('unsupported-mode')).toBe('sync.panel.unsupportedQueue');
    expect(queueBlockerMessage('root-delivery')).toBe('sync.panel.rootDeliveryWait');
    expect(queueBlockerMessage('not-authorized')).toBe('sync.panel.notAuthorized');
    expect(queueBlockerMessage('public-media-consent')).toBe('sync.panel.mediaConsentWait');
    expect(queueBlockerMessage('media-delivery')).toBe('sync.panel.mediaDeliveryWait');
  });
});

describe('sync panel network status', () => {
  const at = (value: Partial<typeof SYNC_TRANSPORT_OFF>) => ({ ...SYNC_TRANSPORT_OFF, ...value });
  it('says busy only when another tab or profile holds the lock, and never for local or lane work', () => {
    expect(networkMessage(at({ network: 'busy' }), false)).toBe('sync.panel.deviceBusy');
    expect(networkMessage(at({ network: 'running', ingress: 'running', media: 'running' }), false)).toBe('sync.panel.running');
    expect(networkMessage(at({ network: 'waiting' }), false)).toBe('sync.panel.waitingRetirement');
    expect(networkMessage(at({ network: 'held' }), false)).toBe('sync.panel.cleanupHeld');
    expect(networkMessage(at({ network: 'off', publish: 'stopped' }), false)).toBe('sync.panel.stopped');
    expect(networkMessage(at({}), true)).toBe('sync.panel.readOnlyTab');
  });
  it('reports lanes where they matter', () => {
    expect(laneMessages(at({ network: 'running', publish: 'stopped', ingress: 'running', media: 'queued' }))).toEqual(['sync.panel.stopped', 'sync.panel.receiving', 'sync.panel.mediaQueued']);
    expect(laneMessages(at({ network: 'running', publish: 'on' }))).toEqual([]);
    // Spec 05 §5: a family record too large to publish is said, not retried on the wire.
    expect(laneMessages(at({ network: 'running', publish: 'on', wrapBlocker: 'record-too-large' }))).toEqual(['sync.panel.recordTooLarge']);
    expect(laneMessages(at({ network: 'running', publish: 'on', keysWaiting: 'catching-up' }))).toEqual(['sync.panel.keysWaiting']);
    expect(laneMessages(at({ network: 'off', keysWaiting: 'cannot-send' }))).toEqual(['sync.panel.keysWaitingCannotSend']);
    expect(laneMessages(at({ network: 'off', keysWaiting: 'too-large', keysRefused: 'too-large' }))).toEqual(['sync.panel.keysTooLargeToSend', 'sync.panel.keysTooLargeToTake']);
    expect(laneMessages(at({ network: 'off', keysRefused: 'too-large-removed' }))).toEqual(['sync.panel.keysTooLargeToTake', 'sync.panel.keysTooLargeRemoved']);
    expect(laneMessages(at({ network: 'running', publish: 'on', ownKeysWait: true }))).toEqual(['sync.panel.ownKeysWait']);
    // Nothing is being read while the network is down.
    expect(laneMessages(at({ network: 'waiting', publish: 'on', ownKeysWait: true }))).toEqual([]);
    expect(laneMessages(at({ network: 'running', publish: 'on', identityRefused: true }))).toEqual(['sync.panel.identityAuthRequired']);
    // Spec 04 §5: a tier with more epochs than a device takes.
    expect(laneMessages(at({ network: 'running', publish: 'on', keysLeftOut: true }))).toEqual(['sync.panel.keysLeftOut']);
  });
});

describe('keys still to come or to go (04 §5)', () => {
  it('stand while another device\'s are held back or refused here, or this device\'s own wait', () => {
    expect([{}, { keysHeld: [] }, { keysHeld: ['a'] }, { keysRefused: 'too-large' as const }, { ownKeysWait: true as const }, { keysWaiting: 'catching-up' as const }].map((value) => keysAreOpen({ ...SYNC_TRANSPORT_OFF, ...value }))).toEqual([false, false, true, true, true, false]);
  });
});

describe('spec 05 §6 live relay states and a failed pool', () => {
  it('words every relay state and a recoverable pool failure', () => {
    expect((['connected', 'waiting', 'refused', 'unreachable'] as const).map(relayStateMessage)).toEqual(['sync.panel.relayConnected', 'sync.panel.relayWaiting', 'sync.panel.relayRefused', 'sync.panel.relayUnreachable']);
    const transport = { network: 'held' as const, publish: 'on' as const, live: 'off' as const, ingress: 'idle' as const, media: 'idle' as const, lastSyncAtSec: null, poolFailed: true, poolKeepsFailing: false, relays: [], lastCatchUpAtSec: null, checks: [], wrapBlocker: null, keysWaiting: null, keysRefused: null, identityRefused: false, inbox: null };
    expect(networkMessage(transport, false)).toBe('sync.panel.poolFailed');
    expect(networkMessage({ ...transport, poolFailed: false }, false)).toBe('sync.panel.cleanupHeld');
    expect(networkMessage({ ...transport, poolKeepsFailing: true }, false)).toBe('sync.panel.poolKeepsFailing');
  });
});

describe('relay names and reasons for refused key deliveries', () => {
  it('shows the configured host only, never a path, query, credentials or fragment', () => {
    expect(relayHost('wss://relay.example.org')).toBe('relay.example.org');
    expect(relayHost('wss://relay.example.org/vault/?token=secret#x')).toBe('relay.example.org');
    expect(relayHost('wss://user:pw@relay.example.org:8443/x')).toBe('relay.example.org:8443');
    expect(relayHost('wss://relay.example.org:443/')).toBe('relay.example.org');
    expect(relayHost('not a url')).toBeNull();
    expect(relayHost('')).toBeNull();
  });
  it('maps the machine-readable prefixes to plain English and keeps the rest as received', () => {
    expect(keyRefusalReason('blocked: not on the list')).toEqual({ phrase: 'sync.panel.keyRefusalBlocked', text: 'not on the list' });
    expect(keyRefusalReason('rate-limited: slow down')).toEqual({ phrase: 'sync.panel.keyRefusalRateLimited', text: 'slow down' });
    expect(keyRefusalReason('invalid:')).toEqual({ phrase: 'sync.panel.keyRefusalInvalid', text: '' });
    expect(keyRefusalReason('pow: 28 bits needed').phrase).toBe('sync.panel.keyRefusalPow');
    expect(keyRefusalReason('restricted: members only').phrase).toBe('sync.panel.keyRefusalRestricted');
    expect(keyRefusalReason('auth-required: sign in').phrase).toBe('sync.panel.keyRefusalAuthRequired');
    expect(keyRefusalReason('duplicate: have it').phrase).toBe('sync.panel.keyRefusalDuplicate');
    expect(keyRefusalReason('error: boom').phrase).toBe('sync.panel.keyRefusalError');
    expect(keyRefusalReason('custom-thing: kept')).toEqual({ phrase: null, text: 'custom-thing: kept' });
    expect(keyRefusalReason('no prefix at all')).toEqual({ phrase: null, text: 'no prefix at all' });
    expect(keyRefusalReason(null)).toEqual({ phrase: null, text: '' });
    expect(keyRefusalReason('   ')).toEqual({ phrase: null, text: '' });
  });
  it('treats a prefix that is an Object property name as no known prefix, shown as received', () => {
    for (const note of ['constructor: x', 'toString: x', '__proto__: x', 'hasOwnProperty: x', 'valueOf: x', 'Constructor: x']) {
      expect(keyRefusalReason(note)).toEqual({ phrase: null, text: note });
    }
    expect(keyRefusalReason('mute: quiet').phrase).toBe('sync.panel.keyRefusalMute');
  });
  it('trims the reason to 120 characters, shows hidden controls and leaves markup as ordinary text', () => {
    const long = keyRefusalReason('blocked: ' + 'y'.repeat(500));
    expect(long.phrase).toBe('sync.panel.keyRefusalBlocked');
    expect(long.text.length + 'blocked: '.length).toBeLessThanOrEqual(120);
    expect(long.text.endsWith('…')).toBe(true);
    expect(keyRefusalReason('x'.repeat(500)).text).toHaveLength(120);
    expect(keyRefusalReason('<b>hi</b> \u202e').text).toBe('<b>hi</b> \\u202e');
  });
});
