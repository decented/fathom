import * as nip44 from 'nostr-tools/nip44';
import { afterEach, describe, expect, it } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex, toHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { rootKeyName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow, type Store } from '../store/store';

const NOW = 1800000000, cores: Fathom[] = [], stores: Store[] = [];
afterEach(async () => { for (const core of cores.splice(0)) await core.close(); for (const store of stores.splice(0)) await store.close(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });

describe('an unlisted handover target counts as listed (02 §3)', () => {
  it('its next version, every predecessor held, holds a delivery from a sender that version cut', async () => {
    const s = scenario(); s.standardFamily();
    const gran = newDeviceKey(insecureSeededRng('handover-next-gran')), carrierKey = newDeviceKey(insecureSeededRng('handover-next-device'));
    const v2 = JSON.parse(s.fx.recordEvent.content), mum = s.fx.people.mum.pubkey;
    // v3 hands over to Gran, whom it does not list yet; v4, signed by her, leaves Mum out.
    const v3 = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...v2, version: 3, handover_to: gran.pubkey }) });
    const rest = Object.fromEntries(Object.entries(v2.devices as Record<string, string[]>).filter(([person]) => person !== mum));
    const v4 = signDeterministic({ kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...v2, version: 4, managing: gran.pubkey, guardians: [...v2.guardians.filter((member: { pubkey: string }) => member.pubkey !== mum), { pubkey: gran.pubkey, name: 'Gran', colour: 'purple' }], vaults: v2.vaults.filter((vault: { pubkey: string }) => vault.pubkey !== mum), devices: rest }) }, gran.secretKey);
    s.fact(carrierKey, 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record: v4 } });
    const keys = memoryKeyStore(), dad = s.fx.vaults.dad, store = memoryStore(); stores.push(store);
    await keys.put(rootKeyName(dad.vaultId, rootFingerprint(dad.root)), fromHex(dad.root, 32));
    await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: mum, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify([...s.fx.recordEvents, v3].map(wireJson)) }) });
    const f = await openFathom({ store, keyStore: keys, device: s.fx.devices.dadPhone, person: s.fx.people.dad.pubkey, signer: null, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('handover-next'),
      outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(f);
    expect(f.snapshot()!.records.map(record => record.version)).toEqual([1, 2, 3]);
    const source = s.fx.devices.mumPhone, target = s.fx.devices.dadPhone, v = s.fx.vaults.mum, tier = v.tiers.family!, epoch = epochId(1, v.root), rng = insecureSeededRng('handover-next-envelope'), ephemeral = newDeviceKey(rng);
    const binding = f.snapshot()!.ledger.devices.get(target.pubkey)!.bindingFactId, key = nip44.getConversationKey(source.secretKey, target.pubkey), outerKey = nip44.getConversationKey(ephemeral.secretKey, target.pubkey);
    const bytes = tierKey(v.root, epoch, tier), epochs = { [epoch]: toHex(bytes) }; bytes.fill(0);
    const inner = signDeterministic({ kind: 4462, created_at: NOW, tags: [['p', target.pubkey], ['e', binding]], content: nip44.encrypt(JSON.stringify({ v: 1, type: 'epochs', vault: v.vaultId, tiers: { [tier]: epochs } }), key, rng.bytes(32)) }, source.secretKey);
    const seal = signDeterministic({ kind: 13, created_at: NOW, tags: [], content: nip44.encrypt(wireJson(inner), key, rng.bytes(32)) }, source.secretKey);
    const wire = wireJson(signDeterministic({ kind: 1059, created_at: NOW, tags: [['p', target.pubkey]], content: nip44.encrypt(wireJson(seal), outerKey, rng.bytes(32)) }, ephemeral.secretKey));
    expect(await f.acceptDeviceEpochEnvelope(wire, { expectedRecord: f.snapshot()!.ledger.record.eventId })).toEqual({ kind: 'held', reason: 'missing-record' });
  });
});
