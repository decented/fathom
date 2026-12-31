import { describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { verifySignedEvent } from '../events/event';
import { parseWire } from '../events/wire';
import { rebuild } from '../pipeline/rebuild';
import { createDeviceAuth } from './device-auth';

const loading = vi.hoisted(() => {
  let release!: () => void, entered!: () => void;
  const ready = new Promise<void>(done => { entered = done; }), gate = new Promise<void>(done => { release = done; });
  return { ready, gate, release, entered };
});
vi.mock('./device-auth-sign', async importOriginal => { loading.entered(); await loading.gate; return importOriginal<typeof import('./device-auth-sign')>(); });

it('captures actual AUTH jobs before held module loading and preserves cancellation, close, writer and configuration authority', async () => {
  const s = scenario(); s.standardFamily();
  const snapshot = (await rebuild({ removals: [], events: s.events, seedRecords: s.fx.recordEvents, anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId,
    keys: async () => ({ keyFor: s.fx.keyFor, tierIndex: s.fx.tierIndex }), caches: { verify: new Set(), open: new Map() } }))!;
  const endpoint = 'wss://relay.example';
  const jobs = ['capture', 'abort', 'close', 'writer', 'revision'].map(action => {
    let open = true, writable = true, revision = 'original';
    const lockCalls = vi.fn();
    const locked = async <T>(fn: () => Promise<T>): Promise<T> => { lockCalls(); return fn(); };
    const auth = createDeviceAuth({ device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, open: () => open, writable: () => writable, snapshot: () => snapshot,
      configuration: () => ({ mode: 2, revision, relays: [{ id: endpoint, url: endpoint, aliases: [endpoint] }], media: [], invalid: [] }), nowSec: () => 1800000000, locked });
    const controller = new AbortController(), request = { endpoint, challenge: 'captured before lazy IO' }, pending = auth(request, controller.signal);
    return { action, locked: lockCalls, pending, mutate() {
      if (action === 'capture') { request.endpoint = 'wss://other.example'; request.challenge = 'changed'; }
      if (action === 'abort') controller.abort();
      if (action === 'close') open = false;
      if (action === 'writer') writable = false;
      if (action === 'revision') revision = 'different';
    } };
  });
  await loading.ready;
  for (const job of jobs) { job.mutate(); expect(job.locked).not.toHaveBeenCalled(); }
  loading.release();
  for (const job of jobs) {
    const result = await job.pending;
    if (job.action === 'capture') {
      expect(result.kind).toBe('signed');
      if (result.kind !== 'signed') throw Error('actual device signature required');
      expect(verifySignedEvent(parseWire(result.eventWire))).toMatchObject({ pubkey: s.fx.devices.mumPhone.pubkey, kind: 22242,
        tags: [['relay', endpoint], ['challenge', 'captured before lazy IO']] });
    } else expect(result).toEqual({ kind: 'unavailable', reason: { abort: 'cancelled', close: 'closed', writer: 'not-writer', revision: 'unconfigured-relay' }[job.action] });
  }
});
