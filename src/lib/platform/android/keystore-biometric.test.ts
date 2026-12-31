import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { fromHex, toHex } from '../../core/bytes';
import { inProcessLocks } from '../../core/ports';
import { lookAtBiometrics } from '../../ui/settings/applock';
import { keyProbe } from '../../ui/shell/controller';
import { CREDENTIAL_ID, ENCRYPTED_KEY, type AndroidBiometric, type BiometricStatus } from './biometric';
import { androidProfileKeyStore } from './keystore';
import type { AndroidVault, AndroidVaultImage } from './vault';

// Android biometrics over the real value keystore and a real wrapping image (docs/m5-android-biometrics.md, spec 15 §4). The native side here is a stand-in with the
// plugin's rules and real AES-GCM; its Kotlin rules have their own tests. Test PINs are always 123456.
// Every buffer the page's own code puts the key in on its way to or from the bridge, to look at afterwards.
const bridged = vi.hoisted(() => ({ opened: [] as Uint8Array[], sent: [] as Uint8Array[] }));
vi.mock('./biometric', async importOriginal => {
  const real = await importOriginal<typeof import('./biometric')>();
  return {
    ...real,
    keyFromBridge: (text: unknown) => { const out = real.keyFromBridge(text); bridged.opened.push(out); return out; },
    keyForBridge: (key: Uint8Array) => { bridged.sent.push(key); return real.keyForBridge(key); },
  };
});
const PIN = '123456', NEXT = '654321', NS = 'fathom-parent';
const named = (name: string): Error => Object.assign(new Error(name), { name });
const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), c => c.charCodeAt(0));
function gate() { let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; }); return { held, release }; }

