import { setImmediate, setTimeout } from 'node:timers/promises';
import * as nip44 from 'nostr-tools/nip44';
import { vi } from 'vitest';
import { buildRootLock, type DeviceKey, deviceItemId, epochId, fromHex, inProcessLocks, memoryKeyStore, memoryStore, META, newDeviceKey, readFactTags, rootFingerprint, rootKeyName, rootsIndexName, tierKey, type VerifiedEvent, wireJson } from '../../src/lib/core';
import { toHex, utf8 } from '../../src/lib/core/bytes';
import { readFactHeader } from '../../src/lib/core/crypto/fact-cipher';
import { verifySignedEvent } from '../../src/lib/core/events/event';
import { openFact, sealFact } from '../../src/lib/core/events/seal';
import { buildBatchTemplate } from '../../src/lib/core/batches/batch';
import { epochIndexName, epochKeyName } from '../../src/lib/core/keys/keyring';
import { OpeningScope } from '../../src/lib/core/opening';
import { insecureSeededRng } from '../../src/lib/core/ports';
import { openDeviceSetupMessage } from '../../src/lib/core/sync/device-setup-message';
import { beginRemoveDevice, DEVICE_REMOVAL_FLOW, readDeviceRemoval, runRemoveDevice } from '../../src/lib/app/device-removal';
import { removeChildDevice } from '../../src/lib/app/child-devices';
import { memoryDeviceDb } from '../../src/lib/app/device-db-memory';
import { SESSION_KEY_NAME, SIGNER_KEY_NAME, writeDeviceKey } from '../../src/lib/app/key-names';
import type { OutboxTransport } from '../../src/lib/app/outbox-driver';
import type { ProfileRow } from '../../src/lib/app/profiles';
import { familyFact, vaultConfigFact } from '../../src/lib/app/records';
import { createRuntime, type ProfileSession } from '../../src/lib/app/runtime';
import type { RuntimePorts } from '../../src/lib/app/runtime-ports';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { signDeterministic } from '../deterministic-sign';
import { fakeSigner } from '../fake-signer';
import { familyWorld } from '../fakes/family-world';
import { audienceRecord } from './adult-audience';
import { channelHub, fakeEnv, sessionKeys } from '../fakes/runtime-fakes';
import { sealedMeta } from '../sealed-meta';
import { fakeRelay, type FakeRelayOptions } from './catch-up-relay';
import { oneParent, scenario } from './scenario';

// A made-up family of whole apps on one relay: real Core, Runtime, live lane and catch-up; the relay, the signers, the stores and the clock are stand-ins. Mum manages the family. Mum has a
// phone, a laptop and a tablet, Dad a phone and a laptop, Sam a phone and a profile on Mum's tablet. All are bound and listed, and everybody holds the first keys.

