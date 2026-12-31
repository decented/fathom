import { memoryStore, newDeviceKey } from '../../src/lib/core';
import { OpeningScope } from '../../src/lib/core/opening';
import { proveChildDeviceSetup } from '../../src/lib/core/sync/child-device-setup';
import { buildDeviceSetupHello } from '../../src/lib/core/sync/device-setup-message';
import { parseChildDeviceSetupQr } from '../../src/lib/core/sync/device-setup-qr';
import { installChildDevice } from '../../src/lib/app/child-device-setup';
import { createRuntime } from '../../src/lib/app/runtime';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { familyWorld } from '../fakes/family-world';
import type { Family, Phone } from './family-on-relay';

/** A phone of the child's, set up by camera from the guardian's phone `by`, open on the family's relay. The managing parent's yes is still to come. */
export async function childsPhone(cleanup: (() => unknown)[], f: Pick<Family, 'w' | 'relay' | 'errors'>, by: Phone, child: string, seed: string): Promise<Phone> {
  const core = by.session.fathom(), there = familyWorld({ seed, clock: f.w.clock, outboxEndpoints: browserEndpointCodec }), scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const issued = await core.issueChildDeviceSetup({ child }); if (!issued.ok) throw new Error(`code: ${issued.reason}`);
  const qr = parseChildDeviceSetupQr(issued.qr), key = newDeviceKey(there.rng), hello = buildDeviceSetupHello({ device: key, recipient: qr.device, code: qr.code, rng: there.rng, clock: f.w.clock, scope, check: () => {} }).wire;
  const seen = await core.acceptChildDeviceSetupHello(issued.ceremony, hello); if (seen.kind !== 'candidate') throw new Error(`words: ${JSON.stringify(seen)}`);
  const bound = await core.confirmChildDeviceSetup(issued.ceremony); if (bound.kind !== 'bound') throw new Error(`yes: ${bound.reason}`);
  const packet = await core.childDeviceSetupPacket(issued.ceremony); if (packet.kind !== 'packet') throw new Error(`packet: ${packet.reason}`);
  core.closeChildDeviceSetup(issued.ceremony);
  const got = await installChildDevice({ db: there.db, rng: there.rng, clock: f.w.clock, locks: there.locks, keyStoreFor: there.keyStoreFor, deleteStore: async () => { throw new Error('nothing is replaced here'); },
    openStore: async (device) => { if (!there.stores.has(device)) there.stores.set(device, memoryStore()); return there.stores.get(device)!; } }, { qr, device: key, proof: proveChildDeviceSetup({ qr, device: key, wires: packet.wires, scope }) });
  if (!got.ok) throw new Error(got.reason);
  const runtime = createRuntime({ ...there.tab().ports, loadOutboxTransport: async () => f.relay.transport() as never, onError: (e) => void f.errors.push(`child's: ${String(e)}`) }); cleanup.push(() => runtime.closeProfile());
  const session = await there.open(runtime, got.profile); session.subscribeSyncStatus(() => undefined);
  return { session, row: got.profile, key } as unknown as Phone;
}
