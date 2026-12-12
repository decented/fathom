import type { DeviceSetupInputCollect, DeviceSetupTargetCollectionPorts } from '../../app/device-setup-target-collection';
import type { DeviceSetupHelloSend, DeviceSetupTargetHelloTransferPorts } from '../../app/device-setup-target-hello-transfer';
import { readDeviceSetupTargetRelayContext, type DeviceSetupTargetRelayContext } from '../../app/device-setup-target-relay-context';
import { OpeningScope, openingAborted } from '../../core/opening';
import { deviceSetupAuth } from '../../core/sync/device-setup-auth';
import type { DeviceSetupIndexPart } from '../../core/sync/device-setup-index';
import { openDeviceSetupMessage } from '../../core/sync/device-setup-message';
import type { RelayAuthResult } from '../../core/sync/device-auth';
import type { DeviceSetupTargetHelloPorts } from '../../app/device-setup-target-hello';
import type { DeviceDb } from '../../app/device-db';
import type { DeviceSetupTargetPorts } from '../../app/device-setup-target';
import type { DeviceSetupTargetResumePorts } from '../../app/device-setup-target-resume';
import type { DeviceSetupTargetPrepareConnectedPorts } from '../../app/device-setup-target-inspect';
import type { DeviceSetupTargetInstallConnectedPorts } from '../../app/device-setup-target-install';
import type { DeviceSetupTargetCompleteConnectedPorts } from '../../app/device-setup-target-complete';
import type { DeviceSetupTargetRetireConnectedPorts } from '../../app/device-setup-target-retire';
import { SIGNER_RELAYS } from '../../app/signer-relays';
import type { Clock, Locks, Rng } from '../../core/ports';
import { pairDeviceSetupSigner, reconnectDeviceSetupSigner } from '../../platform/browser/device-setup-signer';
import type { ProfileKeyStore, DeviceSetupExistingKeyStore } from '../../platform/browser/keystore';
import { checkAllowAlways } from '../../platform/browser/signer';
import { probeDeviceSetupStore } from '../../platform/idb/device-setup-fresh-store';
import { claimDeviceSetupTargetStore } from '../../platform/idb/device-setup-target-store';
import { withExistingDeviceSetupStore, withExistingDeviceSetupJournalStore, withExistingDeviceSetupCompletionStore } from '../../platform/idb/device-setup-existing-store';
import { migrateDeviceSetupTargetSeed } from '../../platform/idb/device-setup-seed-migration';
import { stageDeviceSetupInitialHello } from '../../platform/idb/device-setup-hello-stage';
import { clearDeviceSetupReservation } from '../../platform/browser/device-setup-clear-reservation';

/** Closed browser initialization ports, loaded by the composition root only after
 * a completed camera scan. No ordinary open/create fallback, backend or relay hint
 * from the scanned QR can replace the exact native claim or Signet relay list. */
export function deviceSetupTargetPorts(deps: {
  db: DeviceDb; locks: Locks; rng: Rng; clock: Clock; factory: IDBFactory; origin: string;
  keyStoreFor(profile: string): ProfileKeyStore;
}): DeviceSetupTargetPorts {
  const { db, locks, rng, clock, factory, origin, keyStoreFor } = deps;
  return Object.freeze({
    db, locks, rng, clock,
    keyStoreFor: (profile: string) => keyStoreFor.call(deps, profile),
    probeStore: (device: string) => probeDeviceSetupStore(factory, device),
    claimStore: (device: string, meta: Readonly<Record<string, string>>, claimed: () => void, check: () => void) =>
      claimDeviceSetupTargetStore({ factory, device, meta, claimed, check }),
    pairSigner: (args: Parameters<DeviceSetupTargetPorts['pairSigner']>[0]) =>
      pairDeviceSetupSigner({ ...args, relays: SIGNER_RELAYS, origin }),
    checkAllowAlways,
  });
}

