import * as nip44 from 'nostr-tools/nip44';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { fromHex, toHex } from '../../src/lib/core/bytes';
import type { VerifiedEvent } from '../../src/lib/core/events/event';
import { newDeviceKey, readFactTags, type DeviceKey } from '../../src/lib/core/events/fact-event';
import { openFact, sealFact } from '../../src/lib/core/events/seal';
import { wireJson } from '../../src/lib/core/events/wire';
import { epochBringersName, readBringers } from '../../src/lib/core/keys/epoch-bringers';
import { epochSetName } from '../../src/lib/core/keys/epoch-set';
import { epochIndexName, epochKeyName, rootKeyName, rootsIndexName } from '../../src/lib/core/keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../../src/lib/core/keys/vault';
import { fixedClock, type IdentitySigner, inProcessLocks, insecureSeededRng, memoryKeyStore, type KeyStore } from '../../src/lib/core/ports';
import { openFathom, type Fathom } from '../../src/lib/core/session';
import { memoryStore } from '../../src/lib/core/store/memory';
import { META, type EventRow } from '../../src/lib/core/store/store';
import { signDeterministic } from '../deterministic-sign';
import { sealedMeta } from '../sealed-meta';
import type { PersonName } from './family';
import type { scenario } from './scenario';

// One phone without some tier's root, on a core session of its own, and the key messages other devices send it (spec 04 §5).

export const AT = 1800000000;
type Scenario = ReturnType<typeof scenario>;
const utf8 = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
export const eventRow = (event: VerifiedEvent, storedAt = AT): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt });

let messages = 0;
/** A key message: `epochs` of one tier, or a vault's root. */
export function keyWrap(o: { by: DeviceKey; to: string; binding: string; vault: string; tier: string; epochs: Record<string, string> } | { by: DeviceKey; to: string; binding: string; vault: string; root: string }): string {
  const rng = insecureSeededRng(`key message ${++messages}`), ephemeral = newDeviceKey(rng), key = nip44.getConversationKey(o.by.secretKey, o.to), outer = nip44.getConversationKey(ephemeral.secretKey, o.to);
  const body = 'root' in o ? { v: 1, type: 'root', vault: o.vault, root: o.root } : { v: 1, type: 'epochs', vault: o.vault, tiers: { [o.tier]: o.epochs } };
  const inner = signDeterministic({ kind: 4462, created_at: AT, tags: [['p', o.to], ['e', o.binding]], content: nip44.encrypt(JSON.stringify(body), key, rng.bytes(32)) }, o.by.secretKey);
  const seal = signDeterministic({ kind: 13, created_at: AT, tags: [], content: nip44.encrypt(wireJson(inner), key, rng.bytes(32)) }, o.by.secretKey);
  return wireJson(signDeterministic({ kind: 1059, created_at: AT, tags: [['p', o.to]], content: nip44.encrypt(wireJson(seal), outer, rng.bytes(32)) }, ephemeral.secretKey));
}

export const entryOf = (n: number) => ({ type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: `entry ${n}` } });
/** An entry of a device's under any epoch and key. */
export const entryUnder = (o: { by: DeviceKey; tier: string; epoch: string; key: string; n: number; counter: number }): VerifiedEvent => sealFact({ key: o.by, tierId: o.tier, epochId: o.epoch, tierKey: fromHex(o.key, 32), counter: o.counter, createdAt: AT,
  rng: insecureSeededRng(`entry under ${o.epoch} ${o.n}`), content: { v: 1, l: String(9000 + o.n), ...entryOf(o.n) } as never });
/** Does `write` with everything sealed under one epoch and key, whatever the fixture would take. */
export function sealedUnder<T>(s: Scenario, tier: string, epoch: string, key: string, write: () => T): T {
  const { sealWith } = s.fx, rng = insecureSeededRng(`sealed under ${epoch}`);
  s.fx.sealWith = (by, _owner, _tier, content, counter) => sealFact({ key: by, tierId: tier, epochId: epoch, tierKey: fromHex(key, 32), content: { v: 1, ...content } as never, counter, createdAt: AT, rng });
  try { return write(); } finally { s.fx.sealWith = sealWith; }
}
/** `n:id` of a device's last batch, for a cut there; `0` without one. */
export function lastBatch(s: Scenario, by: string): string {
  const batches = s.events.filter((event) => event.pubkey === by).flatMap((event) => { const opened = openFact(event, s.fx.keyFor); return opened.ok && opened.fact.content.type === 'batch' ? [opened.fact.content] : []; });
  return batches.length === 0 ? '0' : `${batches.length}:${(batches.at(-1)!.set!['batch'] as { id: string }).id}`;
}