type Kind = 'facts' | 'wraps' | 'notices';
/** One relay for the family, answering newest first as NIP-01 says, stored and new events alike. `slow` holds back one kind of answer for as long as the test says. */
function familyRelay(nowMs: () => number, options: Pick<FakeRelayOptions, 'negentropy' | 'counters'> = {}) {
  /** The ids of those it gives after all others of their second. */
  const late = new Set<string>();
  const events: VerifiedEvent[] = [], subs = new Set<{ match(e: VerifiedEvent): boolean; push(e: VerifiedEvent): void }>(), waiting: Record<Kind, (() => void)[]> = { facts: [], wraps: [], notices: [] }, slow = new Set<Kind>();
  const free = (k: Kind): Promise<void> => (slow.has(k) ? new Promise((yes) => void waiting[k].push(yes)) : Promise.resolve());
  const publish = (e: VerifiedEvent): void => { if (events.some((x) => x.id === e.id)) return; events.push(e); for (const s of [...subs]) if (s.match(e)) s.push(e); };
  const kindOf = (q: { filter?: { kinds?: readonly number[] } }): Kind => (q.filter?.kinds?.[0] === 1059 ? 'wraps' : q.filter?.kinds?.[0] === 4470 ? 'notices' : 'facts');
  /** Asks who reads before it gives a gift wrap, and gives it to the key it is for alone (NIP-42). `answered`: who said so. `takesUnsigned`: takes a message from a connection that doesn't say whose it is, as one to an identity comes. */
  const door = { asks: false, answered: [] as string[], takesUnsigned: true as boolean | ((to: string | undefined) => boolean) };
  const base = fakeRelay(events, nowMs, { ...options, late }).transport;
  const gated = (read: (...a: never[]) => { result: Promise<unknown>; settled: Promise<unknown>; cancel(): void }) => (...a: unknown[]) => {
    const begun = free(kindOf(a[0] as never)).then(async () => (await admits(a[0] as never, a[1] as never, a[2] as never) ? read(...a as never[]) : turnedAway()));
    return { result: begun.then((o) => o.result), settled: begun.then((o) => o.settled), cancel: () => void begun.then((o) => o.cancel()) };
  };
  const turnedAway = () => ({ result: Promise.resolve({ stop: { kind: 'unavailable', reason: 'auth-unavailable' }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' }), settled: Promise.resolve(), cancel() {} });
  async function admits(q: { filter?: { kinds?: readonly number[]; '#p'?: readonly string[] } }, c: { authenticate?(challenge: string, signal: AbortSignal): Promise<{ kind: string; eventWire?: string }> }, signal: AbortSignal): Promise<boolean> {
    if (!door.asks || kindOf(q) !== 'wraps') return true;
    const said = await c.authenticate?.(`who reads ${door.answered.length}`, signal), e = said?.kind === 'signed' ? verifySignedEvent(JSON.parse(said.eventWire!) as unknown) : null;
    if (e) door.answered.push(e.pubkey);
    return e !== null && e.kind === 22242 && q.filter?.['#p']?.every((key) => key === e.pubkey) === true;
  }
  /** A standing subscription: what is stored first, newest first, then "end of stored events", then each new one as it comes. */
  const live = (q: { filter: Record<string, unknown> }, c: { batch(n: number, w: readonly string[]): Promise<string>; eose?(): void }, signal: AbortSignal) => {
    const f = q.filter as { kinds: number[]; authors?: string[]; '#v'?: string[]; '#p'?: string[]; since?: number; limit: number }, k = kindOf(q as never);
    const match = (e: VerifiedEvent): boolean => f.kinds.includes(e.kind) && (!f.authors || f.authors.includes(e.pubkey)) && e.created_at >= (f.since ?? 0)
      && (!f['#v'] || e.tags.some((t) => t[0] === 'v' && f['#v']!.includes(t[1]!))) && (!f['#p'] || e.tags.some((t) => t[0] === 'p' && f['#p']!.includes(t[1]!)));
    const queue: VerifiedEvent[] = []; let wake: () => void = () => undefined, n = 0;
    const sub = { match, push: (e: VerifiedEvent) => { queue.push(e); wake(); } }; subs.add(sub);
    const end = (stop: unknown) => ({ stop, receivedEvents: n, receivedBytes: 0, deliveredEvents: n, relayComplete: 'unverified' as const });
    let seq = 0;
    const result = (async () => {
      try {
        await free(k); await setImmediate();
        const stored = events.filter(match).sort((a, b) => b.created_at - a.created_at || Number(late.has(a.id)) - Number(late.has(b.id)) || (a.id < b.id ? -1 : 1)).slice(0, f.limit); queue.splice(0);
        for (let i = 0; i < stored.length; i += 32) { if (signal.aborted) break; const part = stored.slice(i, i + 32); n += part.length; if (await c.batch(++seq, part.map(wireJson)) !== 'ack') return end({ kind: 'unavailable', reason: 'stale-scope' }); }
        if (!signal.aborted) c.eose?.();
        while (!signal.aborted) {
          if (queue.length === 0) await new Promise<void>((yes) => { wake = yes; signal.addEventListener('abort', () => yes(), { once: true }); });
          await free(k);
          const part = queue.splice(0, 32); if (part.length === 0 || signal.aborted) continue;
          n += part.length; if (await c.batch(++seq, part.map(wireJson)) !== 'ack') return end({ kind: 'unavailable', reason: 'stale-scope' });
        }
        return end({ kind: 'unavailable', reason: 'cancelled' });
      } finally { subs.delete(sub); }
    })();
    return { result, settled: result.then(() => undefined), cancel() { wake(); } };
  };
  const identity = (q: { filter: { '#p': readonly string[]; ids?: readonly string[]; since?: number; until?: number; limit: number } }, c: { batch(n: number, w: readonly string[]): Promise<unknown> }) => {
    const { since = 0, until = Infinity, ids, limit } = q.filter;
    // That connection never says who reads (05 §6).
    if (door.asks) return turnedAway();
    const result = (async () => {
      const wires = events.filter((e) => e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && q.filter['#p'].includes(t[1]!)) && (!ids || ids.includes(e.id)) && e.created_at >= since && e.created_at <= until)
        .sort((a, b) => b.created_at - a.created_at || Number(late.has(a.id)) - Number(late.has(b.id)) || (a.id < b.id ? -1 : 1)).slice(0, limit).map(wireJson);
      if (wires.length > 0) await c.batch(1, wires);
      return { stop: { kind: 'eose' as const }, receivedEvents: wires.length, receivedBytes: 0, deliveredEvents: wires.length, relayComplete: 'unverified' as const };
    })();
    return { result, settled: result.then(() => undefined), cancel() {} };
  };
  /** The messages that can't be brought to the relay for now, as when the connection is down. */
  const away: { for: ((e: VerifiedEvent) => boolean) | null; /** What was sent and didn't get here. */ readonly tried: VerifiedEvent[] } = { for: null, tried: [] };
  const send = async (i: { payload: { wire?: string } }): Promise<object> => {
    const e = i.payload.wire ? verifySignedEvent(JSON.parse(i.payload.wire) as unknown)! : null;
    if (e && away.for?.(e)) { away.tried.push(e); return { kind: 'error', code: 'timeout' }; }
    if (e) publish(e);
    return { kind: 'accepted' };
  };
  const own = (i: never) => { const result = send(i); return { result, settled: result.then(() => undefined) }; };
  const transport = (): OutboxTransport => ({ send: send as never, ...{ beginFactPublication: own, beginIdentityPublication: (i: never) => ((typeof door.takesUnsigned === 'boolean' ? door.takesUnsigned : door.takesUnsigned((JSON.parse((i as { payload: { wire: string } }).payload.wire) as { tags: string[][] }).tags.find((t) => t[0] === 'p')?.[1])) ? own(i) : { result: Promise.resolve({ kind: 'unavailable', reason: 'authorization-unavailable' }), settled: Promise.resolve() }) } as object, pause() {}, close: async () => {}, subscribeConnection: () => () => {},
    ...{ receive: gated(base.receive as never), negentropy: gated(base.negentropy as never), receiveIdentity: identity, live } as object });
  return { events, late, publish, away, door, transport, slow(k: Kind) { slow.add(k); }, answer(k: Kind) { slow.delete(k); for (const go of waiting[k].splice(0)) go(); } };
}

/** The family's second relay, where a test asks for one. */
export const SECOND_RELAY = 'wss://second.example';
export const EVENT = 'e7'.repeat(16);
/** One transport over both relays: each question and each message goes to the one it names. */
function onBoth(one: ReturnType<typeof familyRelay>, two: ReturnType<typeof familyRelay>): OutboxTransport {
  type Call = (first: { endpoint: string | { id: string } }, ...rest: unknown[]) => unknown;
  const [a, b] = [one.transport(), two.transport()] as unknown as [Record<string, Call>, Record<string, Call>];
  const at = (name: string): Call => (first, ...rest) => (typeof first.endpoint === 'string' ? first.endpoint : first.endpoint.id) === SECOND_RELAY ? b[name]!(first, ...rest) : a[name]!(first, ...rest);
  return { ...a, ...Object.fromEntries(['send', 'beginFactPublication', 'beginIdentityPublication', 'receive', 'negentropy', 'receiveIdentity', 'live'].map((name) => [name, at(name)])) } as unknown as OutboxTransport;
}

/** The same transport, writing down the relay each question and each message names. */
function noting(transport: OutboxTransport, asked: string[]): OutboxTransport {
  type Call = (first: { endpoint: string | { id: string } }, ...rest: unknown[]) => unknown;
  const calls = transport as unknown as Record<string, Call>;
  return { ...calls, ...Object.fromEntries(['send', 'beginFactPublication', 'beginIdentityPublication', 'receive', 'negentropy', 'receiveIdentity', 'live'].map((name) => [name, ((first, ...rest) => { asked.push(typeof first.endpoint === 'string' ? first.endpoint : first.endpoint.id); return calls[name]!(first, ...rest); }) as Call])) } as unknown as OutboxTransport;
}

const item = (n: number): string => n.toString(16).padStart(32, '0');
const entry = (owner: string, n: number) => ({ vaultOwner: owner, tierName: 'family' as const, content: { type: 'entry' as const, item: item(n), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: `entry ${n}` } } });
export type Name = 'mum' | 'tablet' | 'laptop' | 'dad' | 'dadLaptop' | 'dadTablet' | 'sam';

export async function familyOnRelay(seed: string, o: { /** The first root of these people's vaults. */ roots?: Partial<Record<'mum' | 'dad' | 'sam' | 'ada', string>>; unlisted?: 'tablet' | 'sam' | 'dadLaptop'; /** The relay compares nothing, so every phone reads it page by page. */ paged?: true; /** Dad has a third device. */ dadTablet?: true; counters?: 'refuses' | 'overlooks';
  /** A second relay with everything the first has, in the family's record from the start; or one that a later version of the record brings (`relayAdded`). */ second?: 'listed' | 'later'; /** Mum has two older devices as well (`old`), which nobody opens. */ old?: true; /** Sync was never on. */ never?: true; /** Dad has his phone only. */ oneOfDads?: true; /** Mum has her phone only, and Sam no profile on a tablet of hers. */ oneOfMums?: true; /** Mum is the only parent there is. */ oneParent?: true; /** Dad's phone set up Sam's, so that it stays where Mum's phone is replaced (02 §2). */ samBy?: 'dad'; /** Every vault has the configuration that the app writes when it makes the vault. */ configured?: boolean; /** This parent's calendar, which both parents read, with one event of theirs in it (`EVENT`). */ calendar?: 'mum' | 'dad' } = {}) {
  const rng0 = insecureSeededRng(seed), laptop = newDeviceKey(rng0), tablet = newDeviceKey(rng0), kid = newDeviceKey(rng0), dadLaptop = newDeviceKey(rng0), old = o.old ? [newDeviceKey(rng0), newDeviceKey(rng0)] : [], dadTablet = newDeviceKey(rng0);
  const sc = scenario({ mumLaptop: { key: laptop, owner: 'mum' }, mumTablet: { key: tablet, owner: 'mum' }, kidOnTablet: { key: kid, owner: 'sam' }, dadLaptop: { key: dadLaptop, owner: 'dad' }, ...(o.dadTablet ? { dadTablet: { key: dadTablet, owner: 'dad' as const } } : {}), ...Object.fromEntries(old.map((key, n) => [`old${n}`, { key, owner: 'mum' as const }])) }, { ...(o.roots ? { roots: o.roots } : {}), ...(o.never ? { offline: true } : {}), ...(o.calendar ? { audience: audienceRecord, audienceOf: o.calendar } : {}) });
  if (o.samBy === 'dad') { sc.selfBind('mumPhone'); sc.selfBind('dadPhone'); sc.bindChild('dadPhone', 'samPhone'); for (const d of ['tabletSam', 'tabletAda'] as const) sc.bindChild('mumPhone', d); } else sc.standardFamily();
  if (!o.oneOfMums) { sc.bindChild('mumPhone', laptop); sc.bindChild('mumPhone', tablet); } for (const key of old) sc.bindChild('mumPhone', key);
  if (o.configured) for (const who of ['mum', 'dad', 'sam', 'ada'] as const) {
    const vault = sc.fx.records.at(-1)!.vaults.find((v) => v.vaultId === sc.fx.vaults[who].vaultId)!, child = who === 'sam' || who === 'ada', guardians = [sc.fx.people.mum.pubkey, sc.fx.people.dad.pubkey];
    sc.fact(who === 'dad' ? 'dadPhone' : 'mumPhone', who, child ? 'keepers' : 'private', vaultConfigFact(vault, child ? { own: [vault.pubkey, ...guardians], keepers: guardians } : { private: [vault.pubkey], family: [vault.pubkey], [`a:${sc.fx.vaults[who].tiers.audience}`]: [...guardians].sort() }, vault.rootFp, '2026-01-01T00:00:00.000Z').content as never);
  }
  if (o.calendar) sc.fact(o.calendar === 'dad' ? 'dadPhone' : 'mumPhone', o.calendar, 'audience', { type: 'cal.event', item: EVENT, op: 'create', set: { summary: 'Swimming', start: { date: '2026-11-12' }, status: 'confirmed', audience: sc.fx.vaults[o.calendar].tiers.audience! } });
  sc.batch('mumPhone'); if (!o.oneOfMums) { sc.bindChild(tablet, kid); sc.batch(tablet); } if (!o.oneOfDads) sc.bindChild('dadPhone', dadLaptop); if (o.dadTablet) sc.bindChild('dadPhone', dadTablet); sc.batch('dadPhone'); // Sam's profile on the tablet: a device of its own, set up there by Mum's profile
  const { mum, dad, sam } = sc.fx.people, last = JSON.parse(sc.fx.recordEvents.at(-1)!.content) as Record<string, unknown> & { version: number; devices: Record<string, string[]> };
  const bothRelays = { storage: { mode: 2, relays: ['wss://relay.example', SECOND_RELAY], media: [] } };
  sc.fx.recordEvents.push(sc.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_100, tags: [], content: JSON.stringify({ ...last, version: last.version + 1, ...(o.second === 'listed' ? bothRelays : {}), devices: { ...last.devices, [mum.pubkey]: [sc.fx.devices.mumPhone.pubkey, ...(o.oneOfMums ? [] : [laptop.pubkey]), ...(o.oneOfMums || o.unlisted === 'tablet' ? [] : [tablet.pubkey]), ...old.map((key) => key.pubkey)], [dad.pubkey]: [sc.fx.devices.dadPhone.pubkey, ...(o.oneOfDads || o.unlisted === 'dadLaptop' ? [] : [dadLaptop.pubkey]), ...(o.dadTablet ? [dadTablet.pubkey] : [])], [sam.pubkey]: [...(last.devices[sam.pubkey] ?? []).filter((d) => o.unlisted !== 'sam' || d !== sc.fx.devices.samPhone.pubkey), ...(o.oneOfMums ? [] : [kid.pubkey])] } }) }));
  if (o.oneParent) oneParent(sc, dadLaptop, dadTablet);
  for (const ev of sc.fx.recordEvents) sc.fact('mumPhone', 'mum', 'family', familyFact(ev).content);
  sc.batch('mumPhone');
  const w = familyWorld({ identity: mum.key, outboxEndpoints: browserEndpointCodec }), relay = familyRelay(() => w.clock.nowMs(), { ...(o.paged ? { negentropy: 'refuses' as const } : {}), ...(o.counters ? { counters: o.counters } : {}) }), errors: string[] = [];
  relay.events.push(...sc.events);
  const other = o.second ? familyRelay(() => w.clock.nowMs()) : null; if (o.second === 'listed') other!.events.push(...sc.events);
  const keyOf: Record<Name, DeviceKey> = { mum: sc.fx.devices.mumPhone, tablet, laptop, dad: sc.fx.devices.dadPhone, dadLaptop, dadTablet, sam: sc.fx.devices.samPhone };

  const closes: (() => Promise<unknown>)[] = [];
  async function phone(name: Name) {
    const who = name === 'dad' || name === 'dadLaptop' || name === 'dadTablet' ? 'dad' as const : name === 'sam' ? 'sam' as const : 'mum' as const, person = sc.fx.people[who], child = who === 'sam', key = keyOf[name], store = memoryStore(), keys = memoryKeyStore(), db = memoryDeviceDb(), env = fakeEnv(), rng = insecureSeededRng(`${seed} ${name}`);
    const own = child ? [] : [sc.fx.vaults[who], sc.fx.vaults.sam, sc.fx.vaults.ada];
    for (const v of own) { await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32)); await keys.put(rootsIndexName(v.vaultId), utf8(JSON.stringify([rootFingerprint(v.root)]))); }
    for (const [vault, tierName] of child ? [['sam', 'own'], ['mum', 'family'], ['dad', 'family']] as const : [[who === 'mum' ? 'dad' : 'mum', 'family'], ...(o.calendar && o.calendar !== who ? [[o.calendar, 'audience'] as const] : [])] as const) {
      const other = sc.fx.vaults[vault], tier = other.tiers[tierName]!, epoch = epochId(1, other.root);
      await keys.put(epochKeyName(tier, epoch), tierKey(other.root, epoch, tier)); await keys.put(epochIndexName(tier), utf8(JSON.stringify([epoch])));
    }
    await writeDeviceKey(keys, key);
    await keys.put(SIGNER_KEY_NAME, utf8('bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Frelay.primal.net'));
    await keys.put(SESSION_KEY_NAME, utf8({ mum: '7a', dad: '7b', tablet: '7c', laptop: '7d', dadLaptop: '7f', dadTablet: '79', sam: '7e' }[name].repeat(32)));
    const rowOf = (e: VerifiedEvent, authored: boolean) => { const t = readFactTags(e); return { id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: t?.tierId ?? null, c: t?.counter ?? null, authored, storedAt: 0 }; };
    const locks = own.map((v) => buildRootLock({ device: key, recipient: person.pubkey, vaultId: v.vaultId, root: v.root, rng, clock: w.clock }));
    await store.commit({ events: { put: [...sc.events.map((e) => rowOf(e, e.pubkey === key.pubkey)), ...locks.map((e) => rowOf(e, false))] },
      meta: await sealedMeta(keys, { [META.anchor]: mum.pubkey, [META.familyId]: sc.fx.familyId, [META.records]: JSON.stringify(sc.fx.recordEvents.map(wireJson)), [META.counter]: String(Math.max(0, ...sc.events.filter((e) => e.pubkey === key.pubkey).map((e) => readFactTags(e)!.counter))) }) });
    const row: ProfileRow = await db.addProfile({ id: { mum: 'a', dad: 'd', tablet: 'b', laptop: 'c', dadLaptop: 'e', dadTablet: 'f', sam: '5' }[name].repeat(32), person: person.pubkey, device: key.pubkey, role: child ? 'child' : 'guardian', name, colour: 'blue', lock: 'none', lockRequired: false, setup: null, familyId: sc.fx.familyId, anchor: mum.pubkey, createdAt: 1 });
    /** My Signet, as this device's own connection sees it. `state.connected` false: the person ended that connection there. */
    /** How often this phone opened its way to the relays, and which of them it asked or sent something to. */
    const net = { opened: 0, asked: [] as string[] };
    const state = { connected: true, asked: 0, link: 'answers' as 'answers' | 'silent' | 'refused' }; // `link`: what the My Signet of the STORED link does when Fathom connects to it on opening
    const signer = fakeSigner({ key: person.key, clock: w.clock, dependant: child, approve: () => { state.asked++; return state.connected; } });
    const ports: RuntimePorts = { db, locks: inProcessLocks(), clock: w.clock, timers: w.clock, rng, env, writerChannel: channelHub().endpoint(), style: { set: () => undefined }, outboxEndpoints: browserEndpointCodec,
      loadOutboxTransport: async () => { net.opened++; return noting(other ? onBoth(relay, other) : relay.transport(), net.asked) as never; }, openStore: async () => store, keyStoreFor: () => sessionKeys(keys), reconnectSigner: async () => { if (state.link === 'answers') return signer; throw Object.assign(new Error(state.link === 'silent' ? 'no answer' : 'unauthorised'), { name: state.link === 'silent' ? 'TimeoutError' : 'SignerRejected', cause: new Error('unauthorised') }); },
      openChildKeyStore: async () => { throw new Error('no child profiles here'); }, onError: (e) => void errors.push(`${name}: ${String(e)}`) };
    const runtime = createRuntime(ports);
    const p = { name, key, row, store, keys, db, env, state, net, signer, runtime, session: null as unknown as ProfileSession, async open() { const o = await runtime.openProfile(row); if (!o.ok) throw new Error(o.reason); p.session = o.session; o.session.subscribeSyncStatus(() => undefined); /* Settings, Sync is looked at */ await o.session.ready(); }, close: () => runtime.closeProfile() };
    closes.push(() => runtime.closeProfile());
    await p.open();
    return p;
  }
  /** Done once a minute, before the phones' turn. */
  const each: { do: (() => void) | null } = { do: null };
  /** Minutes go by for every phone that is open. No minute ends while code is still being loaded: the app loads some where it is first used, which takes seconds on a busy machine, and a made-up
   * minute takes a few milliseconds, so ten of them could go by while a phone was still loading what opens its first message. A phone's own minutes never run ahead of it like that. */
  const pass = async (minutes: number): Promise<void> => { for (let t = 0; t < minutes; t++) { each.do?.(); await w.clock.advance(60_000); for (let k = 0; k < 60; k++) await setImmediate(); await vi.dynamicImportSettled(); } };
  /** Minutes go by until `check` holds, at most `most` of them; whether it did. A busy machine does less work a minute, so a test waits for what it expects to see. */
  const until = async (check: () => boolean, most = 180): Promise<boolean> => { for (let t = 0; t < most && !check(); t++) await pass(1); return check(); };
  /** Mum signs the next version of the record with these changes; it comes to the relay as she would send it. */
  const nextRecord = (changes: (last: { version: number; devices: Record<string, string[]> }) => object): void => {
    const body = JSON.parse(sc.fx.recordEvents.at(-1)!.content) as { version: number; devices: Record<string, string[]> }, made = sc.fx.signAs('mum', { kind: 4464, created_at: w.clock.nowSeconds(), tags: [], content: JSON.stringify({ ...body, version: body.version + 1, ...changes(body) }) });
    sc.fx.recordEvents.push(made); relay.publish(sc.fact('mumPhone', 'mum', 'family', familyFact(made).content)); sc.batch('mumPhone'); relay.publish(sc.events.at(-1)!);
  };
  return { sc, mum, dad, sam, w, relay, other, nextRecord, addRelay: () => nextRecord(() => bothRelays), errors, closes, vaults: () => Object.values(sc.fx.vaults), laptop, tablet, kid, dadLaptop, dadTablet, old, phone, pass, until, each, close: async () => { for (const c of closes.splice(0).reverse()) await c().catch(() => undefined); } };
}
export type Family = Awaited<ReturnType<typeof familyOnRelay>>;
export type Phone = Awaited<ReturnType<Family['phone']>>;

