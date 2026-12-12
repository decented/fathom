import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import type { Snapshot } from '../../core';
import WritingReaders from './WritingReaders.svelte';
import { aiDisclosure, onlyKnownDevice, projectReaders, wasShared } from './writing-audience';

function words(snap: Snapshot, owner: string, child: boolean, savedId?: string) {
  return render(WritingReaders, { props: { snap, owner, child, privateEntry: true, kept: true, savedId } }).body
    .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

describe('writing readership', () => {
  it('names every guardian for the child, and every other reader before a family project link', () => {
    const s = scenario();
    const snap = snapshotOf(s);
    const { mum, sam } = s.fx.people;
    expect(words(snap, sam.pubkey, true)).toBe("Mum and Dad can read what you write here. They can't change your words.");
    expect(projectReaders(snap, mum.pubkey).map(p => p.name)).toEqual(['Dad', 'Sam', 'Ada']);
    expect(words(snap, mum.pubkey, false)).toContain("Only you can read this. Dad can't, and it is never in Sam and Ada's Fathom.");
    expect(words(snap, mum.pubkey, false)).not.toContain('Kept on this device.');
  });

  it('only a live connection in the open vault produces the AI sentence', () => {
    const s = scenario();
    s.standardFamily();
    const id = itemId(40);
    s.fact('mumPhone', 'mum', 'private', { type: 'connection', item: id, op: 'create', set: { label: 'Writing assistant', preset: 'remote', base_url: 'https://vision.example/v1', chat_model: 'reader' } });
    const snap = snapshotOf(s);
    const { mum, dad } = s.fx.people;
    expect(aiDisclosure(snap, mum.pubkey)).toBe('writing.aiLeaves');
    expect(words(snap, mum.pubkey, false)).toContain('When you use AI, what you send it leaves this device.');
    expect(aiDisclosure(snap, dad.pubkey)).toBeNull();
    expect(words(snap, dad.pubkey, false)).not.toContain('When you use AI');
    s.fact('mumPhone', 'mum', 'private', { type: 'connection', item: id, op: 'edit', set: { preset: 'custom', local: true } });
    expect(words(snapshotOf(s), mum.pubkey, false)).toContain('your chosen model receives what you send');
    s.fact('mumPhone', 'mum', 'private', { type: 'connection', item: id, op: 'tombstone' });
    expect(aiDisclosure(snapshotOf(s), mum.pubkey)).toBeNull();
  });

  it('a private reissue cannot make a promise about old copies, even after physical erasure', () => {
    const s = scenario();
    s.standardFamily();
    const id = itemId(41), who = s.fx.people.mum.pubkey;
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: id, op: 'create', set: { mode: 'write', date: '2026-11-28', text: 'Personal notes' } });
    expect(words(snapshotOf(s), who, false, id)).toContain('Only you can read this.');
    s.fact('mumPhone', 'mum', 'private', { type: 'purge', item: itemId(42), op: 'create', set: { item: id, ids: ['12'.repeat(32)] } });
    const snap = snapshotOf(s);
    expect(wasShared(snap, who, id)).toBe(true);
    expect(words(snap, who, false, id)).not.toContain('Only you');
    expect(wasShared(snap, s.fx.people.dad.pubkey, id)).toBe(false);
  });

  it('requires a known device-only history before claiming there is no other copy', () => {
    const s = scenario(), snap = snapshotOf(s);
    const who = s.fx.people.mum.pubkey, device = s.fx.devices.mumPhone.pubkey;
    const first = { ...s.fx.records[0]!, storage: { mode: 1 as const }, devices: { [who]: [device] } };
    expect(onlyKnownDevice({ ...snap, records: [first] }, device, who)).toBe(true);
    expect(onlyKnownDevice({ ...snap, records: [] }, device, who)).toBe(false);
    expect(onlyKnownDevice({ ...snap, records: [s.fx.records[0]!, first] }, device, who)).toBe(false);
    expect(onlyKnownDevice({ ...snap, records: [first, { ...first, devices: { [who]: [device, s.fx.devices.dadPhone.pubkey] } }] }, device, who)).toBe(false);
    expect(onlyKnownDevice({ ...snap, records: [{ ...first, version: 2 }] }, device, who)).toBe(false);
  });
});
