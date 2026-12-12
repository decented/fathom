import { expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { createDeviceAuth } from './device-auth';

const loading = vi.hoisted(() => {
  let release!: () => void, entered!: () => void;
  return { gate: new Promise<void>(done => { release = done; }), ready: new Promise<void>(done => { entered = done; }),
    release: () => release(), entered: () => entered() };
});
vi.mock('./device-auth-sign', async () => { loading.entered(); await loading.gate; throw Error('module unavailable'); });

it('returns fixed AUTH unavailability without entering the writer when actual lazy initialization fails', async () => {
  const s = scenario(), endpoint = 'wss://relay.example', lockCalls = vi.fn(), snapshot = vi.fn(() => null);
  const locked = async <T>(fn: () => Promise<T>): Promise<T> => { lockCalls(); return fn(); };
  const auth = createDeviceAuth({ device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, open: () => true, writable: () => true, snapshot,
    configuration: () => ({ mode: 2, revision: 'original', relays: [{ id: endpoint, url: endpoint, aliases: [endpoint] }], media: [], invalid: [] }), nowSec: () => 1800000000, locked });
  const pending = auth({ endpoint, challenge: 'actual module failure' }, new AbortController().signal);
  await loading.ready; expect(lockCalls).not.toHaveBeenCalled(); loading.release();
  expect(await pending).toEqual({ kind: 'unavailable', reason: 'signing-failed' });
  expect(lockCalls).not.toHaveBeenCalled(); expect(snapshot).not.toHaveBeenCalled();
});