/** Settings, Devices, "Remove this device", as the screen does it. Returns once the flow has ended, or after `wait` minutes with what it still waits for. */
export async function removeDevice(f: Family, from: Phone, device: string, wait = 60): Promise<{ minutes: number | null; waiting: string[] }> {
  const r = await from.session.withHost((h) => beginRemoveDevice(h, device));
  if (!r.ok) throw new Error(`not begun: ${r.reason}`);
  return finishRemoval(f, from, wait);
}
export async function finishRemoval(f: Family, from: Phone, wait = 60, confirm: () => Promise<boolean> = async () => true): Promise<{ minutes: number | null; waiting: string[] }> {
  from.session.addHostPending(DEVICE_REMOVAL_FLOW, (h, s) => runRemoveDevice(h, { clock: f.w.clock, rng: f.w.rng, confirm, onError: (e: unknown) => void f.errors.push(String(e)) } as never, s));
  from.session.retry();
  const left = () => from.session.withHost((h) => readDeviceRemoval(h.keyStore));
  let minutes = 0;
  // What the app loads on first use takes real time, which these minutes don't give.
  while (await left() !== null && minutes < wait) { await f.pass(1); if (++minutes % 10 === 0) await setTimeout(100); }
  return { minutes: await left() === null ? minutes : null, waiting: from.session.state().scheduler.waiting.map((x) => `${x.what}: ${x.reason}${x.detail ? ` (${x.detail})` : ''}`) };
}
/** Settings, Devices, under a child's name: "Remove this device". */
export async function removeKidDevice(f: Family, from: Phone, device: string): Promise<void> {
  from.session.addHostPending('cut', (h, s) => removeChildDevice(h, { db: from.db, confirm: async () => true }, { device }, s));
  from.session.retry();
  for (let minutes = 0; takes(from, device) !== 'removed' && minutes < 60; minutes++) await f.pass(1);
  await f.pass(1);
}
export const save = async (p: Phone, owner: string, n: number, tierName: 'family' | 'own' = 'family'): Promise<string> => {
  const r = await p.session.fathom().save({ ...entry(owner, n), tierName });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.event.id;
};
export const shows = (p: Phone, n: number): boolean => [...p.session.snapshot()!.model.items.values()].some((x) => x.item === item(n));
/** What a phone takes a device for. */
export const takes = (p: Phone, device: string): 'unknown' | 'live' | 'removed' => { const b = p.session.snapshot()!.ledger.devices.get(device); return b === undefined ? 'unknown' : b.cut === null ? 'live' : 'removed'; };

