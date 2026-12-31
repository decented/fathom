import { itemKey, type Fathom, type Snapshot } from '../core';
import { removedUnbound } from '../core/bindings/signer-only';
import type { AcceptDeviceRecordEnvelopeResult } from '../core/sync/device-record-envelope-types';
import type { IdentityWrapToken } from '../core/session';

/** What became of one device-addressed gift wrap. `retry`: not final (a record, binding, proof or config it needs may still arrive, or the
 * session was busy), so the caller offers it again after the next change; as `too-large`, this device's own store is past what a key delivery's proof takes in, so no
 * change but a smaller store helps, and the caller offers it again at its catch-up. `done`: accepted, already held, or refused for good. */
export type WrapRoute =
  | { kind: 'done'; as: 'record' | 'epoch' | 'root' | 'setup' | 'none' }
  | { kind: 'retry'; as: 'record' | 'epoch' | 'root' | 'busy' | 'too-large'; /** Nothing but a new basis changes the verdict: not offered again under this one. */ until?: 'change' };

/** Spec 06 §5 hellos and setup material addressed to this device (task 6): true when the hook took the wrap. */
export type DeviceSetupWrapHook = (wire: string, signal: AbortSignal) => Promise<boolean>;

const BUSY = new Set(['busy', 'cancelled', 'closed', 'not-writer', 'stale-record', 'storage-error', 'no-family']);
/** Not this kind of wrap: try the next receiver. */
const OTHER = new Set(['unsupported-inner', 'invalid-envelope']);
/** The epoch opener also reads a device root delivery (an inner 4462 with `p` and `e` tags, like an epoch delivery) and refuses its `type: "root"`
 * body as `unsupported-scope`: not an epoch delivery, so it goes on to the root receiver. */
const OTHER_THAN_EPOCH = new Set([...OTHER, 'unsupported-scope']);

/**
 * Routes one kind-1059 wrap addressed to this device (spec 05 §6 receive, 04 §4–6, 06 §5–6) to the receiver that can open it, in order:
 * the family record (`acceptDeviceRecordEnvelope`), an owner-family epoch delivery (`acceptDeviceEpochEnvelope`), a device root delivery
 * (`acceptDeviceRootEnvelope`), then device setup. Each receiver opens it with the device key (no signer) and verifies it against the current
 * accepted record, which is re-read before every attempt because an accepted record changes it.
 */
export async function routeDeviceWrap(core: Fathom, wire: string, signal: AbortSignal, setup?: DeviceSetupWrapHook): Promise<WrapRoute> {
  const expected = (): string | null => core.snapshot()?.ledger.record.eventId ?? null;
  let record = expected();
  if (record === null || signal.aborted) return { kind: 'retry', as: 'busy' };
  const fromRecord = await core.acceptDeviceRecordEnvelope(wire, { expectedRecord: record, signal });
  const recordRoute = routeRecord(fromRecord);
  if (recordRoute) return recordRoute;

  record = expected();
  if (record === null || signal.aborted) return { kind: 'retry', as: 'busy' };
  const fromEpoch = await core.acceptDeviceEpochEnvelope(wire, { expectedRecord: record, signal });
  if (fromEpoch.kind === 'accepted') return { kind: 'done', as: 'epoch' };
  // Its key differs from the one stored: kept until one of the two devices is removed (04 §5).
  if (fromEpoch.kind === 'held' && fromEpoch.reason === 'key-conflict') return { kind: 'retry', as: 'epoch', until: 'change' };
  // Laid by here under its name, and offered again when that device's standing changes: it takes no place among the waiting ones.
  if (fromEpoch.kind === 'held' && fromEpoch.reason === 'sender-removed') return { kind: 'done', as: 'none' };
  if (fromEpoch.kind === 'held' || fromEpoch.kind === 'uncertain') return { kind: 'retry', as: 'epoch' };
  if (BUSY.has(fromEpoch.reason)) return { kind: 'retry', as: 'busy' };
  if (fromEpoch.reason === 'store-too-large') return { kind: 'retry', as: 'too-large' };
  // A sender or this device not yet bound here: the binding fact may still arrive.
  if (fromEpoch.reason === 'recipient-not-bound' || fromEpoch.reason === 'sender-not-bound') return { kind: 'retry', as: 'epoch' };
  if (!OTHER_THAN_EPOCH.has(fromEpoch.reason)) return { kind: 'done', as: 'none' };

  if (signal.aborted) return { kind: 'retry', as: 'busy' };
  const fromRoot = await core.acceptDeviceRootEnvelope(wire);
  if (fromRoot.ok) return { kind: 'done', as: 'root' };
  if (fromRoot.reason === 'not-writer' || fromRoot.reason === 'no-family') return { kind: 'retry', as: 'busy' };
  // Spec 04 §4, §5: a delivery can arrive before the config or record that names its root, or before the record lists its sender; it is kept and tried again after the next change.
  if (fromRoot.reason === 'not-current' || fromRoot.reason === 'sender-not-listed') return { kind: 'retry', as: 'root' };
  if (fromRoot.reason !== 'invalid-envelope') return { kind: 'done', as: 'none' };

  if (setup && !signal.aborted && await setup(wire, signal)) return { kind: 'done', as: 'setup' };
  return { kind: 'done', as: 'none' };
}

