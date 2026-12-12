import { beforeAll, describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { verifySignedEvent } from '../events/event';
import { parseWire } from '../events/wire';
import { rebuild, type Snapshot } from '../pipeline/rebuild';
import { createDeviceAuth } from './device-auth';
import type { OutboxConfiguration } from './outbox';

const ENDPOINT = 'wss://relay.example';
const s = scenario();
let snapshot: Snapshot;
beforeAll(async () => {
  s.standardFamily();
  snapshot = (await rebuild({ events: s.events, seedRecords: s.fx.recordEvents, anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId,
    keys: async () => ({ keyFor: s.fx.keyFor, tierIndex: s.fx.tierIndex }), caches: { verify: new Set(), open: new Map() } }))!;
});
function harness() {
  let open = true, writable = true, now = 1_800_000_000.9, current: Snapshot | null = snapshot;
  let configuration: OutboxConfiguration = { mode: 2, revision: 'record-1', invalid: [], relays: [{ id: ENDPOINT, url: ENDPOINT, aliases: [ENDPOINT] }], media: [] };
  let barrier: Promise<void> = Promise.resolve();
  const auth = createDeviceAuth({ device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, open: () => open, writable: () => writable,
    snapshot: () => current, configuration: () => configuration, nowSec: () => now, locked: async (fn) => { await barrier; return fn(); } });
  return { auth, setOpen: (v: boolean) => { open = v; }, setWritable: (v: boolean) => { writable = v; }, setNow: (v: number) => { now = v; },
    setSnapshot: (v: Snapshot | null) => { current = v; }, setConfig: (v: OutboxConfiguration) => { configuration = v; },
    block: () => { let release!: () => void; barrier = new Promise<void>((done) => { release = done; }); return release; }, configuration };
}
const input = () => ({ endpoint: ENDPOINT, challenge: 'exact opaque challenge \u0000 ✓' });

describe('device-only relay authentication', () => {
  it('signs only an ephemeral kind-22242 event with exact endpoint/challenge and the host clock', async () => {
    const h = harness(), result = await h.auth(input(), new AbortController().signal);
    expect(result.kind).toBe('signed');
    if (result.kind !== 'signed') throw new Error(result.reason);
    const event = verifySignedEvent(parseWire(result.eventWire));
    expect(event).toMatchObject({ id: result.eventId, pubkey: s.fx.devices.mumPhone.pubkey, kind: 22242, content: '', created_at: 1_800_000_000,
      tags: [['relay', ENDPOINT], ['challenge', input().challenge]] });
  });

  it('refuses absent/invalid configuration, aliases, unsupported modes and unrelated endpoints', async () => {
    const h = harness(), signal = new AbortController().signal;
    expect(await h.auth({ ...input(), endpoint: 'wss://other.example' }, signal)).toEqual({ kind: 'unavailable', reason: 'unconfigured-relay' });
    expect(await h.auth({ ...input(), endpoint: `${ENDPOINT}/` }, signal)).toEqual({ kind: 'unavailable', reason: 'unconfigured-relay' });
    for (const config of [{ ...h.configuration, mode: 1 as const }, { ...h.configuration, mode: 3 as const }, { ...h.configuration, relays: [] },
      { ...h.configuration, invalid: [{ role: 'relay' as const, raw: '', reason: 'invalid' }] }]) {
      h.setConfig(config);
      expect(await h.auth(input(), signal)).toEqual({ kind: 'unavailable', reason: 'unconfigured-relay' });
    }
  });

  it('answers an old relay demanding AUTH during the farewell (2 -> 1), device key only, and nothing else in mode 1', async () => {
    const h = harness(), signal = new AbortController().signal, OLD = 'wss://old.example';
    const old = { id: OLD, url: OLD, aliases: [OLD] };
    h.setConfig({ ...h.configuration, mode: 1, relays: [], previous: [old], transitions: [{ record: 'ab'.repeat(32), relays: [OLD] }], farewell: true });
    const result = await h.auth({ ...input(), endpoint: OLD }, signal);
    expect(result.kind).toBe('signed');
    if (result.kind === 'signed') expect(verifySignedEvent(parseWire(result.eventWire))).toMatchObject({ pubkey: s.fx.devices.mumPhone.pubkey, kind: 22242, tags: [['relay', OLD], ['challenge', input().challenge]] });
    expect(await h.auth({ ...input(), endpoint: 'wss://other.example' }, signal)).toEqual({ kind: 'unavailable', reason: 'unconfigured-relay' });
    h.setConfig({ ...h.configuration, mode: 1, relays: [], previous: [old] });
    expect(await h.auth({ ...input(), endpoint: OLD }, signal)).toEqual({ kind: 'unavailable', reason: 'unconfigured-relay' });
  });

  it('rechecks cancellation, close, writer and configuration after waiting for the writer lock', async () => {
    for (const change of ['cancel', 'close', 'writer', 'revision'] as const) {
      const h = harness(), release = h.block(), cancellation = new AbortController();
      const pending = h.auth(input(), cancellation.signal);
      if (change === 'cancel') cancellation.abort();
      else if (change === 'close') h.setOpen(false);
      else if (change === 'writer') h.setWritable(false);
      else h.setConfig({ ...h.configuration, revision: 'record-2' });
      release();
      expect(await pending).toEqual({ kind: 'unavailable', reason: { cancel: 'cancelled', close: 'closed', writer: 'not-writer', revision: 'unconfigured-relay' }[change] });
    }
  });

  it('captures input values before a queued caller mutates them', async () => {
    const h = harness(), release = h.block(), request = input();
    const pending = h.auth(request, new AbortController().signal);
    request.endpoint = 'wss://other.example'; request.challenge = 'changed'; release();
    const result = await pending;
    expect(result.kind).toBe('signed');
    if (result.kind === 'signed') expect(verifySignedEvent(parseWire(result.eventWire))?.tags).toEqual([['relay', ENDPOINT], ['challenge', input().challenge]]);
  });

  it('refuses unbound, removed, conflicted and wrong-person devices and missing family membership', async () => {
    const device = s.fx.devices.mumPhone.pubkey, binding = snapshot.ledger.devices.get(device)!;
    const variants = [null, { ...snapshot, ledger: { ...snapshot.ledger, devices: new Map() } },
      { ...snapshot, ledger: { ...snapshot.ledger, devices: new Map([[device, { ...binding, cut: '1' }]]) } },
      { ...snapshot, ledger: { ...snapshot.ledger, devices: new Map([[device, { ...binding, person: s.fx.people.dad.pubkey }]]) } },
      { ...snapshot, ledger: { ...snapshot.ledger, conflicts: new Set([device]) } },
      { ...snapshot, ledger: { ...snapshot.ledger, record: { ...snapshot.ledger.record, guardians: [], children: [] } } }];
    for (const value of variants) {
      const h = harness(); h.setSnapshot(value);
      expect(await h.auth(input(), new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'unbound-device' });
    }
  });

  it('bounds challenges and refuses invalid host time without accepting caller templates or timestamps', async () => {
    const h = harness(), signal = new AbortController().signal;
    expect((await h.auth({ endpoint: ENDPOINT, challenge: '' }, signal)).kind).toBe('signed');
    for (const challenge of ['x'.repeat(1025)]) expect(await h.auth({ endpoint: ENDPOINT, challenge }, signal)).toEqual({ kind: 'unavailable', reason: 'invalid-challenge' });
    for (const now of [NaN, Infinity, -1, Number.MAX_SAFE_INTEGER + 1]) {
      h.setNow(now);
      expect(await h.auth(input(), signal)).toEqual({ kind: 'unavailable', reason: 'invalid-clock' });
    }
    const controller = new AbortController(); controller.abort();
    expect(await h.auth(input(), controller.signal)).toEqual({ kind: 'unavailable', reason: 'cancelled' });
  });
});