/** The epochs of a tier in the order they came up in the open headers on the relay. */
export function epochsOnRelay(f: Family, tier: string): string[] {
  const out: string[] = [];
  for (const e of f.relay.events) if (e.kind === 4460 && readFactTags(e)?.tierId === tier) { const id = readFactHeader(e.content).epochId; if (!out.includes(id)) out.push(id); }
  return out;
}
export const addressedTo = (e: VerifiedEvent, pubkey: string): boolean => e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && t[1] === pubkey);
/** A key message opened with the key of the device it is for: who sent it and what it holds. */
export function openMessage(e: VerifiedEvent, key: DeviceKey): { sender: string; vault: string; tiers: Record<string, Record<string, string>> } | null {
  try {
    const seal = JSON.parse(nip44.decrypt(e.content, nip44.getConversationKey(key.secretKey, e.pubkey))) as { pubkey: string; content: string };
    const inner = JSON.parse(nip44.decrypt(seal.content, nip44.getConversationKey(key.secretKey, seal.pubkey))) as { pubkey: string; content: string };
    const body = JSON.parse(nip44.decrypt(inner.content, nip44.getConversationKey(key.secretKey, inner.pubkey))) as { type?: string; vault: string; tiers: Record<string, Record<string, string>> };
    return body.type === 'epochs' ? { sender: seal.pubkey, vault: body.vault, tiers: body.tiers } : null;
  } catch { return null; }
}
/** The device that wrote a message, opened with the key of the device it is for; null where it doesn't open. */
export function senderOf(e: VerifiedEvent, key: DeviceKey): string | null {
  try { return (JSON.parse(nip44.decrypt(e.content, nip44.getConversationKey(key.secretKey, e.pubkey))) as { pubkey: string }).pubkey; } catch { return null; }
}
/** The vaults whose root a message carries, opened with the key of the device it is for. */
export function rootIn(e: VerifiedEvent, key: DeviceKey): string[] {
  const scope = new OpeningScope();
  try { const o = openDeviceSetupMessage(wireJson(e), key, scope, () => {}); return o.kind === 'root' ? [o.vault] : []; } catch { return []; } finally { scope.cancel(); }
}
/** The version of the family record a message carries, opened with the key of the device it is for; null when it carries none. */
export function recordIn(e: VerifiedEvent, key: DeviceKey): number | null {
  try {
    const seal = JSON.parse(nip44.decrypt(e.content, nip44.getConversationKey(key.secretKey, e.pubkey))) as { pubkey: string; content: string };
    const inner = JSON.parse(nip44.decrypt(seal.content, nip44.getConversationKey(key.secretKey, seal.pubkey))) as { kind: number; content: string };
    return inner.kind === 4464 ? (JSON.parse(inner.content) as { version: number }).version : null;
  } catch { return null; }
}
let messages = 0;
/** A key message as a device other than the app's own flow might write it: any epochs of one tier with any keys, dated as asked. */
export function keyMessage(o: { from: DeviceKey; to: string; binding: string; vaultId: string; tier: string; keys: Record<string, string>; at: number }): VerifiedEvent {
  const rng = insecureSeededRng(`message ${++messages}`), eph = newDeviceKey(rng), enc = (s: string, k: Uint8Array) => nip44.encrypt(s, k, rng.bytes(32));
  const convo = nip44.getConversationKey(o.from.secretKey, o.to), outer = nip44.getConversationKey(eph.secretKey, o.to);
  const inner = signDeterministic({ kind: 4462, created_at: o.at, tags: [['p', o.to], ['e', o.binding]], content: enc(JSON.stringify({ v: 1, type: 'epochs', vault: o.vaultId, tiers: { [o.tier]: o.keys } }), convo) }, o.from.secretKey);
  const seal = signDeterministic({ kind: 13, created_at: o.at, tags: [], content: enc(wireJson(inner), convo) }, o.from.secretKey);
  return signDeterministic({ kind: 1059, created_at: o.at, tags: [['p', o.to]], content: enc(wireJson(seal), outer) }, eph.secretKey);
}
/** A key nobody in the family made. */
export const OTHER_KEY = 'ee'.repeat(32);

