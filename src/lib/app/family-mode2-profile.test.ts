import { describe, expect, it } from 'vitest';
import { addChild, addFinished, familyWorld, SAM, startAdd, until } from '../../../test/fakes/family-world';
import { deviceItemId, itemKey, newDeviceKey } from '../core';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { childProfileKeyName } from './key-names';
import { addChildStatus, runAddChild } from './family';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';

// Phone-trial follow-up: the family already syncs and has two guardians before
// adding a child with an Android profile. These application tests use stand-ins;
// they cannot recover the checkbox state omitted from the native observation.
describe('adding a local child profile to a two-guardian syncing family', () => {
  for (const interruptAt of [null, 'after-persist:add-child:recorded', 'after-persist:add-child:saved']) {
    it(`creates one protected Android profile${interruptAt ? ` after resuming ${interruptAt}` : ' without interruption'}`, async () => {
      const w = familyWorld({ outboxEndpoints: browserEndpointCodec });
      const guardian = await w.setUpGuardian();
      let session = await w.open(w.main.runtime, guardian);
      const other = newDeviceKey(w.rng).pubkey;
      // A signed fixture record establishes the precondition; this is not an
      // alternative UI path for adding or admitting the second guardian.
      await session.withHost(async (host) => {
        const previous = latestRecordEvent(host.fathom().snapshot()!)!;
        const record = await signRecord(host.signer, nextRecord(previous, {
          guardians: [...host.fathom().snapshot()!.ledger.record.guardians, { pubkey: other, name: 'Bea', colour: 'blue' }],
          storage: { mode: 2, relays: ['wss://relay.example'], media: [] },
        }), w.clock.nowSeconds());
        expect((await host.fathom().save(familyFact(record))).ok).toBe(true);
      });

      let interrupted = false;
      if (interruptAt) w.control.checkpoint = (point) => {
        if (point === interruptAt && !interrupted) {
          interrupted = true;
          throw new Error('test process interruption');
        }
      };
      const input = { ...SAM, profile: { label: 'Android', platform: 'android' } };
      if (interruptAt) {
        await startAdd(w, session, 'sam', input);
        await until(() => interrupted, 'the persisted handoff was interrupted');
        await session.settled();
        expect(w.errors).toHaveLength(1);
        w.errors.length = 0;
        await session.close();
        w.control.checkpoint = null;
        session = await w.open(w.main.runtime, (await w.db.profile(guardian.id))!);
        expect(await session.withHost((host) => addChildStatus(host.keyStore))).toMatchObject({ profile: true });
        session.addHostPending('add-child', (host, signal) => runAddChild(host, w.familyPorts, signal));
        await until(() => addFinished(session), 'the same child setup finished after reopening');
        await session.settled();
      } else await addChild(w, session, 'sam', input);

      const person = w.persona('sam').key.pubkey;
      const rows = (await w.db.profiles()).filter((row) => row.person === person);
      expect(rows).toHaveLength(1);
      const child = rows[0]!;
      expect(child).toMatchObject({ role: 'child', anchor: guardian.person, setup: null });
      const snapshot = session.snapshot()!;
      expect(snapshot.ledger.record.children).toHaveLength(1);
      expect(snapshot.ledger.record.children[0]!.links.map((link) => link.guardian).sort()).toEqual([guardian.person, other].sort());
      expect(snapshot.ledger.record.devices[person]).toEqual([child.device]);
      expect(snapshot.model.items.get(itemKey(person, deviceItemId(child.device), 'device'))?.result.state?.fields)
        .toMatchObject({ device: child.device, label: 'Android', platform: 'android' });
      expect(w.confirms.filter((confirmation) => confirmation.kind === 'add-child')).toEqual([
        expect.objectContaining({ guardians: ['Alex', 'Bea'], profile: true }),
      ]);
      expect(await w.db.profile(guardian.id)).toMatchObject({ lock: 'pin', lockRequired: true });
      expect(await session.withHost((host) => host.keyStore.get(childProfileKeyName(child.id)))).not.toBeNull();
      expect(await session.withHost((host) => addChildStatus(host.keyStore))).toBeNull();
      await session.close();
      const reopenedChild = await w.open(w.tab().runtime, child);
      expect(reopenedChild.snapshot()!.ledger.record.children.some((member) => member.pubkey === person)).toBe(true);
      await reopenedChild.close();
      expect(w.errors).toEqual([]);
    });
  }
});
