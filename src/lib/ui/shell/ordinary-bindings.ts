import type { ProfileSession } from '../../app/runtime';
import type { ProfileKeyStore } from '../../platform/browser/keystore';
import type { createPhysicalRetirement } from './physical-retirement';
import type { createSetupLifecycle, OrdinaryEpoch } from './setup-lifecycle';

type Life = ReturnType<typeof createSetupLifecycle>;
type Physical = ReturnType<typeof createPhysicalRetirement>;

/** One scoped public view per ordinary cohort; raw private existing-key
 * capabilities stay internal to the composition root. Old admitted I/O and
 * cleanup may settle while target preparation drains the cohort. */
export function bindOrdinaryKeys(raw: ProfileKeyStore, epoch: OrdinaryEpoch, life: Life, physical: Physical, publicEntry = false): ProfileKeyStore {
  const api: Record<string, unknown> = Object.create(null);
  // Copy this immutable public label while admitted. Reading a stale label
  // grants no I/O and must not execute a retired provider getter.
  Object.defineProperty(api, 'profileId', { enumerable: true, value: life.native(epoch, () => raw.profileId) });
  const synchronous = ['isLocked', 'isProtected', 'profileKeyCopy', 'lock', 'biometricEnabled', 'takeBiometricStop'] as const;
  const fresh = new Set<string>(['unlockGrace', 'unlockPin', 'unlockWithKey', 'createWithKey', 'withFreshDeviceSetupKey', 'setPin', 'changePin', 'clearPin', 'enableBiometric', 'unlockBiometric', 'disableBiometric']);
  const asynchronous = ['get', 'put', 'delete', 'keyState', 'unlockGrace', 'unlockPin', 'unlockWithKey', 'createWithKey', 'withFreshDeviceSetupKey', 'setPin', 'changePin', 'clearPin', 'biometricAvailable', 'enableBiometric', 'unlockBiometric', 'disableBiometric', 'destroy'] as const;
  for (const key of synchronous) api[key] = (...args: unknown[]) => {
    if (publicEntry && key !== 'lock') life.assertOrdinary(epoch);
    if (key === 'profileKeyCopy') life.assertLive(epoch);
    return life.native(epoch, () => { const method = raw[key] as (...args: unknown[]) => unknown; return method.apply(raw, args); });
  };
  for (const key of asynchronous) api[key] = (...args: unknown[]) => {
    if (fresh.has(key)) life.assertLive(epoch);
    const run = () => physical.run(() => life.native(epoch, () => { const method = raw[key] as (...args: unknown[]) => unknown; return method.apply(raw, args); }), key === 'destroy');
    return publicEntry ? life.admitFor(epoch, run) : run();
  };
  return Object.freeze(api) as unknown as ProfileKeyStore;
}

/** Observe the actual user callback bodies independently of runtime's bounded
 * logical job sets. Keep stable wrappers for current(), results and subscribers. */
export function createOrdinarySessions(life: Life, resources: Physical) {
  const wrapped = new WeakMap<ProfileSession, ProfileSession>();
  const allowed = (epoch: OrdinaryEpoch): boolean => { try { life.assertOrdinary(epoch); return true; } catch { return false; } };
  return (raw: ProfileSession, epoch: OrdinaryEpoch): ProfileSession => {
    const existing = wrapped.get(raw); if (existing) return existing;
    const facade = new Proxy(raw, { get(target, key) {
      if (key === 'withHost') return <T>(run: Parameters<ProfileSession['withHost']>[0]): Promise<T> =>
        life.admitFor(epoch, () => target.withHost(host => life.callback(epoch, () => run(host)))) as Promise<T>;
      if (key === 'addPending') return (...args: Parameters<ProfileSession['addPending']>) => life.callback(epoch, () => {
        const [id, run, options] = args;
        return target.addPending(id, signal => allowed(epoch) ? life.admitFor(epoch, () => run(signal)) : Promise.resolve({ status: 'waiting', cause: 'working' }), options);
      });
      if (key === 'addHostPending') return (...args: Parameters<ProfileSession['addHostPending']>) => life.callback(epoch, () => {
        const [id, run, options] = args;
        return target.addHostPending(id, (host, signal) => allowed(epoch) ? life.admitFor(epoch, () => run(host, signal)) : Promise.resolve({ status: 'waiting', cause: 'working' }), options);
      });
      if (key === 'close' || key === 'stopOutbox') return () => life.admitFor(epoch, () => resources.run(() => life.native(epoch, () => target[key]()), true));
      if (['fathom', 'signer', 'beginEditing', 'retry', 'recheckPending', 'allowSignerScreen', 'wantSelfBind', 'wantFirstRun', 'wantRecover', 'wantListDevices', 'wantListGuardianVaults', 'setFinishingRestore', 'requestOutbox', 'raiseKeysWaiting', 'receiveFacts', 'compareFacts', 'fetchMissingFacts', 'repairFacts', 'repairMedia', 'mediaConsentState'].includes(String(key))) {
        return (...args: unknown[]) => life.callback(epoch, () => {
          const method = Reflect.get(target, key, target) as (...args: unknown[]) => unknown; return method.apply(target, args);
        });
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    wrapped.set(raw, facade); return facade;
  };
}
