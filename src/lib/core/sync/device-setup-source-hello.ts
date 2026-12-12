import { fromHex, utf8 } from '../bytes';
import type { Ledger } from '../model/ledger';
import { deviceCheckWords } from './device-check-words';
import { DeviceSetupMessageError, openDeviceSetupMessage } from './device-setup-message';
import { DeviceSetupMetadataError } from './device-setup-metadata';
import { captureDeviceSetupSourceJournal, checkDeviceSetupSourceIndex } from './device-setup-source-journal';
import { proveDeviceSetupSource } from './device-setup-source-proof';
import { captureDeviceSetupSourceHelloWire } from './device-setup-source-transcript';
import { withDeviceSetupSourceWork, failSourceState, type DeviceSetupSourceInput } from './device-setup-source-work';
import { prepareDeviceSetupMetadataWrite } from './device-setup-store';

export class DeviceSetupSourceHelloError extends Error {
  constructor(readonly reason: 'invalid-message' | 'competing-hello' | 'known-device') { super(reason); }
}
function invalid(): never { throw new DeviceSetupSourceHelloError('invalid-message'); }
/** A real, signed hello carrying this ceremony's code from a device that is this one, already bound or conflicting, or a member key (M4 task 6 review, F5):
 * not junk to ignore but a refusal that ends the ceremony with a plain message. Only that device could have signed it. */
function known(): never { throw new DeviceSetupSourceHelloError('known-device'); }

/** Signed hello acceptance; actual binding and root delivery require separate confirmation. */
export async function acceptDeviceSetupSourceHello(args: DeviceSetupSourceInput, input: unknown) {
  // Spec 02 §3: a wrap that does not open as a hello is not this ceremony's, whatever made it fail (too large in bytes, junk, a different message). Every
  // failure before the code matches is the plain `invalid-message` refusal, which the ceremony ignores; an abort or a closed session still propagates.
  let wire: string;
  try { wire = captureDeviceSetupSourceHelloWire(input, () => { args.scope.check(); args.check(); }); }
  catch (error) { if (error instanceof DeviceSetupMetadataError) invalid(); throw error; }
  return withDeviceSetupSourceWork(args, async work => {
    const { current, logical, caller, resources, reads, codec } = work, { device, person, snapshot, leases } = args;
    let opened: ReturnType<typeof openDeviceSetupMessage>;
    try { opened = openDeviceSetupMessage(wire, device, resources, logical); }
    catch (error) { current(); if (error instanceof DeviceSetupMessageError) invalid(); throw error; }
    current(); if (opened.kind !== 'hello') invalid();
    const select = () => work.transcripts.find(value => value.source.qr.code === opened.code);
    let selected = select();
    if (!selected || selected.source.state.phase === 'bound') return Object.freeze({ kind: 'ignored' as const });
    // Unrecognized messages cannot cause unrelated clock maintenance or retirement.
    // A recognized code still requires durable cold/expiry/rollback handling before use.
    await work.maintain(work.now()); selected = select();
    if (!selected || selected.source.state.phase === 'aborted') return Object.freeze({ kind: 'ignored' as const });
    const { journal, state, qr } = selected.source, lease = leases.byId(journal.ceremony, state.sequence);
    if (!lease) return Object.freeze({ kind: 'ignored' as const });
    const target = (ledger: Ledger): void => {
      current();
      if (opened.device === device.pubkey || ledger.devices.has(opened.device) || ledger.conflicts.has(opened.device)
        || ledger.deviceFactSeen(opened.device, person)) known();
      for (const list of [ledger.record.guardians, ledger.record.children]) for (const member of list) {
        current(); if (member.pubkey === opened.device) known();
      }
      let count = 0;
      for (const devices of Object.values(ledger.record.devices)) for (const named of devices) {
        current(); if (++count > 16384) failSourceState('scope-too-large'); if (named === opened.device) known();
      }
      current();
    };
    const save = async (next: typeof journal, proofMeta: Readonly<Record<string, string>> = {}): Promise<void> => {
      const journals = work.loaded.journals.map(value => value.journal.ceremony === journal.ceremony ? next : value.journal);
      checkDeviceSetupSourceIndex(work.loaded.index, journals.map(value => captureDeviceSetupSourceJournal(value, codec, current)), codec, current);
      const meta = { ...proofMeta, [codec.journalName(journal.ceremony, 'source')]: codec.sealJournal(journal.ceremony, 'source', next) };
      const plan = prepareDeviceSetupMetadataWrite({ loaded: work.loaded, index: work.loaded.index, journals, meta, reads, codec });
      await work.commit(plan.meta); current();
    };
    // A competing signed inner spends only the unconfirmed code, even for the same device.
    // Negative retirement does not depend on a favorable fresh root proof.
    if (state.candidate && state.candidate.inner !== opened.inner.id) {
      leases.retire(lease); current();
      await save(codec.captureJournal(journal.ceremony, 'source', { ...journal, state: { ...state, phase: 'aborted', abort: 'competing-hello' } }));
      throw new DeviceSetupSourceHelloError('competing-hello');
    }
    target(snapshot.ledger);
    const proof = await proveDeviceSetupSource({ snapshot, person, device, actual: args.actual, keyStore: args.keyStore,
      keyPrimitives: args.keyPrimitives, rawStore: args.rawStore, reads, scope: resources, check: caller }); current(); target(proof.ledger);
    await work.maintain(work.now()); selected = select();
    if (!selected || selected.source.state.phase === 'aborted' || leases.byId(journal.ceremony, state.sequence) !== lease) return Object.freeze({ kind: 'ignored' as const });
    if (!state.candidate) {
      const bytes = utf8(wire); let encoded: ReturnType<typeof codec.sealProof>;
      try { encoded = codec.sealProof(journal.ceremony, 'source', 'hello', opened.inner.id, bytes); } finally { bytes.fill(0); }
      const next = codec.captureJournal(journal.ceremony, 'source', { ...journal, proofs: [...journal.proofs, encoded.proof],
        state: { ...state, phase: 'candidate', candidate: { device: opened.device, inner: opened.inner.id } } });
      await save(next, encoded.meta);
    } else if (state.candidate.device !== opened.device) invalid();
    const settledAt = work.now();
    if (settledAt < work.loaded.index.highWater || settledAt >= qr.expiresAt) {
      await work.reload(); await work.maintain(settledAt); failSourceState('state-not-ready');
    }
    const candidate = leases.accepted(lease, opened.device, opened.inner.id);
    work.expose(lease, qr.expiresAt, work.loaded.index.highWater);
    const code = fromHex(qr.code, 16); let words: ReturnType<typeof deviceCheckWords>;
    try { words = deviceCheckWords(code, opened.device); } finally { code.fill(0); }
    current(); return Object.freeze({ kind: 'candidate' as const, candidate, ceremony: lease.handle, words, expiresAt: qr.expiresAt, signal: lease.idle.signal,
      highWater: work.loaded.index.highWater });
  }, 'explicit', 'with-bound');
}
