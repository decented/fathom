import { toHex, utf8 } from '../bytes';
import { DEVICE_SETUP_INDEX_META_NAME } from '../keys/meta-seal';
import { DEVICE_SETUP_CODE_SECONDS, encodeDeviceSetupQr } from './device-setup-qr';
import { captureDeviceSetupSourceJournal, checkDeviceSetupSourceIndex } from './device-setup-source-journal';
import { outboxQuorum } from './outbox';
import { setupRelayIds } from './device-setup-source-packet';
import { decodeRerootLocksMarker, REROOT_LOCKS_META_PREFIX } from './reroot-locks-marker';
import { proveDeviceSetupSource } from './device-setup-source-proof';
import { prepareDeviceSetupMetadataWrite } from './device-setup-store';
import { withDeviceSetupSourceWork, failSourceState as fail, refuseErasureHistory, type DeviceSetupSourceInput } from './device-setup-source-work';
export { DeviceSetupSourceStateError as DeviceSetupSourceIssueError } from './device-setup-source-work';
function byteLength(value: Uint8Array): number {
  return Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;
}
export async function issueDeviceSetupSource(args: DeviceSetupSourceInput) {
  return withDeviceSetupSourceWork(args, async work => {
    const { snapshot, person, device, rawStore, leases } = args;
    const { resources, reads, current, logical, caller, chain, codec, now, maintain, commit } = work;
    if (work.loaded.index.entries.length >= 64 || work.transcripts.filter(value => value.source.state.phase === 'issued' || value.source.state.phase === 'candidate').length >= 4) fail('capacity');
    if (work.loaded.index.sequence >= Number.MAX_SAFE_INTEGER) fail('scope-too-large');
    // No QR is disclosed until the whole actual root/history/source proof succeeds.
    const proof = await proveDeviceSetupSource({ snapshot, person, device, actual: args.actual, keyStore: args.keyStore, keyPrimitives: args.keyPrimitives,
      rawStore, reads, scope: resources, check: caller }); current();
    // The packet holds on any barrier, so a code issued here would bind a device that could never be sent its data: refuse before anything is bound (02 §3).
    refuseErasureHistory(proof.barriers);
    // The packet would hold while a re-root's queued locks and deliveries lack quorum on the QR's relays (the outbox root hold, 05 §5): say so before the QR
    // is shown rather than after it is scanned (M4 task 6). Every stored marker is judged, which can only be stricter than the packet's own check.
    const relays = snapshot.ledger.record.storage.mode === 2 ? snapshot.ledger.record.storage.relays : [], relayIds = setupRelayIds(args.endpoints, relays);
    const names = await reads.read(() => { const read = rawStore.metaNames; current(); return read.call(rawStore, REROOT_LOCKS_META_PREFIX, 1024); }); current();
    if (names.more) fail('scope-too-large');
    if (names.names.length) {
      const markers = await Promise.all(names.names.map(name => reads.read(() => { const read = rawStore.meta; current(); return read.call(rawStore, name); })));
      const queued = new Map((await reads.read(() => { const read = rawStore.readAll; current(); return read.call(rawStore); })).outbox.filter(row => row.type === 'event').map(row => [row.ref, row]));
      current();
      if (markers.some(marker => marker !== null && decodeRerootLocksMarker(marker).some(id => { const row = queued.get(id); return row !== undefined && !outboxQuorum(row.relays ?? {}, relayIds).sent; }))) fail('removal-pending');
    }
    const issuedAt = now();
    await maintain(issuedAt);
    if (issuedAt > Number.MAX_SAFE_INTEGER - DEVICE_SETUP_CODE_SECONDS) fail('scope-too-large');
    const draw = (): Uint8Array => {
      current(); const rng = args.rng; current(); const method = rng.bytes; current(); const raw = method.call(rng, 16);
      let owned: Uint8Array | null = null;
      try {
        current(); if (!(raw instanceof Uint8Array) || byteLength(raw) !== 16) fail('invalid-local-state');
        owned = new Uint8Array(raw); resources.defer(() => { if (owned) owned.fill(0); }); current(); if (owned.length !== 16) fail('invalid-local-state'); return owned;
      } finally { if (raw instanceof Uint8Array) Uint8Array.prototype.fill.call(raw, 0); }
    };
    const id = toHex(draw()), sequence = work.loaded.index.sequence + 1, nonce = draw(), code = codec.code(sequence, nonce); nonce.fill(0);
    if (work.loaded.index.entries.some(entry => entry.id === id) || work.transcripts.some(value => value.source.qr.code === code)) fail('state-not-ready');
    const qr = encodeDeviceSetupQr({ v: 1, type: 'fathom-adult-device-setup', ...chain.pin, person, device: device.pubkey, code,
      issuedAt, expiresAt: issuedAt + DEVICE_SETUP_CODE_SECONDS, relays }, current);
    const proofBytes = utf8(JSON.stringify(chain.wires));
    let encoded: ReturnType<typeof codec.sealProof>;
    try { encoded = codec.sealProof(id, 'source', 'chain', chain.pin.head, proofBytes); } finally { proofBytes.fill(0); }
    const journal = codec.captureJournal(id, 'source', { v: 1, purpose: 'same-person-adult-device-setup', person, device: device.pubkey,
      ceremony: id, role: 'source', proofs: [encoded.proof], state: { v: 1, phase: 'issued', sequence, qr, candidate: null, binding: null, delivery: null, abort: null } });
    const index = codec.captureIndex({ ...work.loaded.index, sequence, highWater: Math.max(work.loaded.index.highWater, issuedAt),
      entries: [...work.loaded.index.entries, { id, role: 'source' }].sort((left, right) => left.id < right.id ? -1 : 1) });
    const next = [...work.loaded.journals.map(value => value.journal), journal];
    checkDeviceSetupSourceIndex(index, next.map(value => captureDeviceSetupSourceJournal(value, codec, current)), codec, current);
    const plan = prepareDeviceSetupMetadataWrite({ loaded: work.loaded, index, journals: next, meta: { ...encoded.meta, [DEVICE_SETUP_INDEX_META_NAME]: codec.sealIndex(index),
      [codec.journalName(id, 'source')]: codec.sealJournal(id, 'source', journal) }, reads, codec });
    await commit(plan.meta); current();
    const settledAt = now();
    if (settledAt < index.highWater || settledAt >= issuedAt + DEVICE_SETUP_CODE_SECONDS) {
      await work.reload();
      await maintain(settledAt); fail('state-not-ready');
    }
    const lease = leases.issued(id, sequence);
    work.expose(lease, issuedAt + DEVICE_SETUP_CODE_SECONDS, index.highWater);
    return Object.freeze({ kind: 'issued', ceremony: lease.handle, qr, expiresAt: issuedAt + DEVICE_SETUP_CODE_SECONDS, signal: lease.idle.signal });

  }, 'before-action', 'with-bound');
}
