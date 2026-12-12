import { captureDeviceSetupSourceJournal, checkDeviceSetupSourceIndex } from './device-setup-source-journal';
import { prepareDeviceSetupMetadataWrite } from './device-setup-store';
import { withDeviceSetupSourceWork, type DeviceSetupSourceInput } from './device-setup-source-work';

/** Retired handles retain only negative scalar identity, never positive lease authority. */
export async function cancelDeviceSetupSource(args: DeviceSetupSourceInput, handle: unknown) {
  args.scope.check(); args.check();
  const identity = args.leases.identifyCeremony(handle);
  if (!identity) return Object.freeze({ kind: 'ignored' as const });
  return withDeviceSetupSourceWork(args, async work => {
    const select = () => work.transcripts.find(value => value.source.journal.ceremony === identity.id
      && value.source.state.sequence === identity.sequence);
    const first = select(); if (!first || first.source.state.phase === 'bound') return Object.freeze({ kind: 'ignored' as const });
    await work.maintain(work.now());
    const selected = select();
    if (!selected || selected.source.state.phase === 'bound') return Object.freeze({ kind: 'ignored' as const });
    const { journal, state } = selected.source;
    if (state.phase === 'aborted') return Object.freeze({ kind: 'cancelled' as const });
    const lease = args.leases.byId(identity.id, identity.sequence);
    if (lease) args.leases.retire(lease);
    work.current();
    const next = work.codec.captureJournal(identity.id, 'source', { ...journal, state: { ...state, phase: 'aborted', abort: 'cancelled' } });
    const journals = work.loaded.journals.map(value => value.journal.ceremony === identity.id ? next : value.journal);
    checkDeviceSetupSourceIndex(work.loaded.index, journals.map(value => captureDeviceSetupSourceJournal(value, work.codec, work.current)), work.codec, work.current);
    const meta = { [work.codec.journalName(identity.id, 'source')]: work.codec.sealJournal(identity.id, 'source', next) };
    const plan = prepareDeviceSetupMetadataWrite({ loaded: work.loaded, index: work.loaded.index, journals, meta, reads: work.reads, codec: work.codec });
    await work.commit(plan.meta);
    return Object.freeze({ kind: 'cancelled' as const });
  }, 'explicit', 'with-bound');
}
