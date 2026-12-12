import { dbName } from '../../core/store/store';
import { captureDeviceSetupIngressTransaction, deviceSetupRemovalImageDigest } from './device-setup-removal-image';
import { deviceSetupIngressProposalWrites, type DeviceSetupIngressProposal } from './device-setup-ingress-image';

export class DeviceSetupIngressStoreHeld extends Error {
  constructor(readonly reason: 'absent' | 'unsupported-schema' | 'changed-image' | 'retired' | 'invalid-context') { super('Device setup ingress Store: ' + reason); }
}
function held(reason: DeviceSetupIngressStoreHeld['reason']): never { throw new DeviceSetupIngressStoreHeld(reason); }

/** Narrow private additive CAS. Caller independently proves the complete future
 * image and retains actual profile/Store/key writers through the terminal. No
 * migration, arbitrary rows, metadata, deletion, root or ready grant exists here.
 * Every physical cell is compared INSIDE the SAME all-store write transaction. */
export async function commitDeviceSetupIngress(args: {
  factory: IDBFactory; proposal: DeviceSetupIngressProposal; check(): void; known(added: number): void;
}): Promise<void> {
  const logical = args.check; logical.call(args);
  let failed = false, failure: unknown, changed = false, db: IDBDatabase | null = null;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const current = (): void => {
    if (failed) throw failure;
    try { logical.call(args); if (changed) held('retired'); } catch (error) { throw latch(error); }
  };
  try {
    current(); const proposal = args.proposal; current(); const owned = deviceSetupIngressProposalWrites(proposal, current);
    const factory = args.factory; current(); const known = args.known; current(); if (typeof known !== 'function') held('invalid-context');
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      current(); const open = factory.open; current(); const request = open.call(factory, dbName(owned.original.device));
      let missing = false, temporary: IDBDatabase | null = null;
      const close = (): void => { try { temporary?.close(); } catch (error) { latch(error); } };
      request.onupgradeneeded = () => {
        temporary = request.result; missing = true;
        try { current(); } catch (error) { latch(error); }
        try { request.transaction!.abort(); } catch (error) { latch(error); }
      };
      request.onerror = () => { try { current(); } catch (error) { latch(error); } close(); reject(failed ? failure : missing ? new DeviceSetupIngressStoreHeld('absent') : request.error); };
      request.onsuccess = () => {
        temporary = request.result;
        try { current(); if (missing) held('absent'); resolve(temporary); }
        catch (error) { latch(error); close(); reject(failure); }
      };
    });
    db.onversionchange = () => { changed = true; try { db?.close(); } catch (error) { latch(error); } }; current();
    if (db.version !== 3 || db.version !== owned.original.nativeVersion) held('unsupported-schema');
    await new Promise<void>((resolve, reject) => {
      current(); const transaction = db!.transaction; current();
      const tx = transaction.call(db, [...db!.objectStoreNames], 'readwrite'); let broken = false, error: unknown, admitted = false;
      const fail = (caught: unknown): void => { if (!broken) { broken = true; error = latch(caught); } try { tx.abort(); } catch (caught) { latch(caught); } };
      tx.onabort = () => reject(broken ? error : latch(tx.error));
      tx.oncomplete = () => {
        // Durable native success is credited BEFORE a late logical/observer
        // failure. Neither a falsy failure nor cancellation erases this fact.
        if (!broken && admitted) { try { known.call(args, proposal.added); } catch (caught) { latch(caught); } }
        try { current(); if (broken) throw error; if (!admitted) held('invalid-context'); resolve(); }
        catch (caught) { reject(latch(caught)); }
      };
      captureDeviceSetupIngressTransaction(tx, owned.original.device, 3, current, image => {
        try {
          current(); if (deviceSetupRemovalImageDigest(image, current) !== owned.originalSha256) held('changed-image');
          // The last cursor callback still owns the native transaction. These
          // exact projected rows feed payload, metadata and revision together.
          const events = tx.objectStore('events'), index = tx.objectStore('fact-meta');
          for (const cell of owned.events) { current(); events.add(cell.value).onerror = event => fail((event.target as IDBRequest).error); }
          for (const cell of owned.metadata) { current(); index.add(cell.value).onerror = event => fail((event.target as IDBRequest).error); }
          if (owned.revision) { current(); index.put(owned.revision.value).onerror = event => fail((event.target as IDBRequest).error); }
          current(); admitted = true;
        } catch (caught) { fail(caught); }
      }, fail);
    });
    current();
  } catch (error) { throw latch(error); }
  finally { try { db?.close(); } catch (error) { if (!failed) throw latch(error); } }
}