/** Exact existing target only; reconnect never falls back to pairing, repair or ordinary open. */
export function deviceSetupTargetResumePorts(deps: {
  db: DeviceDb; locks: Locks; rng: Rng; clock: Clock; factory: IDBFactory;
  keyStoreFor(profile: string): DeviceSetupExistingKeyStore;
}): DeviceSetupTargetResumePorts {
  const { db, locks, rng, clock, factory, keyStoreFor } = deps;
  const ports: DeviceSetupTargetResumePorts = {
    db, locks, rng, clock,
    keyStoreFor: (profile: string) => keyStoreFor.call(deps, profile),
    probeStore: (device: string) => probeDeviceSetupStore(factory, device),
    claimStore: (device: string, meta: Readonly<Record<string, string>>, claimed: () => void, check: () => void) =>
      claimDeviceSetupTargetStore({ factory, device, meta, claimed, check }),
    withStore: (device, work, check) => withExistingDeviceSetupStore({ factory, device, work, check }),
    migrateStore: (device, version, meta, migrated, check) => migrateDeviceSetupTargetSeed({ factory, device, version, meta, migrated, check }),
    stageHello: (device, meta, event, queue, staged, check) => stageDeviceSetupInitialHello({ factory, device, meta, event, queue, staged, check }),
    connectSigner: args => reconnectDeviceSetupSigner(args),
    checkAllowAlways,
  };
  return Object.freeze(ports);
}

type PhaseDeps = {
  db: DeviceDb; locks: Locks; rng: Rng; factory: IDBFactory;
  keyStoreFor(profile: string): DeviceSetupExistingKeyStore;
};
function phaseBase(deps: PhaseDeps) {
  const { db, locks, rng, keyStoreFor } = deps;
  return { db, locks, rng, keyStoreFor: (profile: string) => keyStoreFor.call(deps, profile), connectSigner: reconnectDeviceSetupSigner };
}
/** Closed production phase ports. The kernel owns the exact real writers and
 * obtains only the actual stored URI through its original metered key reader.
 * No arbitrary signer, fresh pairing, ordinary unlock or open fallback enters. */
export function deviceSetupTargetPreparePorts(deps: PhaseDeps): DeviceSetupTargetPrepareConnectedPorts {
  const factory = deps.factory;
  return Object.freeze({ ...phaseBase(deps),
    withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory, device, work, check }),
  } satisfies DeviceSetupTargetPrepareConnectedPorts);
}
export function deviceSetupTargetInstallPorts(deps: PhaseDeps): DeviceSetupTargetInstallConnectedPorts {
  const factory = deps.factory;
  return Object.freeze({ ...phaseBase(deps),
    withStore: (device, work, check) => withExistingDeviceSetupStore({ factory, device, work, check }),
  } satisfies DeviceSetupTargetInstallConnectedPorts);
}
export function deviceSetupTargetCompletePorts(deps: PhaseDeps): DeviceSetupTargetCompleteConnectedPorts {
  const factory = deps.factory;
  return Object.freeze({ ...phaseBase(deps),
    withStore: (device, work, check) => withExistingDeviceSetupCompletionStore({ factory, device, work, check }),
  } satisfies DeviceSetupTargetCompleteConnectedPorts);
}
export function deviceSetupTargetRetirePorts(deps: PhaseDeps): DeviceSetupTargetRetireConnectedPorts {
  const factory = deps.factory;
  return Object.freeze({ ...phaseBase(deps),
    withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory, device, work, check }),
    clearReservation: (expected, cleared, check) => clearDeviceSetupReservation({ factory, expected, cleared, check }),
  } satisfies DeviceSetupTargetRetireConnectedPorts);
}

/** Existing native data reader only. The composition root supplies no signer,
 * RNG, key-store creator or wire destination to this operation. */
export function deviceSetupTargetHelloPorts(deps: DeviceSetupTargetHelloPorts): DeviceSetupTargetHelloPorts {
  const { db, factory, strings, locks, clock } = deps;
  return Object.freeze({ db, factory, strings, locks, clock });
}

