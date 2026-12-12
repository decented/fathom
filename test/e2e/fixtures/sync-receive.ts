import { fromHex } from '../../../src/lib/core/bytes';
import { readFactTags } from '../../../src/lib/core/events/fact-event';
import { wireJson } from '../../../src/lib/core/events/wire';
import { rootKeyName, storeEpochKey } from '../../../src/lib/core/keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../../../src/lib/core/keys/vault';
import { itemKey } from '../../../src/lib/core/model/model';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../../../src/lib/core/ports';
import { openFathom, type Fathom } from '../../../src/lib/core/session';
import { memoryStore } from '../../../src/lib/core/store/memory';
import { META, type EventRow } from '../../../src/lib/core/store/store';
import type { AttemptOutcome } from '../../../src/lib/core/sync/outbox';
import type { OpenFiniteFactReceiveOptions } from '../../../src/lib/core/sync/finite-receive-types';
import { browserEndpointCodec } from '../../../src/lib/platform/browser/sync-endpoint';
import { scenario } from '../../fixtures/scenario';
import { sealedMeta } from '../../sealed-meta';

/** Both actual cores, prepared tokens and receive capabilities remain Node-side. */
export async function createReceiveCoreFixture(endpoint: string) {
  const s = scenario(); s.standardFamily();
  const nowSeconds = (): number => Math.floor(Date.now() / 1000);
  const records = [...s.fx.recordEvents];
  records.push(s.fx.signAs('mum', { kind: 4464, created_at: nowSeconds(), tags: [], content: JSON.stringify({
    ...JSON.parse(records[1]!.content) as object, version: 3, storage: { mode: 2, relays: [endpoint], media: [] },
  }) }));
  const opened: Fathom[] = [];
  async function core(person: 'mum' | 'dad') {
    const store = memoryStore(), keyStore = memoryKeyStore();
    const device = person === 'mum' ? s.fx.devices.mumPhone : s.fx.devices.dadPhone;
    for (const owner of [person, 'sam', 'ada'] as const) {
      const vault = s.fx.vaults[owner];
      await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
    }
    // The other adult shares a family epoch, never their private root.
    const other = s.fx.vaults[person === 'mum' ? 'dad' : 'mum'];
    const tier = other.tiers.family!;
    const epoch = epochId(1, other.root), key = tierKey(other.root, epoch, tier);
    try { await storeEpochKey(keyStore, tier, epoch, key); } finally { key.fill(0); }
    const rows: EventRow[] = s.events.map((event) => {
      const tags = readFactTags(event);
      return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null,
        c: tags?.counter ?? null, authored: event.pubkey === device.pubkey, storedAt: nowSeconds() };
    });
    await store.commit({ events: { put: rows }, meta: await sealedMeta(keyStore, {
      [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)),
    }) });
    const f = await openFathom({ store, keyStore, locks: inProcessLocks(), clock: { nowSeconds },
      rng: insecureSeededRng('browser-receive-' + person), device, person: s.fx.people[person].pubkey,
      signer: null, outboxEndpoints: browserEndpointCodec });
    opened.push(f);
    return { f, store, device };
  }
  try {
    const source = await core('mum'), receiver = await core('dad');
    const person = s.fx.people.mum.pubkey;
    const item = 'ed'.repeat(16), text = 'A family entry received through the local relay';
    const saved = await source.f.save({ vaultOwner: person, tierName: 'family', content: { type: 'entry', item, op: 'create', set: {
      date: new Date().toISOString().slice(0, 10), mode: 'write', text,
    } } });
    if (!saved.ok) throw new Error('Fixture source save failed');
    const other = await source.f.save({ vaultOwner: person, tierName: 'family', content: { type: 'entry', item: 'ec'.repeat(16), op: 'create', set: {
      date: new Date().toISOString().slice(0, 10), mode: 'write', text: 'A different same-scope fact',
    } } });
    if (!other.ok) throw new Error('Fixture other source save failed');
    const outbox = source.f.outbox(), inventory = await outbox.read(), ref = saved.event.id;
    const prepared = await outbox.prepare({ key: { type: 'event', ref }, endpoint,
      order: { type: 'event', ref, endpoint, createdAt: nowSeconds() } }, inventory.configuration.revision);
    if (prepared.kind !== 'ready' || prepared.attempt.payload.kind !== 'event') throw new Error('Fixture source preparation failed');
    const token = prepared.attempt.token;
    type OpenResult = Awaited<ReturnType<Fathom['openFiniteFactReceive']>>;
    type Operation = Extract<OpenResult, { kind: 'ready' }>['operation'];
    let operation: Operation | undefined;
    const receiverBefore = { counter: await receiver.store.meta(META.counter), queue: await receiver.store.outbox() };
    return {
      endpoint, eventId: ref, eventWire: prepared.attempt.payload.wire,
      eventCreatedAt: saved.event.created_at, otherEventId: other.event.id, otherEventWire: wireJson(other.event),
      sourceDevice: source.device.pubkey, receiverDevice: receiver.device.pubkey,
      sourceAuthenticate: (input: { endpoint: string; challenge: string }) => source.f.authenticateRelay(input, new AbortController().signal),
      receiverAuthenticate: (input: { endpoint: string; challenge: string }) => operation
        ? receiver.f.authenticateRelay(input, operation.signal) : Promise.resolve({ kind: 'unavailable' as const, reason: 'closed' as const }),
      completePublication: (outcome: AttemptOutcome) => outbox.complete(token, outcome),
      async beginReceive(options: OpenFiniteFactReceiveOptions = {}) {
        operation?.cancel();
        const result = await receiver.f.openFiniteFactReceive(options);
        if (result.kind !== 'ready') throw new Error('Fixture receive preparation failed');
        operation = result.operation;
        return operation.query;
      },
      async ingest(wire: string) {
        if (!operation) throw new Error('Fixture receive is not prepared');
        return operation.ingest(wire);
      },
      cancelReceive() { operation?.cancel(); },
      async evidence() {
        const row = (await receiver.store.events()).find((event) => event.id === ref);
        const state = receiver.f.snapshot()?.model.items.get(itemKey(person, item, 'entry'))?.result.state;
        const sourceState = source.f.snapshot()?.model.items.get(itemKey(person, item, 'entry'))?.result.state;
        const receiverAfter = { counter: await receiver.store.meta(META.counter), queue: await receiver.store.outbox() };
        return { storedWire: row?.wire ?? null, receiverText: state?.fields.text ?? null,
          otherStored: (await receiver.store.events()).some(event => event.id === other.event.id) || (await receiver.store.parked()).some(event => event.id === other.event.id),
          sourceText: sourceState?.fields.text ?? null, expectedText: text, receiverUnchanged: JSON.stringify(receiverBefore) === JSON.stringify(receiverAfter),
          sourceReceipt: (await source.store.outbox()).find((entry) => entry.type === 'event' && entry.ref === ref)?.relays[endpoint]?.state ?? null,
          receiverAuthored: row?.authored ?? null, receiverParked: (await receiver.store.parked()).some((entry) => entry.id === ref),
          receiverHasSourcePrivateKey: receiver.f.canReadEpoch(s.fx.vaults.mum.tiers.private!, epochId(1, s.fx.vaults.mum.root)) };
      },
      async close() { operation?.cancel(); await Promise.all(opened.map((f) => f.close())); },
    };
  } catch (error) { await Promise.all(opened.map((f) => f.close())); throw error; }
}
