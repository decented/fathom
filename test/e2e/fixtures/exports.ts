import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import { getPublicKey } from 'nostr-tools/pure';
import { fakeSigner } from '../../fake-signer';
import { withDamagedBlob } from '../../fixtures/damaged-export';
import { familyWorld, GUARDIAN_ANSWERS } from '../../fakes/family-world';
import { makeExport } from '../../../src/lib/app/backup';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from '../../../src/lib/app/records';
import { type DeviceKey, deviceItemId, newDeviceKey, toHex, writeExport } from '../../../src/lib/core';

// Export files for the end-to-end restore flows (M2 plan Task 21 round 2), made in Node with the real core, a real first run and the fake My Signet, so the browser restores
// exactly what an app would have exported. The person is the browser build's fake person (test/fake-signer/browser.ts), so the file opens there. Nothing is committed:
// the files are written into a fresh temp directory at test time.
//
// Two kinds of file:
//  - `plain`: a solo adult's profile with `facts` entries, exported by the person (they manage the family: no anchor question on restore).
//  - `otherManager`: the same, but the newest family record is signed by another managing guardian (the person stays listed), so a restore asks "Is this right guardian?".

/**
 * The one person the browser build's fake My Signet signs in as: the same derivation as `PERSON` in test/fake-signer/browser.ts (kept there, with its bundle marker, so the
 * normal build never carries it; a file made for any other key would not open in the browser, and every restore flow would say so).
 */
const PERSON_SECRET = sha256(new TextEncoder().encode('fathom test signer: the one person'));
const PERSON: DeviceKey = { secretKey: PERSON_SECRET, pubkey: getPublicKey(PERSON_SECRET) };

const SOLO = { ...GUARDIAN_ANSWERS, kind: 'solo' as const, name: 'Restored Mum' };
const APP = 'fathom e2e fixture';
/** Facts saved and committed together, then batched (the app's own cadence: 200 waiting facts, spec 03 §3). */
const SAVE_RUN = 200;
const entryItem = (n: number): string => n.toString(16).padStart(32, '0');

export interface FixtureSpec {
  /** How many entries the exporting profile holds (each one fact). */
  facts: number;
  /** Add a named second guardian while the exporting person remains the manager. */
  guardians?: { manager: string; other: string };
  /** The newest record names this managing guardian instead of the person. */
  otherManager?: { name: string };
  /** A second device of the person, bound by the exporting device and batched. Not listed in the record a restore goes ahead and leaves it live; `listed`, it asks about it first (02 §2). */
  otherDevice?: { label: string; listed?: true };
  /** Devices of the person bound by the exporting device AND listed in the record. A browser whose key is given restores this file already bound and listed: no recovery runs, so nothing is
   * asked about any device and the exporting device stays live (spec 02 §2). */
  listed?: { device: string; label: string }[];
  /** Two blobs in the file, one of them with bytes that don't match its name, as a file from before the writer checked them could be (spec 05 §9). */
  damagedBlob?: boolean;
}

export interface MadeFixture {
  path: string;
  bytes: number;
  facts: number;
  /** The managing guardian's key when `otherManager` was asked for. */
  managing?: string;
  /** Milliseconds spent making the file. */
  tookMs: number;
}

export { tempDir } from './temp-dir';

