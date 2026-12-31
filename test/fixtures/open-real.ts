import { fromHex, inProcessLocks, memoryKeyStore, memoryStore, META, openFathom, readFactTags, rootFingerprint, rootKeyName, type VerifiedEvent, wireJson } from '../../src/lib/core';
import type { DeviceKey } from '../../src/lib/core/events/fact-event';
import { type Clock, fixedClock, insecureSeededRng } from '../../src/lib/core/ports';
import { sealedMeta } from '../sealed-meta';
import type { scenario } from './scenario';

/** A real session over the fixture family's facts, as Mum's phone (or another device of Mum's the scenario has bound): the app's own save path. */
export async function openMumPhone(s: ReturnType<typeof scenario>, clockSec: number | Clock, device: DeviceKey = s.fx.devices.mumPhone) {
  const store = memoryStore(), keyStore = memoryKeyStore(), mumDev = device.pubkey;
  for (const v of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  const row = (ev: VerifiedEvent) => {
    const tags = readFactTags(ev)!;
    return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: tags.tierId, c: tags.counter, authored: ev.pubkey === mumDev, storedAt: 0 };
  };
  const counters = s.events.filter((e) => e.pubkey === mumDev).map((e) => readFactTags(e)!.counter);
  await store.commit({
    events: { put: s.events.map(row) },
    meta: await sealedMeta(keyStore, {
      [META.anchor]: s.fx.people.mum.pubkey,
      [META.familyId]: s.fx.familyId,
      [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)),
      [META.counter]: String(Math.max(0, ...counters)),
    }),
  });
  return openFathom({ store, keyStore, locks: inProcessLocks(), clock: typeof clockSec === 'number' ? fixedClock(clockSec) : clockSec, rng: insecureSeededRng(device === s.fx.devices.mumPhone ? 'open-real' : 'open-real-' + mumDev), device, person: s.fx.people.mum.pubkey, signer: null });
}
