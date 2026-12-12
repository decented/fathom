import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  buildRootLock,
  type Clock,
  createVault,
  decryptMedia,
  encryptMedia,
  type FamilyRecord,
  type Fathom,
  inProcessLocks,
  itemKey,
  memoryKeyStore,
  newDeviceKey,
  openFathom,
  parseFamilyRecord,
  recover,
  restore,
  type SaveRequest,
  type Snapshot,
  type VerifiedEvent,
  wireJson,
  writeExport,
} from '../src/lib/core';
import { insecureSeededRng } from '../src/lib/core/ports'; // test-only, not in the public API
import { fakeSigner } from './fake-signer';
import { signDeterministic } from './deterministic-sign';
import { openIdbStore } from '../src/lib/platform/idb/idb-store';

// M1c Task 14: mode 1 end to end on the IndexedDB store (fake-indexeddb). One adult, device A: set up, 50 saves with
// media, a settled tombstone and a settled purge, batching, export; device B: restore, recover, save, receive.
// Spec: 02 §2 (self-binding, recovery), 03 §3 (batching), 05 §3, §7, §9, 06 §4.

const DAY = 86_400;
const START = 1_800_000_000;

function movingClock(start = START): Clock & { advance(s: number): void } {
  let t = start;
  return { nowSeconds: () => t, advance: (s) => void (t += s) };
}

const entry = (owner: string, item: string, set: Record<string, unknown>, op: 'create' | 'edit' = 'create', tierName: 'private' | 'family' = 'private'): SaveRequest => ({
  vaultOwner: owner,
  tierName,
  // spec 06 §4: a create carries the required entry keys.
  content: { type: 'entry', item, op, set: op === 'create' ? { date: '2026-01-01', mode: 'write', ...set } : set },
});

const id32 = (n: number): string => n.toString(16).padStart(32, '0');