function fakeNative() {
  const keys = new Map<string, { key: CryptoKey; invalid: boolean }>(), alias = (namespace: string, id: string) => `${namespace}:${id}`;
  const s = {
    status: 'ready' as BiometricStatus, outcome: null as string | null, hold: null as Promise<void> | null, prompts: 0, finishes: 0,
    cancels: [] as string[], forgets: [] as (string | null)[], failForget: false, sent: [] as unknown[], answered: [] as unknown[], busy: false, badAnswer: false,
  };
  let serial = 0, cancelling: (() => void) | null = null, flying: string | null = null, waiting: { namespace: string; id: string } | null = null;
  // One prompt at a time, as the plugin: the cancel settles it at once.
  async function prompt(): Promise<void> {
    if (s.busy) throw named('BiometricBusy');
    s.busy = true; s.prompts++;
    try {
      if (s.hold) await new Promise<void>((resolve, reject) => { cancelling = () => reject(named('BiometricCancelled')); void s.hold!.then(resolve); });
      if (s.outcome) throw named(s.outcome);
    } finally { s.busy = false; cancelling = null; }
  }
  const remember = <T>(args: T): T => { s.sent.push(structuredClone(args)); return args; };
  const biometric: AndroidBiometric = {
    async status({ namespace, credentialId }) {
      if (credentialId !== null) { const held = keys.get(alias(namespace, credentialId)); if (!held || held.invalid) return { status: 'invalidated' }; }
      return { status: s.status };
    },
    async enrolBegin(args) {
      remember(args);
      if (s.status !== 'ready') throw named('BiometricNoneEnrolled');
      const id = (++serial).toString(16).padStart(32, 'b');
      keys.set(alias(args.namespace, id), { key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']), invalid: false });
      flying = alias(args.namespace, id);
      try { await prompt(); } catch (error) { flying = null; keys.delete(alias(args.namespace, id)); throw error; }
      waiting = { namespace: args.namespace, id };
    },
    async enrolFinish(args) {
      remember(args); s.finishes++;
      if (!waiting || waiting.namespace !== args.namespace) throw named('BiometricFailed');
      const { id } = waiting; waiting = null; flying = null;
      const plain = fromHex(args.keyHex, 32);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, keys.get(alias(args.namespace, id))!.key, plain as BufferSource));
      plain.fill(0);
      const combined = new Uint8Array(60); combined.set(iv); combined.set(sealed, 12);
      const out = { credentialId: id, encryptedKey: toBase64(combined) }; s.answered.push(structuredClone(out)); return out;
    },
    async unwrap(args) {
      remember(args);
      const held = keys.get(alias(args.namespace, args.credentialId));
      if (!held || held.invalid) throw named('BiometricInvalidated');
      await prompt();
      const combined = fromBase64(args.encryptedKey);
      const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: combined.subarray(0, 12) as BufferSource }, held.key, combined.subarray(12) as BufferSource));
      const keyHex = s.badAnswer ? 'not a key' : toHex(plain);
      plain.fill(0);
      const out = { keyHex }; s.answered.push(structuredClone(out)); return out;
    },
    async cancel({ namespace }) {
      s.cancels.push(namespace); cancelling?.();
      if (waiting?.namespace === namespace) { keys.delete(alias(namespace, waiting.id)); waiting = null; flying = null; }
    },
    async forget({ namespace, keep }) {
      s.forgets.push(keep);
      if (s.failForget) throw named('BiometricFailed');
      for (const name of [...keys.keys()]) if (name.startsWith(`${namespace}:`) && name !== (keep === null ? '' : alias(namespace, keep)) && name !== flying) keys.delete(name);
    },
  };
  const orphan = async (namespace: string, id: string) => { keys.set(alias(namespace, id), { key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']), invalid: false }); };
  return { biometric, s, keys, alias, orphan, invalidate() { for (const held of keys.values()) held.invalid = true; }, sweep(namespace: string) { for (const name of [...keys.keys()]) if (name.startsWith(`${namespace}:`)) keys.delete(name); } };
}

function env() {
  const idb = new IDBFactory(), locks = inProcessLocks(), images = new Map<string, AndroidVaultImage>(), destroyed = new Set<string>(), commits: AndroidVaultImage[] = [];
  const native = fakeNative();
  let serial = 0;
  const hooks: { commit?: (image: AndroidVaultImage) => Promise<void>; load?: () => Promise<void> } = {};
  const vault: AndroidVault = {
    async load({ namespace }) {
      await hooks.load?.();
      if (destroyed.has(namespace)) throw named('Destroyed');
      return structuredClone(images.get(namespace) ?? { revision: '0', slots: {}, grace: null });
    },
    async commit({ namespace, revision, slots, grace }) {
      if ((images.get(namespace)?.revision ?? '0') !== revision) throw named('Busy');
      const image = structuredClone({ revision: (++serial).toString(16).padStart(32, '0'), slots, grace });
      await hooks.commit?.(image);
      images.set(namespace, image); commits.push(image);
      return { revision: image.revision };
    },
    async destroy({ namespace }) { images.delete(namespace); destroyed.add(namespace); native.sweep(namespace); },
  };
  const open = (profileId = 'parent') => androidProfileKeyStore({ profileId, idb, locks, vault, biometric: native.biometric, biometricWords: () => ({ title: 'Unlock Fathom', cancel: 'Use PIN' }) });
  const copy = () => { const slots = images.get(NS)?.slots ?? {}; return { id: slots[`${NS}.biometric.credentialId`], key: slots[`${NS}.biometric.encryptedKey`], method: slots[`${NS}.method`], pin: slots[`${NS}.pin.encryptedKey`] }; };
  /** A profile with a value and a PIN, open. */
  const withPin = async (profileId = 'parent') => {
    const store = open(profileId);
    await store.unlockGrace(); await store.put('device', new Uint8Array([9, 8, 7])); await store.setPin(PIN, 'pin');
    return store;
  };
  /** The same, with a copy, locked. */
  const withCopy = async () => {
    const store = await withPin();
    expect(await store.enableBiometric(PIN)).toEqual({ ok: true });
    store.lock();
    native.s.prompts = 0;
    return store;
  };
  return { idb, images, commits, native, hooks, open, copy, withPin, withCopy, destroyed };
}
const failure = async (work: Promise<unknown>): Promise<string> => { try { await work; return 'resolved'; } catch (error) { return (error as Error).name; } };
/** Every buffer the key was opened into from the bridge while `work` runs. An assertion that fails inside `work` fails the test. */
async function zeroedAfter(work: () => Promise<unknown>): Promise<Uint8Array[]> {
  bridged.opened.length = 0;
  await work();
  return [...bridged.opened];
}

describe('Android biometrics: turning it on', () => {
  it('a finger makes a copy in the biometric slots; the PIN stays, and the method still says pin', async () => {
    const e = env(), store = await e.withPin();
    const before = e.copy().pin;
    expect(await store.biometricAvailable()).toBe(true);
    expect(store.biometricEnabled()).toBe(false);
    expect(await store.enableBiometric(PIN)).toEqual({ ok: true });
    const copy = e.copy();
    expect(copy.id).toMatch(CREDENTIAL_ID); expect(copy.key).toMatch(ENCRYPTED_KEY);
    expect(copy.method).toBe('pin'); expect(copy.pin).toBe(before);
    expect(e.native.s.prompts).toBe(1);
    expect(store.biometricEnabled()).toBe(true);
    store.lock();
    expect(await store.unlockPin(PIN)).toBe(true);
    expect(await store.get('device')).toEqual(new Uint8Array([9, 8, 7]));
  });

  it('nothing in the image holds the profile key in the clear, and it is on the bridge only after a finger', async () => {
    const e = env(), store = await e.withPin(), key = store.profileKeyCopy(), hex = toHex(key);
    const forms = [hex, toBase64(key), toBase64(key).replace(/=+$/, '')];
    let promptsAtFinish = -1;
    const finish = e.native.biometric.enrolFinish;
    e.native.biometric.enrolFinish = args => { promptsAtFinish = e.native.s.prompts; return finish(args); };
    await store.enableBiometric(PIN);
    store.lock();
    expect(await store.unlockBiometric()).toBe(true);
    for (const form of forms) expect(JSON.stringify(e.commits)).not.toContain(form);
    // Asking for a finger never carries it: only the finish after one does, and the unlock's answer.
    expect(promptsAtFinish).toBe(1);
    const sent = e.native.s.sent as Record<string, unknown>[];
    expect(sent.filter(args => JSON.stringify(args).includes(hex)).map(args => Object.keys(args).sort())).toEqual([['keyHex', 'namespace']]);
    expect(e.native.s.answered).toContainEqual({ keyHex: hex });
    key.fill(0);
  });

  it('a finger on an open app gains nothing: the wrong PIN is refused before any prompt, nothing is written, and the PIN stays as it was', async () => {
    const e = env(), store = await e.withPin(), commits = e.commits.length, pin = e.copy().pin;
    for (const wrong of [NEXT, '', 'not the pin at all']) expect(await store.enableBiometric(wrong)).toEqual({ ok: false, reason: 'wrong' });
    expect(e.native.s.prompts).toBe(0); expect(e.native.keys.size).toBe(0); expect(e.commits.length).toBe(commits);
    expect(e.copy().id).toBeUndefined(); expect(e.copy().pin).toBe(pin);
    // The profile stays open, and the right one carries on.
    expect(store.isLocked()).toBe(false);
    expect(await store.enableBiometric(PIN)).toEqual({ ok: true });
    expect(e.native.s.prompts).toBe(1);
  });

  it('a passphrase counts as the same way: it is the lock that is asked for, of whichever kind', async () => {
    const e = env(), store = e.open(), secret = 'a long passphrase';
    await store.unlockGrace(); await store.setPin(secret, 'passphrase');
    expect(await store.enableBiometric(PIN)).toEqual({ ok: false, reason: 'wrong' });
    expect(await store.enableBiometric(secret)).toEqual({ ok: true });
  });

  it('a profile in grace mode is asked for a PIN first and sees no prompt: biometrics never stand alone', async () => {
    const e = env(), store = e.open();
    await store.unlockGrace();
    expect(await store.enableBiometric(PIN)).toEqual({ ok: false, reason: 'needs-pin' });
    expect(e.native.s.prompts).toBe(0); expect(e.copy().id).toBeUndefined();
  });

  it('a locked profile cannot turn it on', async () => {
    const e = env(), store = await e.withPin(); store.lock();
    expect(await failure(store.enableBiometric(PIN))).toBe('Locked');
    expect(e.native.s.prompts).toBe(0);
  });

  it.each([
    ['BiometricCancelled', 'cancelled'], ['BiometricLockout', 'lockout'], ['BiometricNoneEnrolled', 'none-enrolled'], ['BiometricNoHardware', 'unavailable'], ['BiometricUnavailable', 'unavailable'], ['BiometricFailed', 'error'], ['BiometricBusy', 'error'],
  ])('a prompt that ends %s says %s, and stores nothing', async (outcome, reason) => {
    const e = env(), store = await e.withPin(), commits = e.commits.length;
    e.native.s.outcome = outcome;
    expect(await store.enableBiometric(PIN)).toEqual({ ok: false, reason });
    expect(e.commits.length).toBe(commits); expect(e.copy().id).toBeUndefined(); expect(e.native.s.finishes).toBe(0);
    expect(e.native.keys.size).toBe(0);
  });

  it('no enrolled biometrics, and no hardware: no prompt; only the first is worth offering, so the person can be told', async () => {
    const e = env(), store = await e.withPin();
    e.native.s.status = 'none-enrolled';
    expect(await store.biometricAvailable()).toBe(true);
    expect(await store.enableBiometric(PIN)).toEqual({ ok: false, reason: 'none-enrolled' });
    e.native.s.status = 'no-hardware';
    expect(await store.biometricAvailable()).toBe(false);
    expect(await store.enableBiometric(PIN)).toEqual({ ok: false, reason: 'unavailable' });
    expect(e.native.s.prompts).toBe(0);
  });

  it('a lock during the prompt ends the prompt; the key is never sent, and nothing is stored', async () => {
    const e = env(), store = await e.withPin(), hold = gate(), commits = e.commits.length;
    e.native.s.hold = hold.held;
    const enabling = store.enableBiometric(PIN);
    await vi.waitFor(() => expect(e.native.s.prompts).toBe(1));
    store.lock();
    expect(await failure(enabling)).toBe('Locked');
    expect(e.native.s.cancels).toEqual([NS]); expect(e.native.s.finishes).toBe(0);
    expect(e.commits.length).toBe(commits); expect(e.native.keys.size).toBe(0);
  });

  it('a lock just after the finger, before the key is sealed: the waiting enrolment is cancelled and its key goes', async () => {
    const e = env(), store = await e.withPin(), commits = e.commits.length, real = e.native.biometric.enrolBegin;
    e.native.biometric.enrolBegin = async args => { const out = await real(args); store.lock(); return out; };
    expect(await failure(store.enableBiometric(PIN))).toBe('Locked');
    expect(e.native.s.finishes).toBe(0); expect(e.commits.length).toBe(commits); expect(e.native.keys.size).toBe(0);
  });

  it('the PIN turned off during the prompt: no copy lands beside grace, and its key goes', async () => {
    const e = env(), store = await e.withPin(), hold = gate();
    e.native.s.hold = hold.held;
    const enabling = store.enableBiometric(PIN);
    await vi.waitFor(() => expect(e.native.s.prompts).toBe(1));
    await store.clearPin();
    hold.release();
    expect(await enabling).toEqual({ ok: false, reason: 'needs-pin' });
    expect(e.copy().id).toBeUndefined(); expect(e.copy().method).toBe('grace');
    expect(e.native.keys.size).toBe(0);
  });

  it('two calls at once share one prompt', async () => {
    const e = env(), store = await e.withPin();
    const [a, b] = await Promise.all([store.enableBiometric(PIN), store.enableBiometric(PIN)]);
    expect(a).toEqual({ ok: true }); expect(b).toEqual({ ok: true }); expect(e.native.s.prompts).toBe(1);
  });

  it('killed during the prompt: the image is as it was, the PIN opens, the next try works and sweeps what the kill left', async () => {
    const e = env(), store = await e.withPin();
    await e.native.orphan(NS, 'c'.repeat(32));
    expect(e.copy().id).toBeUndefined();
    const again = e.open();
    expect(await again.unlockPin(PIN)).toBe(true);
    expect(await again.enableBiometric(PIN)).toEqual({ ok: true });
    expect([...e.native.keys.keys()]).toEqual([e.native.alias(NS, e.copy().id!)]);
    store.lock();
  });

  it('a commit that fails after it may have landed keeps the new key: the image may name it', async () => {
    const e = env(), store = await e.withPin();
    e.hooks.commit = async () => { throw named('StorageUncertain'); };
    expect(await failure(store.enableBiometric(PIN))).toBe('StorageUncertain');
    expect(e.native.s.forgets).toEqual([]); expect(e.native.keys.size).toBe(1);
  });

  it('turning it on again replaces the copy and removes the old key', async () => {
    const e = env(), store = await e.withPin();
    await store.enableBiometric(PIN);
    const first = e.copy().id!;
    await store.enableBiometric(PIN);
    expect(e.copy().id).not.toBe(first);
    expect([...e.native.keys.keys()]).toEqual([e.native.alias(NS, e.copy().id!)]);
  });

  it('with no native biometrics at all it stays unavailable, and an image holding slots opens by PIN', async () => {
    const e = env(), first = await e.withCopy();
    first.lock();
    const plain = androidProfileKeyStore({ profileId: 'parent', idb: e.idb, locks: inProcessLocks(), vault: { load: async ({ namespace }) => structuredClone(e.images.get(namespace)!), commit: async () => ({ revision: 'f'.repeat(32) }), destroy: async () => undefined } });
    expect(await plain.biometricAvailable()).toBe(false);
    expect(await plain.enableBiometric(PIN)).toEqual({ ok: false, reason: 'unavailable' });
    expect(await plain.unlockBiometric()).toBe(false);
    expect(await plain.unlockPin(PIN)).toBe(true);
    // Putting a row right tries the PIN again on the open store (15 §4).
    expect(await plain.unlockPin(PIN)).toBe(true);
    expect(plain.isLocked()).toBe(false);
  });
});

describe('Android biometrics: unlocking', () => {
  it('a finger opens the profile and its values, from a new process too', async () => {
    const e = env(); await e.withCopy();
    const store = e.open();
    expect(store.biometricEnabled()).toBe(false);
    expect(await store.keyState()).toBe('protected');
    expect(store.biometricEnabled()).toBe(true);
    expect(await store.biometricAvailable()).toBe(true);
    expect(await store.unlockBiometric()).toBe(true);
    expect(await store.get('device')).toEqual(new Uint8Array([9, 8, 7]));
    expect(store.takeBiometricStop()).toBeNull();
  });

  it.each([['BiometricCancelled', 'cancelled'], ['BiometricLockout', 'lockout'], ['BiometricFailed', 'failed'], ['BiometricUnavailable', 'failed'], ['BiometricNoneEnrolled', 'failed'], ['BiometricNoHardware', 'failed'], ['BiometricBusy', 'failed'], ['SomethingElse', 'failed']])('a prompt that ends %s falls back to the PIN, says %s once, and keeps the copy', async (outcome, stop) => {
    const e = env(), store = await e.withCopy(), before = e.copy().id;
    e.native.s.outcome = outcome;
    expect(await store.unlockBiometric()).toBe(false);
    expect(store.isLocked()).toBe(true);
    expect(store.takeBiometricStop()).toBe(stop); expect(store.takeBiometricStop()).toBeNull();
    expect(e.copy().id).toBe(before); expect(e.native.keys.size).toBe(1);
    expect(await store.unlockPin(PIN)).toBe(true);
    expect(await store.get('device')).toEqual(new Uint8Array([9, 8, 7]));
  });

  it('a stop left untaken says nothing about the next try', async () => {
    const e = env(), store = await e.withCopy();
    e.native.s.outcome = 'BiometricLockout';
    expect(await store.unlockBiometric()).toBe(false);
    e.native.s.outcome = null;
    expect(await store.unlockBiometric()).toBe(true);
    expect(store.takeBiometricStop()).toBeNull();
  });

  it('a plugin that does not answer the status question: not offered, and nothing thrown', async () => {
    const e = env(), store = await e.withCopy();
    e.native.biometric.status = async () => { throw named('BiometricFailed'); };
    expect(await store.biometricAvailable()).toBe(false);
  });

  it('an answer that will not open is a failure, not a crash', async () => {
    const e = env(), store = await e.withCopy();
    e.native.s.badAnswer = true;
    expect(await store.unlockBiometric()).toBe(false);
    expect(store.takeBiometricStop()).toBe('failed');
    expect(await store.unlockPin(PIN)).toBe(true);
  });

  it.each([
    ['a vault read that fails for now, after the finger', (e: ReturnType<typeof env>) => { const real = e.native.biometric.unwrap; e.native.biometric.unwrap = async args => { const out = await real(args); e.hooks.load = async () => { e.hooks.load = undefined; throw named('NativeFailure'); }; return out; }; }],
    ['a vault read that fails for now, before the prompt', (e: ReturnType<typeof env>) => { e.hooks.load = async () => { e.hooks.load = undefined; throw named('NativeFailure'); }; }],
    ['a native answer of no shape at all', (e: ReturnType<typeof env>) => { e.native.biometric.unwrap = async () => undefined as never; }],
  ])('an error from the biometric step reaches the PIN with its words, never the failed screen: %s', async (_name, arrange) => {
    const e = env(), store = await e.withCopy();
    arrange(e);
    expect(await store.unlockBiometric()).toBe(false);
    expect(store.isLocked()).toBe(true);
    // What the lock screen is then told: the general words, the button still there, and the copy kept.
    expect(await keyProbe(store)).toEqual({ keyState: 'protected', biometric: true, biometricStop: 'failed' });
    expect(e.copy().id).toBeDefined();
    expect(await store.unlockPin(PIN)).toBe(true);
  });

  it('a new enrolment kills the key: falls back to the PIN, clears the dead copy durably, says so once, and the profile key is not lost', async () => {
    const e = env(), store = await e.withCopy();
    e.native.invalidate();
    expect(await store.unlockBiometric()).toBe(false);
    expect(store.takeBiometricStop()).toBe('changed'); expect(store.takeBiometricStop()).toBeNull();
    expect(e.copy().id).toBeUndefined(); expect(e.copy().key).toBeUndefined();
    expect(e.copy().pin).toBeDefined();
    expect(store.biometricEnabled()).toBe(false);
    expect(e.native.keys.size).toBe(0);
    // A second try has nothing to prompt with and nothing to say.
    expect(await store.unlockBiometric()).toBe(false);
    expect(store.takeBiometricStop()).toBeNull(); expect(e.native.s.prompts).toBe(0);
    expect(await store.unlockPin(PIN)).toBe(true);
    expect(await store.get('device')).toEqual(new Uint8Array([9, 8, 7]));
    expect(await store.enableBiometric(PIN)).toEqual({ ok: true });
  });

  it('the lock screen looking is enough: the dead copy goes before anyone taps, and says so once', async () => {
    const e = env(); await e.withCopy();
    e.native.invalidate();
    const store = e.open();
    await store.keyState();
    expect(store.biometricEnabled()).toBe(true);
    expect(await store.biometricAvailable()).toBe(true);
    expect(store.biometricEnabled()).toBe(false);
    expect(e.copy().id).toBeUndefined();
    expect(store.takeBiometricStop()).toBe('changed');
    expect(await store.biometricAvailable()).toBe(true);
    expect(store.takeBiometricStop()).toBeNull();
    expect(e.native.s.prompts).toBe(0);
    expect(await store.unlockPin(PIN)).toBe(true);
  });

  it('every finger removed, which by Android\'s docs kills the key: the copy goes, said once, and turning on says none is set up', async () => {
    const e = env(), store = await e.withCopy();
    await store.keyState();
    e.native.invalidate(); e.native.s.status = 'none-enrolled';
    expect(await store.biometricAvailable()).toBe(true);
    expect(store.takeBiometricStop()).toBe('changed'); expect(store.takeBiometricStop()).toBeNull();
    expect(e.copy().id).toBeUndefined(); expect(e.copy().pin).toBeDefined();
    expect(await store.unlockPin(PIN)).toBe(true);
    expect(await store.biometricAvailable()).toBe(true);
    expect(await store.enableBiometric(PIN)).toEqual({ ok: false, reason: 'none-enrolled' });
    expect(e.native.s.prompts).toBe(0);
  });

  it('nothing enrolled with a key that still answers, which the docs say should not happen: not offered, and the copy stays', async () => {
    const e = env(), store = await e.withCopy();
    await store.keyState();
    e.native.s.status = 'none-enrolled';
    expect(await store.biometricAvailable()).toBe(false);
    expect(e.copy().id).toBeDefined();
  });

  it('a dead copy whose removal could not commit still falls back; the PIN opens in the next process', async () => {
    const e = env(), store = await e.withCopy();
    e.native.invalidate();
    e.hooks.commit = async () => { throw named('StorageUncertain'); };
    expect(await store.unlockBiometric()).toBe(false);
    expect(store.takeBiometricStop()).toBe('changed');
    e.hooks.commit = undefined;
    const next = e.open();
    expect(await next.unlockPin(PIN)).toBe(true);
    expect(await next.get('device')).toEqual(new Uint8Array([9, 8, 7]));
  });

  it('a removal of the dead key that fails changes no answer', async () => {
    const e = env(), store = await e.withCopy();
    e.native.invalidate(); e.native.s.failForget = true;
    expect(await store.unlockBiometric()).toBe(false);
    expect(store.takeBiometricStop()).toBe('changed'); expect(e.copy().id).toBeUndefined();
  });

  it('a lock during the prompt ends it: Locked, still locked, and a late answer is never opened', async () => {
    const e = env(), store = await e.withCopy(), hold = gate();
    e.native.s.hold = hold.held;
    const unlocking = store.unlockBiometric();
    await vi.waitFor(() => expect(e.native.s.prompts).toBe(1));
    store.lock();
    expect(await failure(unlocking)).toBe('Locked');
    expect(store.isLocked()).toBe(true); expect(e.native.s.cancels).toEqual([NS]);
    expect(store.takeBiometricStop()).toBeNull();
  });

  it('two calls at once share one prompt', async () => {
    const e = env(), store = await e.withCopy();
    const [a, b] = await Promise.all([store.unlockBiometric(), store.unlockBiometric()]);
    expect(a).toBe(true); expect(b).toBe(true); expect(e.native.s.prompts).toBe(1);
  });

  it('a call after a lock does not join the prompt the lock ended: it waits for it, then asks again', async () => {
    const e = env(), store = await e.withCopy(), hold = gate();
    e.native.s.hold = hold.held;
    const first = store.unlockBiometric();
    await vi.waitFor(() => expect(e.native.s.prompts).toBe(1));
    store.lock();
    e.native.s.hold = null;
    const second = store.unlockBiometric();
    expect(await failure(first)).toBe('Locked');
    expect(await second).toBe(true); expect(e.native.s.prompts).toBe(2);
  });

  it('another profile holding the prompt: this one falls back and nothing breaks', async () => {
    const e = env(), hold = gate();
    const other = await e.withPin('other'); await other.enableBiometric(PIN); other.lock();
    const store = await e.withCopy();
    e.native.s.hold = hold.held;
    const first = other.unlockBiometric();
    await vi.waitFor(() => expect(e.native.s.busy).toBe(true));
    expect(await store.unlockBiometric()).toBe(false);
    expect(store.takeBiometricStop()).toBe('failed');
    hold.release();
    expect(await first).toBe(true);
    expect(await store.unlockPin(PIN)).toBe(true);
  });

  it('the copy gone during the prompt (the PIN turned off in another call): the answer opens nothing', async () => {
    const e = env(), opener = await e.withCopy(), hold = gate();
    expect(await opener.unlockPin(PIN)).toBe(true);
    e.native.s.prompts = 0;
    const buffers = await zeroedAfter(async () => {
      e.native.s.hold = hold.held;
      const unlocking = (async () => { const other = e.open(); return other.unlockBiometric().then(ok => [ok, other.isLocked()]); })();
      await vi.waitFor(() => expect(e.native.s.prompts).toBeGreaterThan(0));
      await opener.clearPin();
      hold.release();
      await expect(unlocking).resolves.toEqual([false, true]);
    });
    expect(buffers.length).toBeGreaterThan(0);
    expect(buffers.every(buffer => buffer.every(byte => byte === 0))).toBe(true);
  });

  it('a Keystore that fails for now, or a lost image, is not a biometric answer', async () => {
    const e = env(), store = await e.withCopy();
    e.hooks.load = async () => { throw named('KeyLost'); };
    expect(await failure(store.unlockBiometric())).toBe('KeyLost');
  });
});

describe('Android biometrics: every buffer the page holds the key in is zeroed', () => {
  const zeroed = (buffers: Uint8Array[]) => { expect(buffers.length).toBeGreaterThan(0); for (const buffer of buffers) expect(buffer.every(byte => byte === 0)).toBe(true); };
  /** Whatever `arrange` sets up happens after the key has come back from the bridge. */
  const afterTheAnswer = (e: ReturnType<typeof env>, arrange: () => void) => { const real = e.native.biometric.unwrap; e.native.biometric.unwrap = async args => { const out = await real(args); arrange(); return out; }; };

  it('after an unlock that opens', async () => {
    const e = env(), store = await e.withCopy();
    bridged.opened.length = 0;
    expect(await store.unlockBiometric()).toBe(true);
    expect(bridged.opened.length).toBe(1);
    zeroed(bridged.opened);
  });

  it.each([
    ['a lock after the key is opened', (e: ReturnType<typeof env>, store: ReturnType<ReturnType<typeof env>['open']>) => { e.hooks.load = async () => { e.hooks.load = undefined; store.lock(); }; }],
    ['a vault load that fails', (e: ReturnType<typeof env>) => { e.hooks.load = async () => { e.hooks.load = undefined; throw named('NativeFailure'); }; }],
  ])('after %s', async (_name, arrange) => {
    const e = env(), store = await e.withCopy();
    bridged.opened.length = 0;
    afterTheAnswer(e, () => arrange(e, store));
    await failure(store.unlockBiometric());
    zeroed(bridged.opened);
    expect(store.isLocked()).toBe(true);
  });

  it('a key that does not open the values: refused, zeroed, the copy kept, and the PIN opens', async () => {
    const e = env(), store = await e.withCopy();
    const real = e.native.biometric.unwrap;
    e.native.biometric.unwrap = async args => { await real(args); return { keyHex: toHex(crypto.getRandomValues(new Uint8Array(32))) }; };
    bridged.opened.length = 0;
    expect(await store.unlockBiometric()).toBe(false);
    zeroed(bridged.opened);
    expect(store.takeBiometricStop()).toBe('failed'); expect(store.isLocked()).toBe(true); expect(e.copy().id).toBeDefined();
    expect(await store.unlockPin(PIN)).toBe(true);
  });

  it('the key sent for an enrolment: the copy is zeroed once it is a string', async () => {
    const e = env(), store = await e.withPin();
    bridged.sent.length = 0;
    expect(await store.enableBiometric(PIN)).toEqual({ ok: true });
    expect(bridged.sent.length).toBe(1);
    zeroed(bridged.sent);
  });
});

describe('Android biometrics: the copy never outlives what it protects, and the key stays reachable', () => {
  it('a PIN change keeps the copy: the same key, under a new PIN', async () => {
    const e = env(), store = await e.withCopy(), before = e.copy().id;
    expect(await store.changePin(PIN, NEXT, 'pin')).toBe(true);
    expect(e.copy().id).toBe(before); expect(e.native.s.forgets.length).toBe(1);
    expect(await store.unlockBiometric()).toBe(true);
    store.lock();
    expect(await store.unlockPin(PIN)).toBe(false);
    expect(await store.unlockPin(NEXT)).toBe(true);
  });

  it('turning the PIN off takes the copy in the same commit as grace, then its key; a later PIN does not bring it back', async () => {
    const e = env(), store = await e.withPin();
    await store.enableBiometric(PIN);
    await store.clearPin();
    expect(e.copy().id).toBeUndefined(); expect(e.copy().key).toBeUndefined();
    expect(e.copy().method).toBe('grace'); expect(e.images.get(NS)!.grace).not.toBeNull();
    // No commit on the way held grace beside a copy.
    for (const image of e.commits) if (image.grace !== null) expect(image.slots[`${NS}.biometric.credentialId`]).toBeUndefined();
    expect(e.native.keys.size).toBe(0);
    await store.setPin(PIN, 'pin');
    expect(store.biometricEnabled()).toBe(false);
    store.lock();
    expect(await store.unlockBiometric()).toBe(false);
    expect(await store.unlockPin(PIN)).toBe(true);
  });

  it('what Settings reads after the lock is turned off and set again: off, each time, from the same store', async () => {
    const e = env(), store = await e.withPin();
    await store.enableBiometric(PIN);
    expect(await lookAtBiometrics(store, false)).toMatchObject({ on: true });
    await store.clearPin();
    expect(await lookAtBiometrics(store, false)).toMatchObject({ on: false });
    await store.setPin(PIN, 'pin');
    expect(await lookAtBiometrics(store, false)).toMatchObject({ on: false, available: true });
  });

  it('a key that could not be removed after the PIN went off is told as done: the image no longer names it', async () => {
    const e = env(), store = await e.withPin();
    await store.enableBiometric(PIN);
    e.native.s.failForget = true;
    await store.clearPin();
    expect(e.copy().id).toBeUndefined();
    store.lock();
    expect(await store.unlockGrace()).toBe(true);
  });

  it('a new PIN set over a lock (a guardian resetting a child\'s) takes the copy in the same commit', async () => {
    const e = env(), store = await e.withPin(); await store.enableBiometric(PIN);
    const commits = e.commits.length;
    await store.setPin(NEXT, 'pin');
    expect(e.commits.length).toBe(commits + 1);
    expect(e.copy().id).toBeUndefined(); expect(e.native.keys.size).toBe(0);
    store.lock();
    expect(await store.unlockPin(NEXT)).toBe(true);
  });

  it('a new PIN refused keeps the copy and commits nothing', async () => {
    const e = env(), store = await e.withPin(); await store.enableBiometric(PIN);
    const commits = e.commits.length, before = e.copy().id;
    await expect(store.setPin('12', 'pin')).rejects.toBeDefined();
    expect(e.commits.length).toBe(commits); expect(e.copy().id).toBe(before); expect(e.native.keys.size).toBe(1);
    expect(store.biometricEnabled()).toBe(true);
  });

  it('removing the profile: slots, image and key all go, and a prompt under way is ended', async () => {
    const e = env(), store = await e.withCopy(), hold = gate();
    e.native.s.hold = hold.held;
    const unlocking = store.unlockBiometric();
    await vi.waitFor(() => expect(e.native.s.prompts).toBe(1));
    await store.destroy();
    expect(e.destroyed.has(NS)).toBe(true); expect(e.images.has(NS)).toBe(false); expect(e.native.keys.size).toBe(0);
    expect(e.native.s.cancels).toEqual([NS]);
    expect(await unlocking).toBe(false); expect(store.isLocked()).toBe(true);
    expect(store.biometricEnabled()).toBe(false);
    expect(await failure(store.unlockBiometric())).toBe('Destroyed');
  });

  it('turning biometrics off alone: slots and key go, the PIN and the lock stay', async () => {
    const e = env(), store = await e.withPin(); await store.enableBiometric(PIN);
    const pin = e.copy().pin;
    await store.disableBiometric();
    expect(e.copy().id).toBeUndefined(); expect(e.copy().key).toBeUndefined(); expect(e.copy().pin).toBe(pin); expect(e.copy().method).toBe('pin');
    expect(store.biometricEnabled()).toBe(false); expect(store.isProtected()).toBe(true); expect(e.native.keys.size).toBe(0);
    store.lock();
    expect(await store.unlockBiometric()).toBe(false);
    expect(await store.unlockPin(PIN)).toBe(true);
  });

  it('a mandatory lock: the drop leaves the PIN wrap byte for byte, the lock screen says why once, and the PIN opens', async () => {
    const e = env(); await e.withCopy();
    const store = e.open(), pin = e.copy().pin, method = e.copy().method;
    expect(await keyProbe(store, true)).toEqual({ keyState: 'protected', biometric: false, biometricStop: 'required' });
    expect(e.copy().id).toBeUndefined(); expect(e.copy().key).toBeUndefined();
    expect(e.copy().pin).toBe(pin); expect(e.copy().method).toBe(method);
    expect(e.native.keys.size).toBe(0);
    expect(await keyProbe(store, true)).toEqual({ keyState: 'protected', biometric: false, biometricStop: null });
    expect(await store.unlockPin(PIN)).toBe(true);
    expect(await store.get('device')).toEqual(new Uint8Array([9, 8, 7]));
  });

  it('a mandatory lock: a drop killed before its commit lands leaves the copy and the PIN, and the next open finishes it and says why', async () => {
    const e = env(); await e.withCopy();
    const killed = e.open(); await killed.keyState();
    e.hooks.commit = async () => { throw named('StorageUncertain'); };
    expect(await keyProbe(killed, true)).toMatchObject({ biometric: false, biometricStop: null });
    e.hooks.commit = undefined;
    expect(e.copy().id).toBeDefined(); expect(e.copy().pin).toBeDefined();
    const next = e.open();
    expect(await keyProbe(next, true)).toEqual({ keyState: 'protected', biometric: false, biometricStop: 'required' });
    expect(e.copy().id).toBeUndefined();
    expect(await next.unlockPin(PIN)).toBe(true);
    expect(await next.get('device')).toEqual(new Uint8Array([9, 8, 7]));
  });

  it('a mandatory lock: a drop killed after its commit, before the key went, still opens by PIN; the key left opens nothing and is swept later', async () => {
    const e = env(); await e.withCopy();
    const store = e.open();
    e.native.s.failForget = true;
    expect(await keyProbe(store, true)).toEqual({ keyState: 'protected', biometric: false, biometricStop: 'required' });
    expect(e.copy().id).toBeUndefined(); expect(e.native.keys.size).toBe(1);
    e.native.s.failForget = false;
    const next = e.open();
    expect(await next.unlockPin(PIN)).toBe(true);
    expect(await next.enableBiometric(PIN)).toEqual({ ok: true });
    expect(e.native.keys.size).toBe(1);
  });

  it('a slot with no PIN wrap beside it is not eligible: the store will not make a second copy of a key with no PIN', async () => {
    const e = env(), store = await e.withPin();
    const image = e.images.get(NS)!, slots = { ...image.slots };
    delete slots[`${NS}.pin.encryptedKey`];
    e.images.set(NS, { ...image, slots });
    expect(await store.enableBiometric(PIN)).toEqual({ ok: false, reason: 'needs-pin' });
    expect(e.native.s.prompts).toBe(0);
  });
});