/** The root of the phone's own person, as a set-up or a restore gives it. */
export async function putRoot(keys: KeyStore, vault: { vaultId: string; root: string }): Promise<void> {
  const fp = rootFingerprint(vault.root); await keys.put(rootKeyName(vault.vaultId, fp), fromHex(vault.root, 32)); await keys.put(rootsIndexName(vault.vaultId), utf8([fp]));
}
/** Keys as a version before the bringers were noted left them: rows and an index, nobody named. */
export async function putKeys(keys: KeyStore, tier: string, epochs: Record<string, string>): Promise<void> {
  for (const [epoch, key] of Object.entries(epochs)) await keys.put(epochKeyName(tier, epoch), fromHex(key, 32));
  await keys.put(epochIndexName(tier), utf8(Object.keys(epochs)));
}
export const rightKeys = (root: string, tier: string, ...epochs: number[]): Record<string, string> => Object.fromEntries(epochs.map((n) => [epochId(n, root), toHex(tierKey(root, epochId(n, root), tier))]));

/** A person's signer that answers at once, or not at all while it is `away`. */
export function signerOf(s: Scenario, name: PersonName): IdentitySigner & { away: boolean } {
  const none = () => Promise.reject(new Error('not asked for here'));
  const signer = { pubkey: s.fx.people[name].pubkey, away: false, signEvent: async (t: Parameters<IdentitySigner['signEvent']>[0]) => { if (signer.away) throw new Error('no answer'); return s.fx.signAs(name, t); }, nip44: { encrypt: none, decrypt: none }, screenAllowed: () => true };
  return signer;
}

export async function keyPhone(o: { s: Scenario; device: DeviceKey; person: string; signer?: IdentitySigner; events?: readonly VerifiedEvent[]; keys(keys: KeyStore): Promise<void> }) {
  const keys = memoryKeyStore(), store = memoryStore(), { s, device } = o, events = o.events ?? s.events; await o.keys(keys);
  const top = Math.max(0, ...events.filter((event) => event.pubkey === device.pubkey).map((event) => readFactTags(event)!.counter));
  await store.commit({ events: { put: events.map((event) => eventRow(event)) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)), [META.counter]: String(top) }) });
  const open = () => openFathom({ store, keyStore: keys, device, person: o.person, signer: o.signer ?? null, locks: inProcessLocks(), clock: fixedClock(AT), rng: insecureSeededRng('key phone'), outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 });
  let core: Fathom = await open();
  const ledger = () => core.snapshot()!.ledger;
  return {
    keys, store, core: () => core, ledger,
    close: () => core.close(),
    reopen: async () => { await core.close(); core = await open(); },
    /** The phone's own binding, which every message to it names. */
    binding: () => ledger().devices.get(device.pubkey)!.bindingFactId,
    offer: async (wire: string): Promise<string> => { const r = await core.acceptDeviceEpochEnvelope(wire, { expectedRecord: ledger().record.eventId }); return r.kind === 'accepted' ? 'accepted' : `${r.kind} ${r.reason}`; },
    takes: (d: DeviceKey): 'unknown' | 'live' | 'removed' => { const b = ledger().devices.get(d.pubkey); return b === undefined ? 'unknown' : b.cut === null ? 'live' : 'removed'; },
    reads: (event: VerifiedEvent): boolean => ledger().openedContent.has(event.id),
    bringers: async (tier: string) => readBringers(await keys.get(epochBringersName(tier))),
    set: async (tier: string): Promise<Record<string, string>> => { const raw = await keys.get(epochSetName(tier)); return raw === null ? {} : (JSON.parse(new TextDecoder().decode(raw)) as { epochs: Record<string, string> }).epochs; },
  };
}
export type KeyPhone = Awaited<ReturnType<typeof keyPhone>>;