/** The items a person can see: feature types only, state as the fold holds it (the device and batch plumbing differs by device). */
function visible(snap: Snapshot): [string, string][] {
  return [...snap.model.items.values()]
    .filter((i) => ['entry', 'todo', 'project'].includes(i.type) && i.result.state !== null && !i.result.state.tombstoned)
    .map((i) => [i.key, JSON.stringify(i.result.state)] as [string, string])
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

describe('mode 1 end to end (IndexedDB)', () => {
  it('a family of one adult: 50 saves, settled deletions, batching, export, restore and recovery on a second device', async () => {
    const rng = insecureSeededRng('mode1-e2e');
    const clock = movingClock();
    const locks = inProcessLocks();

    // 1. Device A, the identity (My Signet stand-in), the vault, the record chain.
    const identity = newDeviceKey(rng);
    const signer = fakeSigner({ key: identity });
    const adult = identity.pubkey;
    const devA = newDeviceKey(rng);
    const keyStoreA = memoryKeyStore();
    const storeA = await openIdbStore({ factory: new IDBFactory(), devicePubkey: devA.pubkey });
    const { entry: vaultEntry, root } = await createVault({ rng, keyStore: keyStoreA, owner: adult, tierNames: ['private', 'family'] });
    const familyId = id32(0xfa);
    const recordContent = (version: number, devices?: Record<string, string[]>) =>
      JSON.stringify({
        v: 1,
        family_id: familyId,
        version,
        storage: { mode: 1 },
        managing: adult,
        guardians: [{ pubkey: adult, name: 'Alex', colour: 'blue' }],
        children: [],
        vaults: [{ pubkey: adult, vault_id: vaultEntry.vaultId, root_fp: vaultEntry.rootFp, root_n: 1, tiers: vaultEntry.tiers }],
        ...(devices ? { devices } : {}),
      });
    // Version 1 lists no device; version 2 lists A (the managing guardian's Fathom adds the key once A self-binds, 02 §2).
    const recordEvents: VerifiedEvent[] = [
      signDeterministic({ kind: 4464, created_at: START - 10, tags: [], content: recordContent(1) }, identity.secretKey),
      signDeterministic({ kind: 4464, created_at: START - 5, tags: [], content: recordContent(2, { [adult]: [devA.pubkey] }) }, identity.secretKey),
    ];
    const record = parseFamilyRecord(recordEvents[1]!) as FamilyRecord;
    expect(record).not.toBeNull();

    // Self-binding (02 §2 case 1, 03 §3): `selfBind` seals the device fact and has the identity sign the batch covering it.
    // A lone first `device` fact is parked (`unknown-device`), so both are stored together in one save.
    const fa: Fathom = await openFathom({ store: storeA, keyStore: keyStoreA, locks, clock, rng, device: devA, person: adult, signer });
    expect(fa.writable).toBe(true);
    // The record lists no device yet (version 1); once A has self-bound, the managing guardian's Fathom adds it (version 2).
    await fa.setFamily({ anchor: adult, familyId, records: [recordEvents[0]!] });
    expect(await fa.selfBind({ label: 'Phone A', platform: 'web' })).toEqual({ ok: true });
    await fa.setFamily({ anchor: adult, familyId, records: recordEvents });
    expect(fa.snapshot()!.ledger.devices.get(devA.pubkey)).toMatchObject({ person: adult, selfBound: true, cut: null });

    // A root lock to the identity, stored through receive (what a relay would deliver).
    const lock = buildRootLock({ device: devA, recipient: adult, vaultId: vaultEntry.vaultId, root, rng, clock });
    expect((await fa.receive([JSON.parse(wireJson(lock))])).stored).toEqual([lock.id]);

    // 2. 50 saves: 22 entries (12 with media), 12 to-dos with 10 ticks, one project, 5 edits.
    const events: VerifiedEvent[] = [];
    const saved = async (req: SaveRequest): Promise<VerifiedEvent> => {
      clock.advance(5);
      const r = await fa.save(req);
      if (!r.ok) throw new Error(`save refused: ${r.reason} ${r.detail ?? ''} ${JSON.stringify(req.content)}`);
      events.push(r.event);
      return r.event;
    };
    const mediaOf: { item: string; sha: string; key: string; plain: Uint8Array }[] = [];
    const entryIds: string[] = [];
    for (let i = 0; i < 22; i++) {
      const item = id32(0x100 + i);
      entryIds.push(item);
      if (i < 12) {
        const plain = rng.bytes(300 + i);
        const m = encryptMedia(plain, rng);
        mediaOf.push({ item, sha: m.sha256Hex, key: m.keyHex, plain });
        const req = entry(adult, item, { text: `entry ${i}`, media: [{ media_id: id32(0x900 + i), type: 'photo', mime: 'image/jpeg', size: plain.length, sha256: m.sha256Hex, key: m.keyHex }] });
        await saved({ ...req, blobs: [{ sha256: m.sha256Hex, bytes: m.ciphertext }] });
      } else {
        await saved(entry(adult, item, { text: `entry ${i}` }));
      }
    }
    const todoIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const item = id32(0x200 + i);
      todoIds.push(item);
      await saved({ vaultOwner: adult, tierName: 'family', content: { type: 'todo', item, op: 'create', set: { title: `todo ${i}`, owner: adult, deadline: { kind: 'none' } } } });
    }
    for (let i = 0; i < 10; i++) await saved({ vaultOwner: adult, tierName: 'family', content: { type: 'todo', item: todoIds[i]!, op: 'tick' } });
    await saved({ vaultOwner: adult, tierName: 'family', content: { type: 'project', item: id32(0x300), op: 'create', set: { title: 'Garden', owner: adult, status: 'active', deadline: { kind: 'none' } } } });
    for (let i = 12; i < 17; i++) await saved(entry(adult, entryIds[i]!, { text: `entry ${i}, edited` }, 'edit'));
    expect(events).toHaveLength(50);

    // 3. Tombstone one item (one with media), erased only once settled: confirmed, creator-independent, held 7 days.
    const gone = mediaOf[0]!;
    const goneFacts = events.filter((e) => fa.snapshot()!.ledger.facts.get(e.id)?.content.item === gone.item).map((e) => e.id);
    expect(goneFacts).toHaveLength(1);
    const tomb = await saved({ vaultOwner: adult, tierName: 'private', content: { type: 'entry', item: gone.item, op: 'tombstone' } });
    // The same moment: a re-issue (create, then re-created in the other tier) with the old create purged.
    const reItem = id32(0x400);
    const oldCreate = await saved(entry(adult, reItem, { text: 'first issue' }, 'create', 'private'));
    const reissue = await saved(entry(adult, reItem, { text: 'second issue' }, 'create', 'family'));
    const purge = await saved({ vaultOwner: adult, tierName: 'family', content: { type: 'purge', item: id32(0x401), op: 'create', set: { item: reItem, ids: [oldCreate.id] } } });

    // Hidden at once, still stored: the tombstone is neither confirmed nor 7 days old.
    const early = fa.snapshot()!;
    expect(early.model.deleted.has(goneFacts[0]!)).toBe(true);
    expect(early.model.deleted.has(oldCreate.id)).toBe(true);
    expect(visible(early).map(([k]) => k)).not.toContain(itemKey(adult, gone.item, 'entry'));
    expect(new Set((await storeA.events()).map((r) => r.id)).has(goneFacts[0]!)).toBe(true);
    expect(await storeA.blob(gone.sha)).not.toBeNull();

    // Past 7 days, then a batch confirms both causes and the same rebuild erases what they hid.
    clock.advance(8 * DAY);
    const confirm = await fa.requestBatch();
    expect(confirm?.state).toBe('signed');
    const stored = new Set((await storeA.events()).map((r) => r.id));
    for (const id of [goneFacts[0]!, oldCreate.id]) {
      expect(stored.has(id)).toBe(false);
      expect(await storeA.deletedIds([id])).toEqual(new Set([id]));
    }
    expect(stored.has(tomb.id) && stored.has(reissue.id) && stored.has(purge.id)).toBe(true);
    expect((await storeA.deletedRows(devA.pubkey)).map((d) => d.id)).toEqual(expect.arrayContaining([goneFacts[0]!, oldCreate.id]));
    expect(await storeA.blob(gone.sha)).toBeNull();

    // 5. Batch until everything is batched.
    for (let i = 0; i < 5 && (await fa.requestBatch()) !== null; i++) clock.advance(60);
    expect(await fa.batchDue()).toBe(false);
    const snapA = fa.snapshot()!;
    for (const f of snapA.ledger.facts.values()) if (f.content.type !== 'batch') expect(f.batchN, `${f.content.type} ${f.id} unconfirmed`).not.toBeNull();
    const expectedVisible = visible(snapA);
    // 22 entries - 1 gone + the re-issued one, 12 to-dos, 1 project.
    expect(expectedVisible).toHaveLength(22 - 1 + 1 + 12 + 1);
    const erasedIds = [goneFacts[0]!, oldCreate.id];
    const erasedRaw = [events.find((e) => e.id === erasedIds[0])!, events.find((e) => e.id === erasedIds[1])!];

    // 6. Export.
    clock.advance(60);
    const file = await writeExport({ keyStore: keyStoreA, store: storeA, device: devA, person: adult, record, app: 'fathom-e2e', rng, clock });
    expect(file.length).toBeGreaterThan(1000);

    // A re-received erased id is dropped by the barrier on A (05 §6 receive step 1).
    const again = await fa.receive(erasedRaw.map((e) => JSON.parse(wireJson(e))));
    expect(again.stored).toEqual([]);
    expect(again.dropped.map((d) => d.reason)).toEqual(['deleted', 'deleted']);
    await fa.close();

    // 7. Device B: a fresh store, a new device key, restore (anchor = the adult), then recover.
    const devB = newDeviceKey(rng);
    const keyStoreB = memoryKeyStore();
    const storeB = await openIdbStore({ factory: new IDBFactory(), devicePubkey: devB.pubkey });
    const clockB = movingClock(START + 20 * DAY);
    const fb = await openFathom({ store: storeB, keyStore: keyStoreB, locks, clock: clockB, rng: insecureSeededRng('mode1-e2e-b'), device: devB, person: adult, signer });
    // The signer answers the export key, then times out on the root lock (spec 05 §9: never counted as tried); recovery
    // waits for the restore (02 §2), and the same file again finishes it.
    let decrypts = 0;
    const slow = { ...signer, nip44: { ...signer.nip44, decrypt: async (peer: string, ct: string) => {
      if (++decrypts === 2) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      return signer.nip44.decrypt(peer, ct);
    } } };
    expect(await restore({ file, signer: slow, fathom: fb, store: storeB, anchor: adult, familyId, keyStore: keyStoreB })).toMatchObject({ ok: false, reason: 'waiting-for-signer' });
    expect(await recover(fb, { signer, label: 'Phone B' })).toEqual({ ok: false, reason: 'restore-incomplete' });
    const restored = await restore({ file, signer, fathom: fb, store: storeB, anchor: adult, familyId, keyStore: keyStoreB });
    expect(restored).toMatchObject({ ok: true, remainingLocks: 0, dropped: 0 });
    expect(restored.ok && restored.blobs).toBe(mediaOf.length - 1);
    expect(fb.snapshot()!.ledger.devices.get(devB.pubkey)).toBeUndefined();

    const rec = await recover(fb, { signer, label: 'Phone B' });
    expect(rec).toEqual({ ok: true, removed: [devA.pubkey] });
    const snapB = fb.snapshot()!;

    // 8. B's visible model equals A's; B has its own binding, A's device is removed by the identity.
    expect(visible(snapB)).toEqual(expectedVisible);
    expect(snapB.ledger.devices.get(devB.pubkey)).toMatchObject({ person: adult, selfBound: true, cut: null });
    expect(snapB.ledger.devices.get(devA.pubkey)).toMatchObject({ person: adult, by: 'identity' });
    // The media made it across and decrypts.
    for (const m of mediaOf.slice(1)) {
      const blob = await storeB.blob(m.sha);
      expect(blob).not.toBeNull();
      expect(decryptMedia(blob!.bytes, m.key, m.sha)).toEqual(m.plain);
    }

    // 9. B saves a new fact and it is accepted.
    clockB.advance(60);
    const fresh = await fb.save(entry(adult, id32(0x500), { text: 'written on B' }, 'create', 'family'));
    expect(fresh.ok).toBe(true);
    expect(fb.snapshot()!.ledger.status.get(fresh.ok ? fresh.event.id : '')).toEqual({ kind: 'accepted' });
    expect(fb.snapshot()!.model.items.get(itemKey(adult, id32(0x500), 'entry'))?.result.state?.fields.text).toBe('written on B');

    // 10. The barrier on B: the export carries A's barrier rows (spec 05 §9 Contents), so B drops a re-received erased
    // id at once as `deleted` (05 §6 receive step 1), and recovery's closing batch already counted them (02 §2).
    expect(await storeB.deletedIds(erasedIds)).toEqual(new Set(erasedIds));
    expect((await storeB.deletedRows(devA.pubkey)).map((d) => d.id).sort()).toEqual([...erasedIds].sort());
    const dropped = await fb.receive(erasedRaw.map((e) => JSON.parse(wireJson(e))));
    expect(dropped.stored).toEqual([]);
    expect(dropped.dropped.map((d) => d.reason)).toEqual(['deleted', 'deleted']);
    expect(visible(fb.snapshot()!).map(([k]) => k)).not.toContain(itemKey(adult, gone.item, 'entry'));
    await fb.close();
  }, 120_000);
});