/** What a record receiver's verdict means for the wrap; null: not a record envelope, try the next receiver. */
function routeRecord(result: AcceptDeviceRecordEnvelopeResult): { kind: 'done'; as: 'record' | 'none' } | { kind: 'retry'; as: 'record' | 'busy' } | null {
  if (result.kind === 'accepted' || result.kind === 'unchanged') return { kind: 'done', as: 'record' };
  if (result.kind === 'held') return result.reason === 'newer-format' || result.reason === 'conflicting-history' ? { kind: 'done', as: 'record' } : { kind: 'retry', as: 'record' };
  if (BUSY.has(result.reason)) return { kind: 'retry', as: 'busy' };
  return OTHER.has(result.reason) ? null : { kind: 'done', as: 'none' };
}

/** What a counted identity-wrap retry waits on (spec 05 §6): the inbox parks the wrap under it after 8 tries and tries it again only when that changes. `sender`: the
 * sending device becoming bound to a root holder of the vault (a `devices` hello: that device, the sender or the new one, becoming bound; `vaultId` the member's vault); `root`: that vault's record entry, its `vault.config`, or this device holding that root; `vault`: the
 * vault appearing in the record, or this person becoming its root holder; `record`: the accepted record (a record envelope's predecessor arriving moves it). */
export type WrapDependency =
  | { on: 'binding'; device: string }
  | { on: 'entry'; child: string; entry: string }
  | { on: 'sender'; device: string; vaultId: string }
  | { on: 'root'; vaultId: string; rootFp: string }
  | { on: 'vault'; vaultId: string }
  /** A member's identity removals of the devices the record lists for them (a self-binding `devices` hello in recovery, 02 §2: `selfBindingStatus` unknown). */
  | { on: 'removals'; member: string }
  /** The accepted record listing a device the person has said no to: a later yes. */
  | { on: 'listed'; device: string }
  | { on: 'record' };
/** What became of one identity-addressed gift wrap (spec 05 §6). `retry`: not final (counted by the inbox, which backs off and parks it after 8 tries), with what
 * it waits on (`on`; none for `busy`); `aside`: parked at once, with no more tries until that changes. `stop`: the signer refused or did not answer while acting on it (a root hello's record version): the inbox counts it against
 * the wrap and ends the pass. */
export type IdentityWrapRoute =
  | { kind: 'done'; as: 'record' | 'root' | 'root-hello' | 'setup' | 'concern' | 'none' }
  | { kind: 'retry'; as: 'busy' }
  | { kind: 'retry'; as: 'record' | 'root' | 'root-hello' | 'setup' | 'concern'; on: WrapDependency; waiting?: 'root-not-held'; aside?: true }
  | { kind: 'stop' };
