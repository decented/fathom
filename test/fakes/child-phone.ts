import { sha256 } from '@noble/hashes/sha2.js';
import { type EventRow, KIND_FACT, memoryStore, newDeviceKey, nextBatchTemplate } from '../../src/lib/core';
import { toHex } from '../../src/lib/core/bytes';
import { OpeningScope } from '../../src/lib/core/opening';
import { proveChildDeviceSetup } from '../../src/lib/core/sync/child-device-setup';
import { buildDeviceSetupHello } from '../../src/lib/core/sync/device-setup-message';
import { parseChildDeviceSetupQr } from '../../src/lib/core/sync/device-setup-qr';
import { installChildDevice } from '../../src/lib/app/child-device-setup';
import { type CutPorts, removeChildDevice } from '../../src/lib/app/child-devices';
import type { Confirmation } from '../../src/lib/app/confirm';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from '../../src/lib/app/records';
import type { PendingOutcome, ProfileSession } from '../../src/lib/app/runtime';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { SignerUnavailable } from '../fake-signer';
import { addChild, familyWorld, listDevice, SAM } from './family-world';

// A guardian with sync on, a child, and the child's own phone set up with the camera: an app of its own, which has no signer. Nothing travels by itself: `bring` hands over what was written.

const RELAYS = ['wss://relay.one.example', 'wss://relay.two.example'];
const item = (n: number): string => n.toString(16).padStart(32, '0');
export type Answer = 'yes' | 'no' | 'silent';
export type Question = Extract<Confirmation, { kind: 'cut-child-device' }>;

