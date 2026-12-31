import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { scenario } from '../../../../test/fixtures/scenario';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { wireJson } from '../events/wire';
import { newDeviceKey } from '../events/fact-event';
import { verifySignedEvent } from '../events/event';
import { OpeningScope } from '../opening';
import { insecureSeededRng } from '../ports';
import { EVENT_PUBLISH_MAX_BYTES } from './publish-limit';
import { buildRecordWrap } from './record-wrap';
import { DeviceRecordEnvelopeError, openDeviceRecordEnvelope } from './device-record-envelope';

const NOW = 1800000000;
function fixture() {
  const s = scenario(); s.standardFamily();
  const recipient = s.fx.devices.samPhone, sender = s.fx.devices.mumPhone, record = s.fx.recordEvents.at(-1)!;
  const scope = new OpeningScope();
  const built = buildRecordWrap({ record, device: sender, recipient: recipient.pubkey, clock: { nowSeconds: () => NOW }, rng: insecureSeededRng('record-opening'), scope });
  function custom(inner: unknown = record, options: { sealKind?: number; sealTags?: string[][]; badSeal?: boolean; outerTags?: string[][]; outerKind?: number } = {}) {
    const key = nip44.getConversationKey(sender.secretKey, recipient.pubkey), rng = insecureSeededRng('record-opening-custom');
    const seal = finalizeEvent({ kind: options.sealKind ?? 13, created_at: NOW, tags: options.sealTags ?? [], content: nip44.encrypt(JSON.stringify(inner), key, rng.bytes(32)) }, sender.secretKey);
    key.fill(0); if (options.badSeal) seal.sig = '00'.repeat(64);
    const ephemeral = newDeviceKey(rng), outerKey = nip44.getConversationKey(ephemeral.secretKey, recipient.pubkey);
    try {
      return wireJson(verifySignedEvent(finalizeEvent({ kind: options.outerKind ?? 1059, created_at: NOW, tags: options.outerTags ?? [['p', recipient.pubkey]], content: nip44.encrypt(JSON.stringify(seal), outerKey, rng.bytes(32)) }, ephemeral.secretKey))!);
    } finally { ephemeral.secretKey.fill(0); outerKey.fill(0); }
  }
  return { s, recipient, sender, record, built, scope, custom };
}
function reason(run: () => unknown): string {
  try { run(); throw Error('unexpected success'); }
  catch (error) { expect(error).toBeInstanceOf(DeviceRecordEnvelopeError); return (error as DeviceRecordEnvelopeError).reason; }
}

