import { setImmediate } from 'node:timers/promises';
import { scenario } from './scenario';
import { sealedMeta } from '../sealed-meta';
import { fakeClock, fakeSigner } from '../fake-signer';
import { channelHub, fakeEnv, sessionKeys } from '../fakes/runtime-fakes';
import { fromHex, inProcessLocks, memoryKeyStore, memoryStore, META, readFactTags, rootFingerprint, rootKeyName, wireJson, type Fathom, type VerifiedEvent } from '../../src/lib/core';
import { insecureSeededRng } from '../../src/lib/core/ports';
import { createStyleSource } from '../../src/lib/ui/style';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { memoryDeviceDb } from '../../src/lib/app/device-db-memory';
import { createProfile } from '../../src/lib/app/profiles';
import { writeDeviceKey } from '../../src/lib/app/key-names';
import { createRuntime, type ProfileSession } from '../../src/lib/app/runtime';
import type { RuntimePorts } from '../../src/lib/app/runtime-ports';
import type { Storage } from '../../src/lib/core/family/record';
import type { OutboxTransport, OutboxTransportAttachment } from '../../src/lib/app/outbox-driver';
export const RELAY = 'wss://relay.example', NOW = 1_800_000_000;
export function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
export async function turn() { await setImmediate(); for (let i = 0; i < 80; i++) await Promise.resolve(); }
export async function until(check: () => boolean | Promise<boolean>) { for (let i = 0; i < 4000; i++) { if (await check()) return; if (i % 100 === 0) await setImmediate(); else await Promise.resolve(); } throw Error('actual runtime outbox work never entered'); }
/** Real Core/crypto/Runtime and memory storage. Transport is a controlled port, not a native Worker. */
/** The Runtime publishes on its own in mode 2. `automatic: false` (the default here) stops the publish lane at open, as Settings
 * "Stop sending" does, and forgets what that start recorded, so a test drives one operation at a time; requestOutbox() starts it again. */