/** The app's halves of an identity-addressed wrap: the managing guardian's record version for a root hello (06 §5 (c)), device setup hellos (task 6). */
export interface IdentityWrapHooks {
  /** Whether the person said no to listing this device: what it asked for is then laid aside until a record version lists it (04 §6). */
  declined?(device: string): boolean;
  /** `done` once the record lists the root (or it never will from here); `retry` to keep the wrap (the record moved on, a refusal); `signer` when the signer refused
   * or did not answer (the pass ends: background work does not ask a signer that is not answering again at once). */
  rootHello?(hello: { vaultId: string; rootFp: string; n: number }, signal: AbortSignal): Promise<'done' | 'retry' | 'signer'>;
  /** A root hello refused for its number: what was begun for it goes. */
  dropRootHello?(hello: { vaultId: string; rootFp: string; n: number }): Promise<void>;
  /** Spec 06 §5 (b), (d) hellos (M4 task 6), as the signed inner event and its sender: `done` once acted on (or never will be from here), `none` when the
   * hook does not handle it (settled unread), `signer` when the signer refused or did not answer (the pass ends), or what it waits on (a counted retry). */
  setup?(inner: string, from: string, signal: AbortSignal): Promise<'done' | 'none' | 'signer' | { on: WrapDependency }>;
}

/**
 * Routes one identity-addressed wrap the Core has opened through the signer (`openIdentityWrap`, spec 05 §6) to what it carries, against the accepted record
 * re-read just before: a family record envelope (the same receiver as a device-addressed one), an identity root lock (installed like a device root delivery),
 * a root hello (judged by the Core; the managing guardian's record version is the `rootHello` hook's), or a device setup hello (the `setup` hook, task 6).
 * Nothing here asks the signer again: a wrap that must wait keeps its token and is judged again after the next change.
 */
export async function routeIdentityWrap(core: Fathom, token: IdentityWrapToken, signal: AbortSignal, hooks: IdentityWrapHooks = {}): Promise<IdentityWrapRoute> {
  const record = core.snapshot()?.ledger.record.eventId ?? null;
  if (record === null || signal.aborted) return { kind: 'retry', as: 'busy' };
  const accepted = await core.acceptIdentityWrap(token, { expectedRecord: record, signal });
  switch (accepted.kind) {
    case 'busy': return { kind: 'retry', as: 'busy' };
    case 'none': return { kind: 'done', as: 'none' };
    case 'record': {
      const routed = routeRecord(accepted.result) ?? { kind: 'done', as: 'none' };
      // A record waiting for its predecessor: that arriving moves the accepted record.
      return routed.kind === 'retry' && routed.as === 'record' ? { kind: 'retry', as: 'record', on: { on: 'record' } } : routed as IdentityWrapRoute;
    }
    case 'root': {
      const result = accepted.result, lock = accepted.lock;
      if (result.ok) return { kind: 'done', as: 'root' };
      if (result.reason === 'not-writer' || result.reason === 'no-family') return { kind: 'retry', as: 'busy' };
      // Malformed, or this device is signer-only (02 §3: it holds no roots): discarded, never parked.
      if (result.reason === 'invalid-envelope' || result.reason === 'signer-only') return { kind: 'done', as: 'none' };
      // Spec 04 §4: a root can arrive before the config or record that names it; a binding (this device's, the sender's) or the vault's record entry can still
      // arrive or settle, so every judged refusal is a counted retry (the inbox parks it after 8), never settled at once; each says what it waits on.
      const on: WrapDependency = result.reason === 'sender-not-a-root-holder' ? { on: 'sender', device: lock.from, vaultId: lock.vaultId }
        : result.reason === 'not-current' ? { on: 'root', vaultId: lock.vaultId, rootFp: lock.rootFp }
        : result.reason === 'unknown-vault' || result.reason === 'not-a-root-holder' ? { on: 'vault', vaultId: lock.vaultId } : { on: 'record' };
      return { kind: 'retry', as: 'root', on };
    }
    case 'root-hello': {
      const verdict = accepted.verdict, hello = accepted.hello;
      // The sender's binding, the successor note or the root's own lock may still arrive; anything else (not managing, already listed, not newer, a number no root can have) is settled.
      // A hello waiting for its root's lock says so: the inbox judges it once more in the same pass if a root is installed meanwhile.
      if (!verdict.ok) {
        if (verdict.reason === 'root-not-held') return { kind: 'retry', as: 'root-hello', on: { on: 'root', vaultId: hello.vaultId, rootFp: hello.rootFp }, waiting: 'root-not-held' };
        if (verdict.reason === 'root-not-named') return { kind: 'retry', as: 'root-hello', on: { on: 'root', vaultId: hello.vaultId, rootFp: hello.rootFp } };
        // Kept until a record version lists the device; the person isn't asked for its sake.
        // After a no it is laid aside, and opened once more only if the device is listed after all.
        if (verdict.reason === 'sender-not-listed') return hooks.declined?.(hello.from) ? { kind: 'retry', as: 'root-hello', on: { on: 'listed', device: hello.from }, aside: true } : { kind: 'retry', as: 'root-hello', on: { on: 'record' } };
        if (verdict.reason === 'sender-not-a-root-holder') return { kind: 'retry', as: 'root-hello', on: { on: 'sender', device: hello.from, vaultId: hello.vaultId } };
        if (verdict.reason === 'too-high') await hooks.dropRootHello?.({ vaultId: hello.vaultId, rootFp: hello.rootFp, n: hello.n }).catch(() => undefined);
        return { kind: 'done', as: 'root-hello' };
      }
      // The managing guardian's record version waits (the record moved on, a refusal): the next accepted record.
      if (!hooks.rootHello || signal.aborted) return { kind: 'retry', as: 'root-hello', on: { on: 'record' } };
      const outcome = await hooks.rootHello({ vaultId: verdict.vaultId, rootFp: verdict.rootFp, n: verdict.n }, signal);
      return outcome === 'done' ? { kind: 'done', as: 'root-hello' } : outcome === 'signer' ? { kind: 'stop' } : { kind: 'retry', as: 'root-hello', on: { on: 'record' } };
    }
    case 'concern':
      if (accepted.decision === 'await-entry') return { kind: 'retry', as: 'concern', on: { on: 'entry', child: accepted.child, entry: accepted.entry } };
      if (accepted.decision === 'await-binding') return { kind: 'retry', as: 'concern', on: { on: 'binding', device: accepted.device } };
      return { kind: 'done', as: 'concern' };
    case 'setup': {
      if (!hooks.setup || signal.aborted) return { kind: 'done', as: 'none' };
      // A `devices` hello can arrive before the sender's or the new device's `device` fact: kept, and judged again when that binding changes.
      const outcome = await hooks.setup(accepted.inner, accepted.from, signal);
      return outcome === 'done' ? { kind: 'done', as: 'setup' } : outcome === 'none' ? { kind: 'done', as: 'none' } : outcome === 'signer' ? { kind: 'stop' }
        : { kind: 'retry', as: 'setup', on: outcome.on };
    }
  }
}