/** Whether a fact on the relay opens with what lies in the given devices: the first roots and keys they had, and every key message sent to them. */
export function opensWith(f: Family, id: string, devices: readonly DeviceKey[], roots: readonly ('mum' | 'dad' | 'sam' | 'ada')[]): boolean {
  const v = f.sc.fx.vaults, got = new Map<string, Uint8Array>(), fact = f.relay.events.find((e) => e.id === id);
  if (!fact) throw new Error('not on the relay');
  for (const e of f.relay.events) for (const k of devices) if (addressedTo(e, k.pubkey)) for (const [t, epochs] of Object.entries(openMessage(e, k)?.tiers ?? {})) for (const [epoch, key] of Object.entries(epochs)) if (key !== OTHER_KEY) got.set(`${t} ${epoch}`, fromHex(key, 32));
  return openFact(fact, (tier, epoch) => {
    const held = got.get(`${tier} ${epoch}`);
    if (held) return held.slice();
    for (const x of roots.map((r) => v[r])) if (Object.values(x.tiers).includes(tier) && epoch.endsWith(rootFingerprint(x.root).slice(0, 8))) return tierKey(x.root, epoch, tier);
    for (const x of [v.mum, v.dad]) if (x.tiers.family === tier && epoch === epochId(1, x.root)) return tierKey(x.root, epoch, tier);
    return null;
  }).ok;
}
export const firstKey = (f: Family, who: 'mum' | 'dad' | 'sam', tierName: string): Record<string, string> => { const v = f.sc.fx.vaults[who], e = epochId(1, v.root); return { [e]: toHex(tierKey(v.root, e, (v.tiers as Record<string, string>)[tierName]!)) }; };