export async function childPhone(seed = 'child phone') {
  /** What My Signet says to each kind it is asked to sign: 4461 a batch, 4469 a removal. `asked`: every request it got. */
  const signet: { batch: Answer; removal: Answer; asked: number[]; before?: (kind: number) => Promise<void> } = { batch: 'yes', removal: 'yes', asked: [] };
  const w = familyWorld({ outboxEndpoints: browserEndpointCodec }), row = await w.setUpGuardian(undefined, { lock: false });
  let s: ProfileSession = await w.open(w.main.runtime, row), sign: (t: { kind: number }) => Promise<unknown> = async () => { throw new Error('not open'); };
  const patch = (): Promise<void> => s.withHost(async (h) => {
    const signer = h.signer as { signEvent(t: { kind: number }): Promise<unknown> }, real = signer.signEvent;
    sign = (t) => real.call(signer, t);
    signer.signEvent = async (t) => {
      if (t.kind !== 4461 && t.kind !== 4469) return real.call(signer, t);
      signet.asked.push(t.kind); await signet.before?.(t.kind);
      const say = t.kind === 4461 ? signet.batch : signet.removal;
      if (say === 'silent') throw new SignerUnavailable('asleep');
      if (say === 'no') throw Object.assign(new Error('no'), { name: 'SignerRejected' });
      return real.call(signer, t);
    };
  });
  await patch();
  await addChild(w, s, 'sam', { ...SAM, profile: undefined });
  await s.withHost(async (host) => {
    const record = await signRecord(host.signer, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { storage: { mode: 2, relays: RELAYS, media: [] } }), w.clock.nowSeconds());
    const saved = await host.fathom().save(familyFact(record));
    if (!saved.ok) throw new Error('mode 2 refused: ' + saved.reason);
  });
  await s.settled();
  const child = s.fathom().snapshot()!.ledger.record.children[0]!.pubkey, wires = async (of: { events(): Promise<EventRow[]> }): Promise<EventRow[]> => (await of.events()).filter((e) => e.kind === KIND_FACT);

  /** Another phone of the child's, set up by the guardian, open. */
  async function setUp(name: string) {
    const f = s.fathom(), issued = await f.issueChildDeviceSetup({ child }); if (!issued.ok) throw new Error('issue refused: ' + issued.reason);
    const there = familyWorld({ seed: `${seed} ${name}` }), qr = parseChildDeviceSetupQr(issued.qr), key = newDeviceKey(there.rng);
    const hello = buildDeviceSetupHello({ device: key, recipient: qr.device, code: qr.code, rng: w.rng, clock: w.clock, scope: new OpeningScope(), check: () => {} }).wire;
    if ((await f.acceptChildDeviceSetupHello(issued.ceremony, hello)).kind !== 'candidate') throw new Error('hello refused');
    const bound = await f.confirmChildDeviceSetup(issued.ceremony); if (bound.kind !== 'bound') throw new Error('confirm refused: ' + bound.reason);
    const packet = await f.childDeviceSetupPacket(issued.ceremony); if (packet.kind !== 'packet') throw new Error('packet refused: ' + packet.reason);
    f.closeChildDeviceSetup(issued.ceremony);
    await listDevice(w, s, child, key.pubkey);
    const scope = new OpeningScope(), proof = proveChildDeviceSetup({ qr, device: key, wires: packet.wires, scope });
    const got = await installChildDevice({ db: there.db, rng: there.rng, clock: w.clock, locks: there.locks, keyStoreFor: there.keyStoreFor,
      openStore: async (device) => { if (!there.stores.has(device)) there.stores.set(device, memoryStore()); return there.stores.get(device)!; },
      deleteStore: async () => { throw new Error('nothing is replaced here'); } }, { qr, device: key, proof });
    scope.cancel(); if (!got.ok) throw new Error(got.reason);
    const cs = await there.open(there.tab().runtime, got.profile), cf = cs.fathom(), store = there.store(got.profile), sent = new Set<string>();
    return {
      key, device: key.pubkey, fathom: cf, store,
      /** The child writes entry `n`. */
      async write(n: number): Promise<string> {
        const r = await cf.save({ vaultOwner: child, tierName: 'own', content: { type: 'entry', item: item(n), op: 'create', set: { date: '2026-10-30', mode: 'write', text: `sam ${n}` } } });
        if (!r.ok) throw new Error(r.reason);
        return r.event.id;
      },
      /** An entry with a photo. Returns the photo's name as well; the guardian's phone fetches it from a media server, here from `photo`. */
      async writePhoto(n: number): Promise<{ id: string; sha256: string; photo: { sha256: string; bytes: Uint8Array } }> {
        const bytes = there.rng.bytes(64), hash = toHex(sha256(bytes));
        const r = await cf.save({ vaultOwner: child, tierName: 'own', content: { type: 'entry', item: item(n), op: 'create', set: { date: '2026-10-30', mode: 'write', text: 'a photo', media: [{ media_id: item(900 + n), type: 'photo', mime: 'image/jpeg', size: bytes.length, sha256: hash, key: 'cd'.repeat(32) }] } }, blobs: [{ sha256: hash, bytes }] });
        if (!r.ok) throw new Error(r.reason);
        return { id: r.event.id, sha256: hash, photo: { sha256: hash, bytes } };
      },
      /** Many entries at once. */
      async writeMany(from: number, to: number): Promise<string[]> {
        const r = await cf.saveMany(Array.from({ length: to - from + 1 }, (_, i) => ({ vaultOwner: child, tierName: 'own' as const, content: { type: 'entry' as const, item: item(from + i), op: 'create' as const, set: { date: '2026-10-30', mode: 'write', text: `sam ${from + i}` } } })));
        if (!r.ok) throw new Error(r.reason);
        return r.events.map((e) => e.id);
      },
      /** A batch over what it wrote so far, as a phone has it that made batches: signed by the guardian. */
      async batch(): Promise<void> {
        const t = nextBatchTemplate(cf.snapshot()!, await wires(store), key.pubkey, child, there.rng, w.clock.nowSeconds())!, signed = await sign(t) as { id: string };
        const r = await cf.save({ vaultOwner: child, tierName: 'own', content: { type: 'batch', item: signed.id.slice(0, 32), op: 'create', set: { batch: JSON.parse(JSON.stringify(signed)) as unknown } } });
        if (!r.ok) throw new Error(r.reason);
      },
      /** What it wrote comes to the guardian's phone, but for `without`. */
      async bring(...without: string[]): Promise<void> {
        const now = (await wires(store)).filter((e) => e.author === key.pubkey && !sent.has(e.id) && !without.includes(e.id));
        for (const e of now) sent.add(e.id);
        await s.fathom().receive(now.map((e) => JSON.parse(e.wire) as unknown));
      },
      /** What the guardian's phone holds comes to it. */
      async take(): Promise<void> { await cf.receive((await wires(w.store(row))).map((e) => JSON.parse(e.wire) as unknown)); },
      shows: (id: string): boolean => cf.snapshot()!.ledger.status.get(id)?.kind === 'accepted',
      close: () => cs.close(),
    };
  }
  const phone = await setUp('phone'), asked: Question[] = [];
  const bound = (device = phone.device) => s.fathom().snapshot()!.ledger.devices.get(device)!;
  return {
    w, row, child, signet, phone, setUp, asked, bound,
    get s() { return s; },
    /** What the family sees of these on the guardian's phone. */
    shows: (ids: readonly string[]): boolean[] => ids.map((id) => s.fathom().snapshot()!.ledger.status.get(id)?.kind === 'accepted'),
    /** One run of the removal, as the page starts it. `confirm`: the person's answers in turn, yes when there are no more. */
    async remove(o: { confirm?: ((q: Question) => boolean | Promise<boolean>)[]; checkpoint?: CutPorts['checkpoint']; pressed?: boolean; device?: string } = {}): Promise<PendingOutcome> {
      const answers = [...(o.confirm ?? [])];
      return s.withHost(async (host) => {
        if (o.pressed) await host.fathom().retryRefusedSigning(host.signer); // what pressing "Try again" does before any step
        return removeChildDevice(host, { db: w.db, checkpoint: o.checkpoint, confirm: async (q) => { asked.push(q as Question); return (await answers.shift()?.(q as Question)) ?? true; } }, { device: o.device ?? phone.device }, new AbortController().signal);
      });
    },
    /** The app is closed and opened again. */
    async reopen(): Promise<void> { await s.close(); await w.main.runtime.closeProfile(); s = await w.open(w.main.runtime, row); await s.settled(); await patch(); },
    async end(): Promise<void> { await phone.close().catch(() => undefined); await s.close().catch(() => undefined); },
  };
}
export type ChildPhone = Awaited<ReturnType<typeof childPhone>>;