/** NIP-59 wraps carry a created_at up to two days in the past, so a wrap read (device- or identity-addressed, spec 05 §6) reaches this much further back. */
export const WRAP_OVERLAP_SEC = 3 * 24 * 3600;

/** Wraps kept for another try after the next change (bounded: oldest dropped first; the live lane's 3-day window fetches them again on the next start). */
export const MAX_PENDING_WRAPS = 256;
/** At most this many refusals for this device's size a catch-up pass, as each reads the whole store. */
export const REFUSED_WRAPS_PER_PASS = 8;
/** A held wrap is offered at most this many times while the accepted record, vault configs, key access and device bindings stay the same (a change resets the count). */
export const MAX_WRAP_ATTEMPTS = 8;

/** Each device binding's device, person, binding fact and cut, and the devices removed here that nothing binds, sorted: a re-bind, a removal or a new device changes it, even when the number of bindings stays the same. */
export function boundDevicesKey(snapshot: Snapshot): string[] {
  return [...snapshot.ledger.devices.values()].map(value => JSON.stringify([value.device, value.person, value.bindingFactId, value.cut])).sort().concat(removedUnbound(snapshot.ledger));
}

/** What a held wrap's verdict or a re-root proof can turn on: the accepted record, each listed vault's folded `vault.config` (a successor note names a new root,
 * spec 06 §6) and the key access revision. */
export function wrapBasis(snapshot: Snapshot | null, keyAccessRevision: string): string {
  if (!snapshot) return '';
  const record = snapshot.ledger.record;
  const configs = record.vaults.map(vault => snapshot.model.items.get(itemKey(vault.pubkey, vault.vaultId, 'vault.config'))?.result.state?.factIds ?? null);
  return JSON.stringify([record.eventId, keyAccessRevision, configs]);
}