/** Makes an export file as described and writes it to `dir/name`. */
export async function makeFixture(dir: string, name: string, spec: FixtureSpec): Promise<MadeFixture> {
  const began = Date.now();
  mkdirSync(dir, { recursive: true });
  // The fake clock starts a month before now, so no fact looks like it comes from the future to the browser.
  const w = familyWorld({ identity: PERSON, startMs: Date.now() - 30 * 24 * 3600 * 1000 });
  const g0 = await w.setUpGuardian(spec.guardians ? { ...GUARDIAN_ANSWERS, name: spec.guardians.manager } : SOLO, { lock: false });
  const s = await w.open(w.main.runtime, g0);
  try {
    const f = s.fathom();
    if (spec.guardians) {
      const current = f.snapshot()!;
      const prev = latestRecordEvent(current)!;
      const person = newDeviceKey(w.rng);
      const guardians = [...current.ledger.record.guardians, { pubkey: person.pubkey, name: spec.guardians.other, colour: 'orange' }];
      const record = await signRecord(fakeSigner({ key: PERSON, clock: w.clock }), nextRecord(prev, { guardians }), prev.created_at + 1);
      const result = await f.saveMany([familyFact(record)]);
      if (!result.ok) throw new Error('fixture: could not add the second guardian');
      const batch = await f.requestBatch();
      if (batch?.state !== 'signed') throw new Error('fixture: record batch was not signed');
    }
    // `saveMany` seals a run of facts and commits them together, so the profile folds once per run, not once per fact (a fact at a time is quadratic: 500 took seven seconds).
    for (let from = 1; from <= spec.facts; from += SAVE_RUN) {
      const reqs = [];
      for (let n = from; n < from + SAVE_RUN && n <= spec.facts; n++) {
        reqs.push({
          vaultOwner: g0.person,
          tierName: 'private' as const,
          content: { type: 'entry' as const, item: entryItem(n), op: 'create' as const, set: { date: '2026-09-15', mode: 'write', title: `Fixture entry ${n}`, text: `Text of fixture entry ${n}.` } },
        });
      }
      const r = await f.saveMany(reqs);
      if (!r.ok) throw new Error(`fixture: save from ${from} refused: ${r.reason}`);
      // The app asks for a batch when 200 facts are waiting (spec 03 §3); a device's facts past a batch's reach are not taken in, so the file has its batches as a used profile would.
      const batch = await f.requestBatch();
      if (batch === null || batch.state !== 'signed') throw new Error(`fixture: batch after ${from} not signed (${batch?.state ?? 'none'})`);
    }
    if (spec.otherDevice !== undefined) {
      // spec 02 §2: another of the adult's bound devices writes the new device's `device` fact; the identity's batch makes it count.
      const other = newDeviceKey(w.rng);
      const r = await f.saveMany([{ vaultOwner: g0.person, tierName: 'family', content: { type: 'device', item: deviceItemId(other.pubkey), op: 'create', set: { device: other.pubkey, label: spec.otherDevice.label, platform: 'web' } } }]);
      if (!r.ok) throw new Error(`fixture: the second device was refused: ${r.reason}`);
      if (spec.otherDevice.listed) {
        const snap = f.snapshot()!, had = snap.records.at(-1)!.devices;
        const record = await signRecord(w.guardianSigner, nextRecord(latestRecordEvent(snap)!, { devices: { ...had, [g0.person]: [...(had[g0.person] ?? []), other.pubkey] } }), w.clock.nowSeconds());
        const listed = await f.save(familyFact(record));
        if (!listed.ok) throw new Error(`fixture: the record listing the second device was refused: ${listed.reason}`);
      }
      const batch = await f.requestBatch();
      if (batch === null || batch.state !== 'signed') throw new Error(`fixture: the second device's batch was not signed (${batch?.state ?? 'none'})`);
    }
    if (spec.listed !== undefined) {
      const r = await f.saveMany(spec.listed.map(({ device, label }) => ({ vaultOwner: g0.person, tierName: 'family' as const,
        content: { type: 'device' as const, item: deviceItemId(device), op: 'create' as const, set: { device, label, platform: 'web' } } })));
      if (!r.ok) throw new Error(`fixture: a listed device was refused: ${r.reason}`);
      const snap = f.snapshot()!, had = snap.records.at(-1)!.devices;
      const devices = { ...had, [g0.person]: [...(had[g0.person] ?? []), ...spec.listed.map((d) => d.device)] };
      const record = await signRecord(w.guardianSigner, nextRecord(latestRecordEvent(snap)!, { devices }), w.clock.nowSeconds());
      const saved = await f.save(familyFact(record));
      if (!saved.ok || f.snapshot()?.ledger.record.eventId !== record.id) throw new Error('fixture: the record listing the devices was not accepted');
      const batch = await f.requestBatch();
      if (batch === null || batch.state !== 'signed') throw new Error(`fixture: the listed devices' batch was not signed (${batch?.state ?? 'none'})`);
    }
    await s.settled();
    let bytes: Uint8Array;
    let managing: string | undefined;
    if (spec.otherManager === undefined) {
      const res = await s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: APP }));
      if (!res.ok) throw new Error(`fixture: export refused: ${res.reason}`);
      bytes = res.bytes;
      if (spec.damagedBlob) {
        const blobs = [new TextEncoder().encode('a whole photo'), new TextEncoder().encode('a photo that will be damaged')];
        await w.store(g0).commit({ blobs: { put: blobs.map((b) => ({ sha256: toHex(sha256(b)), bytes: b, servers: {} })) } });
        const again = await s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: APP }));
        if (!again.ok) throw new Error(`fixture: export refused: ${again.reason}`);
        bytes = await withDamagedBlob(again.bytes, fakeSigner({ key: PERSON, clock: w.clock }));
      }
    } else {
      const other = newDeviceKey(w.rng);
      managing = other.pubkey;
      const otherName = spec.otherManager.name;
      bytes = await s.withHost(async (host) => {
        // The whole chain is the other guardian's (they made the family and the person joined it): version 1 without devices, version 2 listing the exporting device. The
        // chain the profile made is the person's own, so it is replaced rather than extended (a version signed by someone who did not manage the one before it is no chain).
        const snap = host.fathom().snapshot()!;
        const rec = snap.records.at(-1)!;
        const signer = fakeSigner({ key: other, clock: w.clock });
        const at = w.clock.nowSeconds();
        const v1 = await signRecord(
          signer,
          nextRecord(null, { familyId: rec.familyId, storage: rec.storage, managing: other.pubkey, guardians: [{ pubkey: other.pubkey, name: otherName, colour: 'orange' }, ...rec.guardians], vaults: rec.vaults }),
          at,
        );
        const v2 = await signRecord(signer, nextRecord(v1, { devices: rec.devices }), at);
        return writeExport({ store: host.store, keyStore: host.keyStore, device: host.device, person: g0.person, record: rec, app: APP, rng: w.rng, clock: w.clock, records: [v1, v2] });
      });
    }
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return { path, bytes: bytes.length, facts: spec.facts, ...(managing ? { managing } : {}), tookMs: Date.now() - began };
  } finally {
    await s.close();
  }
}
