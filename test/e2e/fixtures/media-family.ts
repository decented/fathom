import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { familyWorld, GUARDIAN_ANSWERS } from '../../fakes/family-world';
import { makeExport } from '../../../src/lib/app/backup';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from '../../../src/lib/app/records';
import { encryptMedia } from '../../../src/lib/core/crypto/media';
import { insecureSeededRng } from '../../../src/lib/core/ports';
import { png } from '../helpers';
import { PERSON } from './sync-family';

// A solo adult's mode-2 profile (the fake person) whose newest entry names a photo that is NOT in the file: the entry arrived, the blob did not, as on a second device before its
// fetch (spec 05 §6, M4 task 8). The photo's ciphertext is returned so the test can put it on a media server.

export async function makeMediaFamilyFixture(dir: string, name: string, spec: { relays: string[]; media: string[] }): Promise<{ path: string; ciphertext: Uint8Array; sha256: string; title: string }> {
  mkdirSync(dir, { recursive: true });
  const world = familyWorld({ identity: PERSON, startMs: Date.now() - 30 * 24 * 3600 * 1000 });
  const profile = await world.setUpGuardian({ ...GUARDIAN_ANSWERS, kind: 'solo', name: 'Media Mum' }, { lock: false });
  const session = await world.open(world.main.runtime, profile);
  try {
    await session.withHost(async (host) => {
      const previous = latestRecordEvent(host.fathom().snapshot()!);
      if (!previous) throw new Error('fixture: no accepted record');
      const record = await signRecord(host.signer, nextRecord(previous, { storage: { mode: 2, relays: spec.relays, media: spec.media } }), world.clock.nowSeconds());
      const saved = await host.fathom().save(familyFact(record));
      if (!saved.ok || host.fathom().snapshot()?.ledger.record.eventId !== record.id) throw new Error('fixture: the mode-2 record was not accepted');
    });
    const f = session.fathom(), media = encryptMedia(new Uint8Array(png(4, 4)), insecureSeededRng('media-family-photo')), title = 'Photo from another device';
    // Saved without `blobs`: the entry is held, its photo is not.
    const saved = await f.save({ vaultOwner: profile.person, tierName: 'private', content: { type: 'entry', item: 'a1'.repeat(16), op: 'create',
      set: { date: '2026-09-15', mode: 'write', title, text: 'Its photo lives on the media servers.',
        media: [{ media_id: 'b2'.repeat(16), type: 'photo', mime: 'image/png', size: media.ciphertext.byteLength, sha256: media.sha256Hex, key: media.keyHex, width: 1, height: 1 }] } } });
    if (!saved.ok) throw new Error(`fixture: save refused: ${saved.reason}`);
    const batch = await f.requestBatch();
    if (batch === null || batch.state !== 'signed') throw new Error(`fixture: batch not signed (${batch?.state ?? 'none'})`);
    await session.settled();
    const exported = await session.withHost((host) => makeExport(host, { clock: world.clock, rng: world.rng, app: 'fathom media fixture' }));
    if (!exported.ok) throw new Error('fixture: export failed: ' + exported.reason);
    const path = join(dir, name);
    writeFileSync(path, exported.bytes);
    return { path, ciphertext: media.ciphertext, sha256: media.sha256Hex, title };
  } finally { await session.close(); }
}
