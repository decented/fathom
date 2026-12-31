import { describe, expect, it } from 'vitest';
import { ADA, addChild, familyWorld, SAM, startAdd, until } from '../../../../test/fakes/family-world';
import { addChildStatus, beginAddChild, cancelAddChild, runAddChild } from '../../app/family';
import { shortNpub } from '../../app/first-run';
import { readClientLinksKey } from '../../app/key-names';
import { addReminder, readReminders } from '../setup/reminder';
import { pairedClientNpub, wrongPairingNpub } from './cancel-reminder';

// Spec 01 §5, 17 S10: giving up an add-a-child after the child's persona was paired leaves a connection in the child's My Signet; the guardian is told which.

describe('giving up an add-a-child after the persona was paired', () => {
  it("saves the link client key's short npub as a disconnect reminder, and nothing when the persona was never paired", async () => {
    // Paired: the links are signed and the progress stops at `linked` (before the vault).
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    w.control.checkpoint = (point) => {
      if (point === 'after-persist:add-child:linked') throw new Error('stop here');
    };
    await startAdd(w, s, 'sam', SAM);
    await until(async () => (await s.withHost((h) => addChildStatus(h.keyStore)))?.state === 'linked', 'linked');
    await s.settled();
    w.errors.length = 0;
    const npub = await s.withHost((h) => pairedClientNpub(h.keyStore));
    const key = (await s.withHost((h) => readClientLinksKey(h.keyStore)))!;
    expect(npub).toBe(shortNpub(key.pubkey));
    expect(await s.withHost((h) => cancelAddChild(h, w.familyPorts))).toEqual({ ok: true });
    expect(await s.withHost((h) => pairedClientNpub(h.keyStore))).toBeNull(); // the progress is gone
    await addReminder(w.db, npub!);
    expect(await readReminders(w.db)).toEqual([npub]);
    await s.close();

    // Not paired: given up after the keys are made but before the persona connected.
    const w2 = familyWorld();
    const g2 = await w2.setUpGuardian();
    const s2 = await w2.open(w2.main.runtime, g2);
    w2.control.checkpoint = (point) => {
      if (point === 'after-persist:add-child:keyed') throw new Error('stop here');
    };
    await startAdd(w2, s2, 'sam', SAM);
    await until(async () => (await s2.withHost((h) => addChildStatus(h.keyStore)))?.state === 'keyed', 'keyed');
    await s2.settled();
    expect(await s2.withHost((h) => pairedClientNpub(h.keyStore))).toBeNull();
    await s2.close();
  });
});

describe('the child-persona pairing reached the wrong person (spec 01 §5 step 2, 17 S10)', () => {
  it("names the link client key's short npub for a wrong or already-in-the-family persona, and nothing otherwise", async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    // Asked for Ada, but Sam's Signet was approved: the refusal is `wrong-persona` and no link is signed, so nothing in the progress says it was paired.
    w.control.nextPersona = 'sam';
    expect(await s.withHost((h) => beginAddChild(h, w.familyPorts, { ...ADA, persona: w.persona('ada').key.pubkey, profile: undefined }))).toEqual({ ok: true });
    s.addHostPending('add-child', (host, signal) => runAddChild(host, w.familyPorts, signal));
    const waitingFor = () => s.state().scheduler.waiting.find((x) => x.what === 'add-child');
    await until(() => waitingFor()?.detail === 'wrong-persona', 'wrong persona');
    expect(await s.withHost((h) => pairedClientNpub(h.keyStore))).toBeNull();
    const key = (await s.withHost((h) => readClientLinksKey(h.keyStore)))!;
    const npub = await s.withHost((h) => wrongPairingNpub(h.keyStore, waitingFor()));
    expect(npub).toBe(shortNpub(key.pubkey));
    expect(await s.withHost((h) => wrongPairingNpub(h.keyStore, { detail: 'already-member' }))).toBe(npub);
    // The child asked for was paired, and another device had added them meanwhile: nothing to disconnect.
    expect(await s.withHost((h) => wrongPairingNpub(h.keyStore, { detail: 'added-elsewhere' }))).toBeNull();
    // Any other state of the flow does not name one.
    expect(await s.withHost((h) => wrongPairingNpub(h.keyStore, undefined))).toBeNull();
    expect(await s.withHost((h) => wrongPairingNpub(h.keyStore, {}))).toBeNull();
    expect(await s.withHost((h) => wrongPairingNpub(h.keyStore, { detail: 'declined' }))).toBeNull();
    // And it is kept like any other disconnect reminder.
    await addReminder(w.db, npub!);
    expect(await readReminders(w.db)).toEqual([npub]);
    await s.close();
  });
});