describe('device-addressed signed record opening', () => {
  it('opens the actual producer format, preserving the identity-signed record independently of device seal author', () => {
    const h = fixture(), before = h.recipient.secretKey.slice(), opened = openDeviceRecordEnvelope(h.built.wire, h.recipient, new OpeningScope());
    expect(opened.record).toEqual(h.record); expect(wireJson(opened.record)).toBe(wireJson(h.record));
    expect(opened.record.pubkey).not.toBe(h.sender.pubkey); expect(opened.outer).toEqual(h.built.event);
    expect(opened.wire).toBe(h.built.wire); expect(opened.parsed?.eventId).toBe(h.record.id); expect(opened.newer).toBe(false);
    expect(opened.familyId).toBe(h.s.fx.familyId); expect(Object.isFrozen(opened.record)).toBe(true); expect(h.recipient.secretKey).toEqual(before);
  });
  it('carries a record with every list at its limit, 64 devices for each of 32 people included, within what a relay is asked to take', () => {
    const h = fixture(), rng = insecureSeededRng('record at its limits'), hex = (bytes: number): string => Buffer.from(rng.bytes(bytes)).toString('hex'), address = (scheme: string): string => scheme + hex(120) + '.example';
    const last = JSON.parse(h.record.content) as Record<string, unknown> & { guardians: { pubkey: string }[] }, name = 'N'.repeat(40);
    const guardians = [...last.guardians, ...Array.from({ length: 16 - last.guardians.length }, () => ({ pubkey: hex(32), name, colour: 'blue' }))];
    // A child's link from each guardian, as long as a real one.
    const link = (child: string) => ({ id: hex(32), pubkey: child, created_at: NOW, kind: 4465, tags: [['p', hex(32)], ['app', 'fathom'], ['family', h.s.fx.familyId]], content: '', sig: hex(64) });
    const children = Array.from({ length: 16 }, () => { const pubkey = hex(32); return { pubkey, name, birth: '2016-04', colour: 'teal', links: guardians.map(() => link(pubkey)) }; });
    const people = [...guardians, ...children].map((x) => x.pubkey);
    const record = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...last, version: 9, guardians, children,
      storage: { mode: 2, relays: Array.from({ length: 16 }, () => address('wss://')), media: Array.from({ length: 16 }, () => address('https://')) },
      vaults: people.map((pubkey) => ({ pubkey, vault_id: hex(16), root_fp: hex(32), root_n: 1, tiers: { private: hex(16), family: hex(16), own: hex(16), keepers: hex(16) } })),
      devices: Object.fromEntries(people.map((p) => [p, Array.from({ length: 64 }, () => hex(32))])) }) });
    const built = buildRecordWrap({ record, device: h.sender, recipient: h.recipient.pubkey, clock: { nowSeconds: () => NOW }, rng, scope: h.scope });
    expect(Buffer.byteLength(built.wire)).toBeLessThanOrEqual(EVENT_PUBLISH_MAX_BYTES);
    const opened = openDeviceRecordEnvelope(built.wire, h.recipient, new OpeningScope());
    expect(Object.values(opened.parsed!.devices).map((list) => list.length)).toEqual(Array(32).fill(64));
  });
  it.each(['identity', 'child-identity', 'sibling', 'multiple-p', 'missing-p'] as const)('refuses %s recipient before any identity fallback exists', which => {
    const h = fixture();
    const tags = which === 'missing-p' ? [] : which === 'multiple-p' ? [['p', h.recipient.pubkey], ['p', h.s.fx.devices.tabletAda.pubkey]]
      : [['p', which === 'identity' ? h.s.fx.people.mum.pubkey : which === 'child-identity' ? h.s.fx.people.sam.pubkey : h.s.fx.devices.tabletAda.pubkey]];
    expect(reason(() => openDeviceRecordEnvelope(h.custom(h.record, { outerTags: tags }), h.recipient, new OpeningScope()))).toBe('not-addressed-to-device');
  });
  it.each(['outer-kind', 'seal-kind', 'seal-tags', 'seal-signature', 'record-signature', 'unsigned-record', 'record-id', 'record-kind', 'ciphertext'] as const)('refuses malformed %s', which => {
    const h = fixture(); let wire = h.built.wire;
    if (which === 'outer-kind') wire = h.custom(h.record, { outerKind: 21059 });
    if (which === 'seal-kind') wire = h.custom(h.record, { sealKind: 14 });
    if (which === 'seal-tags') wire = h.custom(h.record, { sealTags: [['p', h.recipient.pubkey]] });
    if (which === 'seal-signature') wire = h.custom(h.record, { badSeal: true });
    if (which === 'record-signature') wire = h.custom({ ...h.record, sig: '00'.repeat(64) });
    if (which === 'unsigned-record') { const { sig: _sig, ...rumor } = h.record; wire = h.custom(rumor); }
    if (which === 'record-id') wire = h.custom({ ...h.record, id: '00'.repeat(32) });
    if (which === 'record-kind') wire = h.custom(h.s.fx.signAs('mum', { kind: 4462, created_at: NOW, tags: [], content: '{}' }));
    if (which === 'ciphertext') { const event = JSON.parse(wire); event.content = 'invalid'; wire = wireJson(signDeterministic(event, h.sender.secretKey)); }
    expect(reason(() => openDeviceRecordEnvelope(wire, h.recipient, new OpeningScope()))).toBe(which === 'record-kind' ? 'unsupported-inner' : 'invalid-envelope');
  });
  it('distinguishes a matching device public key with wrong held secret', () => {
    const h = fixture(); expect(reason(() => openDeviceRecordEnvelope(h.built.wire, { pubkey: h.recipient.pubkey, secretKey: h.sender.secretKey }, new OpeningScope()))).toBe('invalid-local-state');
  });
  it('recognizes only safe newer-format family headers without interpreting their unknown contents', () => {
    const h = fixture(), body = JSON.parse(h.record.content);
    const newer = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ v: 2, family_id: body.family_id, anything: true }) });
    const result = openDeviceRecordEnvelope(h.custom(newer), h.recipient, new OpeningScope());
    expect(result).toMatchObject({ newer: true, parsed: null, familyId: h.s.fx.familyId }); expect(result.record).toEqual(newer);
    for (const invalid of [{ v: 0, family_id: body.family_id }, { v: 1.5, family_id: body.family_id }, { v: 2, family_id: 'bad' }, { v: Number.MAX_SAFE_INTEGER + 1, family_id: body.family_id }]) {
      const record = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(invalid) });
      expect(reason(() => openDeviceRecordEnvelope(h.custom(record), h.recipient, new OpeningScope()))).toBe('invalid-envelope');
    }
  });
  it('accepts extended-length NIP44 records above65535 bytes within the local bounds', () => {
    const h = fixture(), record = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(h.record.content), future: 'x'.repeat(70000) }) });
    expect(openDeviceRecordEnvelope(h.custom(record), h.recipient, new OpeningScope()).record).toEqual(record);
  });
  it('refuses oversized untrusted wire and nested original record without truncation', () => {
    const h = fixture(); expect(reason(() => openDeviceRecordEnvelope(' '.repeat(2097153), h.recipient, new OpeningScope()))).toBe('invalid-envelope');
    const record = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(h.record.content), future: 'x'.repeat(1048576) }) });
    expect(reason(() => openDeviceRecordEnvelope(h.custom(record), h.recipient, new OpeningScope()))).toBe('invalid-envelope');
  });
  it('observes cancellation and releases owned conversation cleanup before returning', () => {
    const h = fixture(), scope = new OpeningScope(), cleanup = vi.spyOn(scope, 'defer');
    openDeviceRecordEnvelope(h.built.wire, h.recipient, scope); expect(cleanup).toHaveBeenCalledTimes(2);
    scope.cancel(); expect(() => openDeviceRecordEnvelope(h.built.wire, h.recipient, scope)).toThrow('cancelled');
  });
});
