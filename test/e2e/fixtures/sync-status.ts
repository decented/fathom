import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import { getPublicKey } from 'nostr-tools/pure';
import { familyWorld, GUARDIAN_ANSWERS } from '../../fakes/family-world';
import { makeExport } from '../../../src/lib/app/backup';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from '../../../src/lib/app/records';
import type { DeviceKey, Storage } from '../../../src/lib/core';

// The existing fake-browser person, used only in disposable restored fixtures.
const secretKey = sha256(new TextEncoder().encode('fathom test signer: the one person'));
const identity: DeviceKey = { secretKey, pubkey: getPublicKey(secretKey) };

export const STATUS_RELAYS = ['wss://alpha.status.example', 'wss://beta.status.example/path', 'wss://gamma.status.example'];
export const LONG_RELAY = 'wss://long.status.example/' + 'meaningful-path-'.repeat(12) + '?z=2&a=1';
export const ALIAS_RELAY = 'wss://ALPHA.status.example:443/';
export const BAD_RELAY = 'wss://fixture:password@bad.status.example/';
export const BAD_MEDIA = 'https://media.status.example/not-an-origin';
export const BACKEND_RELAY = 'wss://backend.status.example/own-relay';
export const BACKEND_MEDIA = 'https://backend.status.example/own-media';

/** A real signed accepted record exported through the app. Queue rows/receipts are
 * deliberately not exported; browser tests may seed only disposable local metadata.
 */
export async function makeStatusFixture(directory: string, mode: 'mode2' | 'invalid' | 'mode3'): Promise<string> {
  mkdirSync(directory, { recursive: true });
  const world = familyWorld({ identity, startMs: Date.now() - 30 * 24 * 3600 * 1000 });
  const profile = await world.setUpGuardian({ ...GUARDIAN_ANSWERS, kind: 'solo', name: 'Restored status' }, { lock: false });
  const session = await world.open(world.main.runtime, profile);
  try {
    await session.withHost(async (host) => {
      const previous = latestRecordEvent(host.fathom().snapshot()!);
      if (!previous) throw new Error('Status fixture has no accepted record');
      const storage: Storage = mode === 'mode3' ? { mode: 3, relay: BACKEND_RELAY, media: BACKEND_MEDIA, self: identity.pubkey }
        : { mode: 2, relays: mode === 'invalid' ? [STATUS_RELAYS[0]!, ALIAS_RELAY, LONG_RELAY, BAD_RELAY] : STATUS_RELAYS,
          media: mode === 'invalid' ? [BAD_MEDIA] : ['https://media.status.example'] };
      const record = await signRecord(host.signer, nextRecord(previous, { storage }), world.clock.nowSeconds());
      const saved = await host.fathom().save(familyFact(record));
      if (!saved.ok || host.fathom().snapshot()?.ledger.record.eventId !== record.id) throw new Error('Status fixture record was not accepted');
    });
    await session.settled();
    const exported = await session.withHost((host) => makeExport(host, { clock: world.clock, rng: world.rng, app: 'fathom sync status fixture' }));
    if (!exported.ok) throw new Error('Status fixture export failed: ' + exported.reason);
    const path = join(directory, `${mode}.fathom`); writeFileSync(path, exported.bytes); return path;
  } finally { await session.close(); }
}
