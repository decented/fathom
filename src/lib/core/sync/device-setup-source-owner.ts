import { readDeviceSetupSourcePacket } from './device-setup-source-packet';
import { DeviceSetupSourceStateError } from './device-setup-source-work';
import { inspectDeviceSetupSourcePreparations } from './device-setup-source-preparations';
import { keychainDidNotAnswer } from './device-setup-failure';
import { DeviceSetupChainError } from './device-setup-chain';
import { DeviceSetupMetadataError } from './device-setup-metadata';
import { DEVICE_SETUP_CODE_SECONDS, DeviceSetupQrError } from './device-setup-qr';
import { DeviceSetupRootPlanError } from './device-setup-root-plan';
import { DeviceSetupHistoryClosureError } from './device-setup-history-closure';
import { DeviceSetupConfigClaimsError } from './device-setup-config-claims';
import { DeviceSetupSourceJournalError } from './device-setup-source-journal';
import { EpochTrialHold } from './epoch-trial';
import { confirmDeviceSetupSource } from './device-setup-source-confirm';
import { stageDeviceSetupSource } from './device-setup-source-stage';
import { cancelDeviceSetupSource } from './device-setup-source-cancel';
import { acceptDeviceSetupSourceHello, DeviceSetupSourceHelloError } from './device-setup-source-hello';
import { DeviceSetupMessageError } from './device-setup-message';
import { createDeviceSetupSourceLeases, type SourceLeaseContext } from './device-setup-source-leases';
import { checkDeviceSetupSource, DeviceSetupSourceIssueError, issueDeviceSetupSource } from './device-setup-source-issue';
import { DeviceSetupSourceProofError } from './device-setup-source-proof';
import type { CheckDeviceSetupSourceResult, ReadDeviceSetupSourcePacketResult, InspectDeviceSetupSourcePreparationsResult, AcceptDeviceSetupSourceHelloResult, CancelDeviceSetupSourceResult, ConfirmDeviceSetupSourceResult, DeviceSetupSourceExposed, DeviceSetupSourceRefusal, IssueDeviceSetupSourceResult, StageDeviceSetupSourceResult } from './device-setup-source-types';

function reason(error: unknown): DeviceSetupSourceRefusal {
  if (error instanceof DeviceSetupSourceIssueError || error instanceof DeviceSetupSourceProofError
    || error instanceof DeviceSetupRootPlanError || error instanceof DeviceSetupMetadataError || error instanceof DeviceSetupHistoryClosureError
    || error instanceof DeviceSetupConfigClaimsError || error instanceof DeviceSetupSourceJournalError) return error.reason;
  if (error instanceof EpochTrialHold) return 'state-not-ready';
  if (error instanceof DeviceSetupSourceHelloError || error instanceof DeviceSetupMessageError) return error.reason;
  if (error instanceof DeviceSetupChainError || error instanceof DeviceSetupQrError) return error.reason === 'scope-too-large' ? error.reason : 'invalid-local-state';
  return keychainDidNotAnswer(error) ? 'keychain' : 'storage-error';
}

/** Cold, session-private owner. Its idle capabilities outlive individual writer invocations;
 * issuance/hello grant no binding authority; explicit confirmation owns the atomic binding.
 * Root delivery requires a separate fresh operation. */