/** What `by`, a device of Dad's, writes when it adds `added`: the `device` fact and the batch Dad's identity signs over it. */
export function addedBy(f: Family, by: DeviceKey, added: DeviceKey, epoch: string, key: Uint8Array): { binding: VerifiedEvent; events: VerifiedEvent[] } {
  const tier = f.sc.fx.vaults.dad.tiers.family!, now = f.w.clock.nowSeconds();
  const seal = (counter: number, content: Record<string, unknown>) => sealFact({ key: by, tierId: tier, epochId: epoch, tierKey: key.slice(), content: { v: 1, l: String(5000 + counter), ...content } as never, counter, createdAt: now, rng: insecureSeededRng(`fact ${epoch} ${counter}`) });
  const binding = seal(1, { type: 'device', item: deviceItemId(added.pubkey), op: 'create', set: { device: added.pubkey, label: 'Phone', platform: 'web' } });
  const batch = f.sc.fx.signAs('dad', buildBatchTemplate({ device: by.pubkey, n: 1, prev: null, range: [1, 1], factIds: [binding.id], saltHex: '7c'.repeat(16), createdAt: now }));
  return { binding, events: [binding, seal(2, { type: 'batch', item: batch.id.slice(0, 32), op: 'create', set: { batch: JSON.parse(wireJson(batch)) as unknown } })] };
}
