import { afterEach, describe, expect, it } from 'vitest';
import { fakeClock } from '../../../test/fake-signer/clock';
import { signDeterministic } from '../../../test/deterministic-sign';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { createWrapPublisher } from './wrap-publisher';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { buildBatchTemplate, parseBatch } from '../core/batches/batch';
import { fromHex, toHex, utf8 } from '../core/bytes';
import type { VerifiedEvent } from '../core/events/event';
import { newDeviceKey, readFactTags } from '../core/events/fact-event';
import { sealFact } from '../core/events/seal';
import { wireJson } from '../core/events/wire';
import { deviceItemId } from '../core/facts/fields';
import { epochIndexName, epochKeyName, rootKeyName } from '../core/keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../core/keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../core/ports';
import { openFathom, type Fathom } from '../core/session';
import { memoryStore } from '../core/store/memory';
import { META, type EventRow, type Store } from '../core/store/store';
import type { SessionOutbox } from '../core/sync/outbox-session';

const NOW = 1800000000, cores: Fathom[] = [], stores: Store[] = [];
afterEach(async () => { for (const core of cores.splice(0)) await core.close(); for (const store of stores.splice(0)) await store.close(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
const hex = (rng: ReturnType<typeof insecureSeededRng>, size: number) => toHex(rng.bytes(size));

describe('after a real later version converges, what is staged and sent leaves out the device it cut (02 §3, 04 §6)', () => {
  it('Gran, a third adult the version adds, gets a new epoch delivery; Dad, whom it drops, gets nothing new, and the wrap staged for him in the window is not sent', async () => {
    const s = scenario(); s.standardFamily();
    const seed = insecureSeededRng('listed-stage'), gran = newDeviceKey(insecureSeededRng('listed-stage-gran')), granDevice = newDeviceKey(insecureSeededRng('listed-stage-gran-device'));
    const granVault = { owner: gran.pubkey, vaultId: hex(seed, 16), root: hex(seed, 32), tiers: { private: hex(seed, 16), family: hex(seed, 16) } };
    const v2 = JSON.parse(s.fx.recordEvent.content), mum = s.fx.vaults.mum, dad = s.fx.vaults.dad, dadPerson = s.fx.people.dad.pubkey;
    const granEntry = { pubkey: gran.pubkey, vault_id: granVault.vaultId, root_fp: rootFingerprint(granVault.root), root_n: 1, tiers: granVault.tiers }, granMember = { pubkey: gran.pubkey, name: 'Gran', colour: 'purple' };
    // Her first device binds itself, so version 3 doesn't list it yet (02 §2); hers, version 4, does.
    const devices = v2.devices as Record<string, string[]>;
    const v3 = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...v2, version: 3, handover_to: gran.pubkey, guardians: [...v2.guardians, granMember], vaults: [...v2.vaults, granEntry], devices }) });
    const rest = { ...Object.fromEntries(Object.entries(devices).filter(([person]) => person !== dadPerson)), [gran.pubkey]: [granDevice.pubkey] };
    const v4 = signDeterministic({ kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...v2, version: 4, managing: gran.pubkey,
      guardians: [...v2.guardians.filter((member: { pubkey: string }) => member.pubkey !== dadPerson), granMember],
      vaults: [...v2.vaults.filter((vault: { pubkey: string }) => vault.pubkey !== dadPerson), granEntry], devices: rest }) }, gran.secretKey);
    s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: { vault: mum.vaultId, roots: {}, tiers: { [mum.tiers.family!]: { name: 'family', epochs: [{ id: epochId(1, mum.root), root_fp: rootFingerprint(mum.root) }] } } } });
    const carrier = (record: VerifiedEvent, by: Parameters<typeof s.fact>[0]) => s.fact(by, 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record } });
    carrier(v4, 'mumPhone');

    const keys = memoryKeyStore(), store = memoryStore(); stores.push(store);
    await keys.put(rootKeyName(mum.vaultId, rootFingerprint(mum.root)), fromHex(mum.root, 32));
    for (const vault of [dad, granVault]) {
      const epoch = epochId(1, vault.root), key = tierKey(vault.root, epoch, vault.tiers.family!);
      await keys.put(epochKeyName(vault.tiers.family!, epoch), key); key.fill(0);
      await keys.put(epochIndexName(vault.tiers.family!), utf8(JSON.stringify([epoch])));
    }
    await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: mum.owner, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
    const f = await openFathom({ store, keyStore: keys, locks: inProcessLocks(), device: s.fx.devices.mumPhone, person: mum.owner, signer: null, rng: insecureSeededRng('listed-stage-fanout'), clock: fixedClock(NOW),
      outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(f);
    const head = () => f.snapshot()!.ledger.record.eventId, wraps = async () => (await store.events()).filter(value => value.kind === 1059).map(value => ({ id: value.id, to: (JSON.parse(value.wire) as VerifiedEvent).tags[0]![1]! }));

    // The window: v4 is stored, v3 isn't. A wrap to Dad is staged, which is the accepted risk.
    expect(f.snapshot()!.ledger.record.version).toBe(2);
    expect(await f.ensureFamilyEpochFanout({ expectedRecord: head() })).toMatchObject({ kind: 'committed' });
    const staged = (await wraps()).filter(value => value.to === s.fx.devices.dadPhone.pubkey); expect(staged).toHaveLength(1);

    // v3 arrives, and with it Gran's device, self-bound and batched.
    const sealRng = insecureSeededRng('listed-stage-seal'), epoch = epochId(1, granVault.root);
    const sealedAsGran = (content: Record<string, unknown>, counter: number) => {
      const key = tierKey(granVault.root, epoch, granVault.tiers.family), sealed = sealFact({ key: granDevice, tierId: granVault.tiers.family, epochId: epoch, tierKey: key, content: { v: 1, ...content } as never, counter, createdAt: NOW, rng: sealRng });
      key.fill(0); return signDeterministic({ kind: sealed.kind, created_at: sealed.created_at, tags: sealed.tags, content: sealed.content }, granDevice.secretKey);
    };
    const binding = sealedAsGran({ type: 'device', item: deviceItemId(granDevice.pubkey), op: 'create', l: '5000', set: { device: granDevice.pubkey, label: 'Device', platform: 'web', record_version: 3 } }, 1);
    const template = buildBatchTemplate({ device: granDevice.pubkey, n: 1, prev: null, range: [1, 1], factIds: [binding.id], saltHex: '6b'.repeat(16), createdAt: NOW }), batch = signDeterministic(template, gran.secretKey);
    expect(parseBatch(batch)).not.toBeNull();
    const batchFact = sealedAsGran({ type: 'batch', item: batch.id.slice(0, 32), op: 'create', l: '5001', set: { batch } }, 2);
    await f.receive([carrier(v3, 'mumPhone'), binding, batchFact]);
    expect(f.snapshot()!.records.map(record => record.version)).toEqual([1, 2, 3, 4]);
    expect(f.snapshot()!.ledger.status.get(binding.id), 'her binding').toEqual({ kind: 'accepted' });
    expect(f.snapshot()!.ledger.devices.get(granDevice.pubkey)?.person).toBe(gran.pubkey);

    // A new epoch delivery, staged by the fan-out, goes to Gran and leaves Dad out.
    const before = await wraps();
    const stage = await f.ensureFamilyEpochFanout({ expectedRecord: head() });
    expect(stage).toMatchObject({ kind: 'committed' });
    const added = (await wraps()).filter(value => !before.some(prior => prior.id === value.id));
    expect(added.map(value => value.to)).toContain(granDevice.pubkey);
    expect(added.map(value => value.to)).not.toContain(s.fx.devices.dadPhone.pubkey);
    const port = f.outbox() as SessionOutbox, endpoint = (await port.read()).configuration.relays[0]!.id;
    expect(await port.inspectEpochPublication({ expectedRecord: head(), wrapId: staged[0]!.id, endpoint })).toEqual({ kind: 'refused', reason: 'superseded' });

    // The publisher, driven: Gran's delivery goes out, Dad's doesn't.
    const clock = fakeClock(NOW * 1000), sent: string[] = [], errors: unknown[] = [];
    const publisher = createWrapPublisher({ core: f, live: () => true, clock, timers: clock, startDelayMs: 0, onError: error => { errors.push(error); },
      transport: { beginFactPublication: (input) => { if (input.payload.kind === 'event') sent.push(input.payload.eventId); return { result: Promise.resolve({ kind: 'accepted' as const }) as never, settled: Promise.resolve() }; } } });
    publisher.trigger(); await publisher.settled();
    for (let round = 0; round < 40 && !sent.length; round++) { await new Promise(resolve => setTimeout(resolve, 5)); await publisher.settled(); }
    publisher.stop();
    const to = new Map((await wraps()).map(value => [value.id, value.to]));
    const delivered = sent.map(id => to.get(id));
    expect(delivered).toContain(granDevice.pubkey);
    expect(delivered).not.toContain(s.fx.devices.dadPhone.pubkey);
    expect(sent).not.toContain(staged[0]!.id);
    expect(errors).toEqual([]);
  });
});
