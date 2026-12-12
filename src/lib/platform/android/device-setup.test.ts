import { IDBFactory } from 'fake-indexeddb';
import { inProcessLocks } from '../../core/ports';
import { deviceSetupVaultContract } from '../device-setup-vault.contract';
import { androidProfileKeyStore } from './keystore';
import { androidDeviceSetupStrings } from './device-setup-wrapping';
import { ANDROID_GRACE_MARKER, type AndroidVault, type AndroidVaultImage } from './vault';

const profile = 'ab'.repeat(16), namespace = 'fathom-' + profile;

function env() {
  const idb = new IDBFactory(), locks = inProcessLocks(), images = new Map<string, AndroidVaultImage>(), destroyed = new Set<string>();
  let serial = 0, failing: string | null = null;
  const hooks: { commit?: (image: AndroidVaultImage) => Promise<void> } = {};
  const commits: AndroidVaultImage[] = [], destroys: (string | null)[] = [];
  const vault: AndroidVault = {
    async load({ namespace }) {
      if (failing !== null) throw Object.assign(new Error('failing'), { name: failing });
      if (destroyed.has(namespace)) throw Object.assign(new Error('destroyed'), { name: 'Destroyed' });
      return structuredClone(images.get(namespace) ?? { revision: '0', slots: {}, grace: null });
    },
    async commit({ namespace, revision, slots, grace }) {
      if ((images.get(namespace)?.revision ?? '0') !== revision) throw Object.assign(new Error('stale'), { name: 'Busy' });
      const image = structuredClone({ revision: (++serial).toString(16).padStart(32, '0'), slots, grace });
      await hooks.commit?.(image);
      images.set(namespace, image); commits.push(image);
      return { revision: image.revision };
    },
    async destroy({ namespace, revision }) { destroys.push(revision); images.delete(namespace); destroyed.add(namespace); },
  };
  return { idb, locks, commits, hooks, destroys, strings: androidDeviceSetupStrings({ vault, locks }),
    keys: (over?: { idb: IDBFactory; locks: typeof locks }) => androidProfileKeyStore({ profileId: profile, idb: over?.idb ?? idb, locks: over?.locks ?? locks, vault }),
    image: () => images.get(namespace),
    setImage(image: AndroidVaultImage) { images.set(namespace, image); },
    async commitAround(image: AndroidVaultImage) { await vault.commit({ namespace, revision: image.revision, slots: image.slots, grace: image.grace }); },
    failLoads(name: string | null) { failing = name; } };
}

deviceSetupVaultContract({ app: 'Android', handlePrefix: 'android-v1', marker: ANDROID_GRACE_MARKER, env });