/** Answers a relay's AUTH for the pending new device with its own key (02 §3, 05 §6; M4 task 6), reading that key under the native owners only when a relay
 * first asks, then holding a copy until `close`, which wipes it. */
function lazyDeviceSetupAuth(native: DeviceSetupTargetHelloPorts, profile: string, reservation: string) {
  let context: Promise<DeviceSetupTargetRelayContext> | null = null, closed = false;
  return {
    async authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult> {
      if (closed) return { kind: 'unavailable', reason: 'closed' };
      const reading = context ??= readDeviceSetupTargetRelayContext(native, profile, reservation, { scope: new OpeningScope(), check() { if (closed) throw openingAborted(); } });
      let value: DeviceSetupTargetRelayContext;
      // A failed key read is not kept: the next AUTH reads again (F5 of the task-6 review).
      try { value = await reading; } catch { if (context === reading) context = null; return { kind: 'unavailable', reason: closed || signal.aborted ? 'cancelled' : 'unbound-device' }; }
      if (closed) return { kind: 'unavailable', reason: 'closed' };
      return deviceSetupAuth(value.device, () => native.clock.nowSeconds())(input, signal);
    },
    async close(): Promise<void> { closed = true; const value = await context?.catch(() => null); value?.device.secretKey.fill(0); },
  };
}

/** Fixed Root-captured ciphertext callback, never a command-selected backend. */
export function deviceSetupTargetHelloTransferPorts(deps: DeviceSetupTargetHelloPorts, transport: Readonly<{ send: DeviceSetupHelloSend }>): DeviceSetupTargetHelloTransferPorts {
  const native = deviceSetupTargetHelloPorts(deps), dispatch = transport.send;
  return Object.freeze({ ...native, send: async (input: Parameters<DeviceSetupTargetHelloTransferPorts['send']>[0]) => {
    const auth = lazyDeviceSetupAuth(native, input.profile, input.reservation);
    try { await dispatch.call(undefined, Object.freeze({ wire: input.wire, relays: input.relays, signal: input.signal, authenticate: auth.authenticate })); }
    finally { await auth.close(); }
  } });
}

/** Root-fixed input-only collector. It receives no native backend, proof or key bytes: before it runs, the pending device's key, source and QR relays are
 * read under the native owners (released again), and the collector gets only the new device's AUTH and an index opener over that key (M4 task 6), both
 * dead and the key copy wiped once it settles. */
export function deviceSetupTargetInputPorts(deps: DeviceSetupTargetHelloPorts, input: Readonly<{ collect: DeviceSetupInputCollect }>): DeviceSetupTargetCollectionPorts {
  const native = deviceSetupTargetHelloPorts(deps), collect = input.collect;
  return Object.freeze({ ...native, collect: async (args: Parameters<DeviceSetupTargetCollectionPorts['collect']>[0]) => {
    const scope = new OpeningScope(args.signal), context = await readDeviceSetupTargetRelayContext(native, args.profile, args.reservation, { scope, check() {} });
    let live = true;
    try {
      const auth = deviceSetupAuth(context.device, () => native.clock.nowSeconds());
      const authenticate = (request: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult> =>
        live ? auth(request, signal) : Promise.resolve({ kind: 'unavailable', reason: 'closed' });
      const open = (wire: string): DeviceSetupIndexPart | null => {
        if (!live || typeof wire !== 'string') return null;
        const opening = new OpeningScope();
        try {
          const opened = openDeviceSetupMessage(wire, context.device, opening, () => { if (!live) throw openingAborted(); });
          if (opened.kind !== 'index' || opened.sender !== context.source) return null;
          return Object.freeze({ packet: opened.packet, part: opened.part, parts: opened.parts, ids: opened.ids, at: opened.inner.created_at });
        } catch { return null; } finally { opening.cancel(); }
      };
      await collect.call(undefined, Object.freeze({ signal: args.signal, accept: args.accept, relays: context.relays, device: context.device.pubkey, authenticate, open }));
    } finally { live = false; context.device.secretKey.fill(0); scope.cancel(); }
  } });
}