export function createDeviceSetupSourceOwner(context: () => SourceLeaseContext | null) {
  const leases = createDeviceSetupSourceLeases(context);
  const issued = new WeakMap<DeviceSetupSourceExposed, { clock: Parameters<typeof issueDeviceSetupSource>[0]['clock']; highWater: number }>();
  return {
    revoke: () => leases.revoke(),
    retire: (result: DeviceSetupSourceExposed): void => { const lease = leases.ceremony(result.ceremony); if (lease) leases.retire(lease); },
    async packet(args: Omit<Parameters<typeof readDeviceSetupSourcePacket>[0], 'leases'>, fact: string): Promise<ReadDeviceSetupSourcePacketResult> {
      try { return await readDeviceSetupSourcePacket({ ...args, leases }, fact); }
      catch (error) { args.check(); return { kind: 'refused', reason: error instanceof DeviceSetupSourceStateError ? error.reason : reason(error) }; }
    },
    async inspect(args: Omit<Parameters<typeof inspectDeviceSetupSourcePreparations>[0], 'leases'>): Promise<InspectDeviceSetupSourcePreparationsResult> {
      try { return Object.freeze({ kind: 'preparations', items: await inspectDeviceSetupSourcePreparations({ ...args, leases }) }); }
      catch (error) { args.check(); return { kind: 'refused', reason: reason(error) }; }
    },
    async check(args: Omit<Parameters<typeof checkDeviceSetupSource>[0], 'leases'>): Promise<CheckDeviceSetupSourceResult> {
      try { return await checkDeviceSetupSource({ ...args, leases }); }
      catch (error) { args.check(); return { kind: 'refused', reason: reason(error), ...(error instanceof DeviceSetupSourceProofError && error.removed !== undefined ? { removed: error.removed } : {}) }; }
    },
    async issue(args: Omit<Parameters<typeof issueDeviceSetupSource>[0], 'leases'>): Promise<IssueDeviceSetupSourceResult> {
      try {
        const result = await issueDeviceSetupSource({ ...args, leases });
        issued.set(result, { clock: args.clock, highWater: result.expiresAt - DEVICE_SETUP_CODE_SECONDS }); return result;
      } catch (error) { args.check(); return { kind: 'refused', reason: reason(error) }; }
    },
    async hello(args: Omit<Parameters<typeof issueDeviceSetupSource>[0], 'leases'>, wire: unknown): Promise<AcceptDeviceSetupSourceHelloResult> {
      try {
        const result = await acceptDeviceSetupSourceHello({ ...args, leases }, wire);
        if (result.kind !== 'candidate') return result;
        const view = Object.freeze({ kind: result.kind, ceremony: result.ceremony, candidate: result.candidate, words: result.words,
          expiresAt: result.expiresAt, signal: result.signal });
        issued.set(view, { clock: args.clock, highWater: result.highWater }); return view;
      } catch (error) { args.check(); return { kind: 'refused', reason: reason(error) }; }
    },
    async cancel(args: Omit<Parameters<typeof issueDeviceSetupSource>[0], 'leases'>, ceremony: unknown): Promise<CancelDeviceSetupSourceResult> {
      try { return await cancelDeviceSetupSource({ ...args, leases }, ceremony); }
      catch (error) { args.check(); return { kind: 'refused', reason: reason(error) }; }
    },
    async confirm(args: Omit<Parameters<typeof confirmDeviceSetupSource>[0], 'leases'>, candidate: unknown): Promise<ConfirmDeviceSetupSourceResult> {
      try { return await confirmDeviceSetupSource({ ...args, leases }, candidate); }
      catch (error) { args.check(); return { kind: 'refused', reason: reason(error) }; }
    },
    async stage(args: Omit<Parameters<typeof stageDeviceSetupSource>[0], 'leases'>, fact: string, maxWraps: number): Promise<StageDeviceSetupSourceResult> {
      try { return await stageDeviceSetupSource({ ...args, leases }, fact, maxWraps); }
      catch (error) { args.check(); return { kind: 'refused', reason: reason(error) }; }
    },
    /** Last synchronous fence at the actual public handoff, after caller-listener cleanup. */
    expose(result: DeviceSetupSourceExposed, check: () => void): void {
      try {
        check(); const entry = issued.get(result); if (!entry || !leases.ceremony(result.ceremony)) throw new DeviceSetupSourceIssueError('state-not-ready');
        const method = entry.clock.nowSeconds; check(); const now = method.call(entry.clock); check();
        if (!Number.isSafeInteger(now) || now < 0) throw new DeviceSetupSourceIssueError('invalid-local-state');
        if (now < entry.highWater) { leases.revoke(); throw new DeviceSetupSourceIssueError('clock-rollback'); }
        if (now >= result.expiresAt || !leases.ceremony(result.ceremony)) throw new DeviceSetupSourceIssueError('state-not-ready');
        if (result.kind === 'candidate' && leases.candidate(result.candidate) !== leases.ceremony(result.ceremony)) throw new DeviceSetupSourceIssueError('state-not-ready');
        check();
      } catch (error) { const lease = leases.ceremony(result.ceremony); if (lease) leases.retire(lease); throw error; }
    },
    refusal: reason,
  };
}
