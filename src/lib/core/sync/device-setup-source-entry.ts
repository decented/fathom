import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { CheckDeviceSetupSourceResult, ReadDeviceSetupSourcePacketResult, InspectDeviceSetupSourcePreparationsResult, AcceptDeviceSetupSourceHelloResult, CancelDeviceSetupSourceResult, ConfirmDeviceSetupSourceResult, KnownDeviceSetupSourceDurable, DeviceSetupSourceExposed, DeviceSetupSourceRefusal, DeviceSetupSourceResult, IssueDeviceSetupSourceOptions, IssueDeviceSetupSourceResult, StageDeviceSetupSourceOptions, StageDeviceSetupSourceResult } from './device-setup-source-types';

type SourceAction = { readonly kind: 'packet'; readonly fact: string } | { readonly kind: 'preparations' } | { readonly kind: 'check' } | { readonly kind: 'issue' } | { readonly kind: 'hello'; readonly wire: unknown } | { readonly kind: 'cancel'; readonly ceremony: unknown } | { readonly kind: 'confirm'; readonly candidate: unknown } | { readonly kind: 'stage'; readonly fact: string; readonly maxWraps: number };
interface SourceEntryDeps {
  readonly scopes: Set<OpeningScope>;
  open(): boolean; writable(): boolean; snapshot(): Snapshot | null; revision(): string;
  /** Owns actual native writer, cold import and every dispatched promise/drain. */
  run(action: SourceAction, scope: OpeningScope, check: () => void, hooks: { known(result: KnownDeviceSetupSourceDurable): void; adopted(): void }): Promise<DeviceSetupSourceResult>;
  expose(result: DeviceSetupSourceExposed, check: () => void): void;
  retire(result: DeviceSetupSourceExposed): void;
  refusal(error: unknown): DeviceSetupSourceRefusal;
}
class SourceEntryError extends Error {
  constructor(readonly reason: DeviceSetupSourceRefusal) { super(reason); }
}
function fail(reason: DeviceSetupSourceRefusal): never { throw new SourceEntryError(reason); }