export async function runtimeOutboxFixture(cleanup: (() => Promise<unknown>)[], mode: 1 | 2 = 2, options: { automatic?: boolean; recordMediaConsent?: boolean; batchedRecently?: boolean; relays?: readonly string[] } = {}) {
  const s = scenario(); s.standardFamily();
  const clock = fakeClock(NOW * 1000), locks = inProcessLocks(), rng = insecureSeededRng('runtime-outbox'), db = memoryDeviceDb(), hub = channelHub();
  const stores = { mum: memoryStore(), dad: memoryStore() }, keys = { mum: memoryKeyStore(), dad: memoryKeyStore() };
  const errors: unknown[] = [], attachments: OutboxTransportAttachment[] = [], liveAttachments: OutboxTransportAttachment[] = [], observations: Promise<void>[] = [];
  const sends: { input: Parameters<OutboxTransport['send']>[0]; signal: AbortSignal }[] = [];
  const storage = (value: 1 | 2): Storage => value === 1 ? { mode: 1 } : { mode: 2, relays: [...options.relays ?? [RELAY]], media: [] };
  let records = [...s.fx.recordEvents];
  function record(value: Storage) { return s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(records.at(-1)!.content), version: records.length + 1, storage: value }) }); }
  records.push(record(storage(mode)));
  const rows = {} as Record<'mum' | 'dad', Awaited<ReturnType<typeof createProfile>>>;
  for (const name of ['mum', 'dad'] as const) {
    for (const vault of Object.values(s.fx.vaults)) await keys[name].put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
    await writeDeviceKey(keys[name], s.fx.devices[name === 'mum' ? 'mumPhone' : 'dadPhone']);
    await stores[name].commit({ events: { put: s.events.map(event => { const tags = readFactTags(event)!; return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags.tierId, c: tags.counter, authored: false, storedAt: NOW }; }) },
      meta: await sealedMeta(keys[name], { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)),
        // `batchedRecently`: Mum's device batched just now, so no batch is due and nothing asks her signer unless a test makes it.
        ...(name === 'mum' && options.batchedRecently ? { [META.lastBatchAt]: String(NOW) } : {}) }) });
    rows[name] = await createProfile(db, { rng, clock }, { person: s.fx.people[name].pubkey, device: s.fx.devices[name === 'mum' ? 'mumPhone' : 'dadPhone'].pubkey, role: 'adult', name, colour: 'blue' });
  }
  let send: OutboxTransport['send'] = async () => ({ kind: 'accepted' }), retire: () => Promise<void> = async () => {};
  const transport = (): OutboxTransport => ({ send(input, signal) { sends.push({ input, signal }); return send(input, signal); }, pause() {}, close: () => retire(), subscribeConnection() { return () => {}; } });
  // The live lane's own view (spec 05 §6) is kept apart; this fixture's transport has no live subscription, so that lane only idles.
  let load: NonNullable<RuntimePorts['loadOutboxTransport']> = async attachment => { (attachment.role === 'live' ? liveAttachments : attachments).push(attachment); return transport(); };
  function tab() {
    const env = fakeEnv(), channel = hub.endpoint();
    const ports: RuntimePorts = { db, locks, clock, timers: clock, rng, env, writerChannel: channel, style: createStyleSource(), outboxEndpoints: browserEndpointCodec,
      // Spec 05 §1: media consent follows the family record. `recordMediaConsent: false` is the test-only way to see a profile with no consent.
      recordMediaConsent: options.recordMediaConsent !== false,
      observeNetworkRetirement(actual) { observations.push(actual); }, loadOutboxTransport: attachment => load(attachment),
      // Explicit-operation tests (automatic: false) drive one operation at a time, so the live lane stays off there.
      liveSync: options.automatic === true,
      openStore: async device => device === rows.mum.device ? stores.mum : stores.dad,
      keyStoreFor: id => sessionKeys(id === rows.mum.id ? keys.mum : keys.dad),
      reconnectSigner: async () => fakeSigner({ key: s.fx.people.mum.key, clock }), openChildKeyStore: async () => { throw Error('fixture has no child profiles'); }, onError: error => errors.push(error) };
    const runtime = createRuntime(ports); cleanup.push(() => runtime.closeProfile());
    async function open(name: 'mum' | 'dad' = 'mum') {
      const before = { attachments: attachments.length, sends: sends.length, observations: observations.length };
      const result = await runtime.openProfile(rows[name]); if (!result.ok) throw Error(result.reason);
      if (options.automatic !== true) {
        await result.session.stopOutbox(); if (attachments.length !== before.attachments || sends.length !== before.sends) throw Error('fixture publishing started before its stop');
        observations.length = before.observations; }
      await result.session.ready();
      return result.session;
    }
    return { ports, env, channel, runtime, open };
  }
  let item = 0;
  async function save(session: ProfileSession): Promise<VerifiedEvent> {
    const result = await session.fathom().save({ vaultOwner: session.profile.person, tierName: 'private', content: { type: 'entry', item: (++item).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'actual explicit Runtime outbox' } } });
    if (!result.ok) throw Error(JSON.stringify(result)); return result.event;
  }
  return { s, clock, locks, db, rng, stores, keys, rows, errors, sends, attachments, liveAttachments, observations, transport, tab, save,
    records: () => [...records], setSend: (fn: typeof send) => { send = fn; }, setRetire: (fn: typeof retire) => { retire = fn; }, setLoad: (fn: typeof load) => { load = fn; },
    /** A new mode 2 record version listing exactly these relays, in this order. */
    async relays(core: Fathom, list: string[]) { records = [...records, record({ mode: 2, relays: list, media: [] })]; await core.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records }); },
    async mode(core: Fathom, value: 1 | 2, media: boolean | string[] = false) { records = [...records, record(value === 2 && media ? { mode: 2, relays: [RELAY], media: Array.isArray(media) ? media : ['https://media.example'] } : storage(value))]; await core.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records }); } };
}