/** Small eager admission boundary; register and pin before touching caller-owned options. */
export function createDeviceSetupSourceEntry(deps: SourceEntryDeps) {
  let busy = false;
  function enter(action: { readonly kind: 'packet'; readonly fact: string }, input?: IssueDeviceSetupSourceOptions): Promise<ReadDeviceSetupSourcePacketResult>;
  function enter(action: { readonly kind: 'preparations' }, input?: IssueDeviceSetupSourceOptions): Promise<InspectDeviceSetupSourcePreparationsResult>;
  function enter(action: { readonly kind: 'check' }, input?: IssueDeviceSetupSourceOptions): Promise<CheckDeviceSetupSourceResult>;
  function enter(action: { readonly kind: 'issue' }, input?: IssueDeviceSetupSourceOptions): Promise<IssueDeviceSetupSourceResult>;
  function enter(action: { readonly kind: 'hello'; readonly wire: unknown }, input?: IssueDeviceSetupSourceOptions): Promise<AcceptDeviceSetupSourceHelloResult>;
  function enter(action: { readonly kind: 'cancel'; readonly ceremony: unknown }, input?: IssueDeviceSetupSourceOptions): Promise<CancelDeviceSetupSourceResult>;
  function enter(action: { readonly kind: 'confirm'; readonly candidate: unknown }, input?: IssueDeviceSetupSourceOptions): Promise<ConfirmDeviceSetupSourceResult>;
  function enter(action: { readonly kind: 'stage'; readonly fact: string; readonly maxWraps: number }, input?: StageDeviceSetupSourceOptions): Promise<StageDeviceSetupSourceResult>;
  async function enter(action: SourceAction, input: StageDeviceSetupSourceOptions = {}): Promise<DeviceSetupSourceResult> {
    if (busy) return { kind: 'refused', reason: 'busy' };
    busy = true;
    const scope = new OpeningScope(); deps.scopes.add(scope);
    let snapshot: Snapshot | null = null, revision = '', pinned = false, reading = false, cancelled = false;
    let detach = (): void => {}, result: DeviceSetupSourceResult | null = null;
    let known: KnownDeviceSetupSourceDurable | null = null;
    const authority = (): void => {
      if (!deps.open()) fail('closed'); if (!deps.writable()) fail('not-writer');
      if (cancelled) fail('cancelled'); if (scope.signal.aborted) fail('stale-scope');
    };
    const check = (): void => {
      authority();
      if (pinned && (deps.snapshot() !== snapshot || deps.revision() !== revision)) fail('stale-scope');
    };
    const refusal = (error: unknown): DeviceSetupSourceResult => {
      let reason = error instanceof SourceEntryError ? error.reason : reading ? 'invalid-options' as const : deps.refusal(error);
      try { check(); } catch (current) { if (current instanceof SourceEntryError) reason = current.reason; }
      return { kind: 'refused', reason };
    };
    try {
      check(); snapshot = deps.snapshot(); revision = deps.revision(); pinned = true; check(); if (!snapshot) fail('no-family');
      if (action.kind === 'hello' && (typeof action.wire !== 'string' || action.wire.length > 262144)) fail('invalid-message');
      if ((action.kind === 'stage' || action.kind === 'packet') && (typeof action.fact !== 'string' || !/^[0-9a-f]{64}$/.test(action.fact))) fail('invalid-options');
      reading = true;
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid-options');
      const keys = Reflect.ownKeys(input); check(); if (keys.length > (action.kind === 'stage' ? 2 : 1) || keys.some(key => key !== 'signal' && !(action.kind === 'stage' && key === 'maxWraps'))) fail('invalid-options');
      if (action.kind === 'stage') {
        const max = input.maxWraps; check();
        if (max !== undefined && (!Number.isSafeInteger(max) || max < 1 || max > 32)) fail('invalid-options');
        action = { ...action, maxWraps: max ?? 8 };
      }
      const signal = input.signal; check();
      if (signal !== undefined) {
        if (!signal || typeof signal !== 'object') fail('invalid-options');
        const add = signal.addEventListener; check(); const remove = signal.removeEventListener; check(); const aborted = signal.aborted; check();
        if (typeof add !== 'function' || typeof remove !== 'function' || typeof aborted !== 'boolean') fail('invalid-options');
        const abort = (): void => { cancelled = true; scope.cancel(); };
        if (aborted) { abort(); check(); }
        detach = () => remove.call(signal, 'abort', abort);
        add.call(signal, 'abort', abort, { once: true }); check();
        const after = signal.aborted; check(); if (typeof after !== 'boolean') fail('invalid-options'); if (after) { abort(); check(); }
      }
      reading = false; check(); result = await deps.run(action, scope, check, {
        known(value) { known = value; },
        adopted() { authority(); snapshot = deps.snapshot(); revision = deps.revision(); check(); },
      }); if (result.kind === 'bound' || result.kind === 'staged') known = result; if (!known) check();
    } catch (error) { if (result && (result.kind === 'issued' || result.kind === 'candidate')) deps.retire(result); result = known ?? refusal(error); }
    // Detach hostile caller callbacks while busy and while session hooks still own scope.
    // Then make the final public handoff check without another await or caller callback.
    try {
      try { detach(); } catch { /* listener cleanup cannot retain the operation */ }
      if (result?.kind === 'preparations' || result?.kind === 'packet') check();
      if (result && (result.kind === 'issued' || result.kind === 'candidate')) { check(); deps.expose(result, check); }
      return known ?? result ?? { kind: 'refused', reason: 'storage-error' };
    } catch (error) { if (result && (result.kind === 'issued' || result.kind === 'candidate')) deps.retire(result); return known ?? refusal(error); }
    finally { if (!scope.signal.aborted) scope.finish(); deps.scopes.delete(scope); busy = false; }
  }
  return { packet: (fact: string, input?: IssueDeviceSetupSourceOptions) => enter({ kind: 'packet', fact }, input),
    inspect: (input?: IssueDeviceSetupSourceOptions) => enter({ kind: 'preparations' }, input),
    check: (input?: IssueDeviceSetupSourceOptions) => enter({ kind: 'check' }, input),
    issue: (input?: IssueDeviceSetupSourceOptions) => enter({ kind: 'issue' }, input),
    hello: (wire: unknown, input?: IssueDeviceSetupSourceOptions) => enter({ kind: 'hello', wire }, input),
    cancel: (ceremony: unknown, input?: IssueDeviceSetupSourceOptions) => enter({ kind: 'cancel', ceremony }, input),
    confirm: (candidate: unknown, input?: IssueDeviceSetupSourceOptions) => enter({ kind: 'confirm', candidate }, input),
    stage: (fact: string, input?: StageDeviceSetupSourceOptions) => enter({ kind: 'stage', fact, maxWraps: 8 }, input) };
}
