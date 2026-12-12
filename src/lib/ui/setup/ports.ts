import type { DeviceDb } from '../../app/device-db';
import {
  answerUsedBefore,
  canRemoveSetup,
  type ChooseSetupResult,
  chooseSetup,
  type Disconnect,
  holdsFamilyData,
  removalNeedsStore,
  type RemoveSetupResult,
  removeSetup,
  shortNpub,
  type SetupAnswers,
  type SignInResult,
  signIn,
} from '../../app/first-run';
import type { PairAgainPorts } from '../../app/pair-again';
import type { Nip55Status } from '../../platform/android/nip55';
import type { SessionKeyStore } from '../../app/runtime-ports';
import { SIGNER_RELAYS } from '../../app/signer-relays';
import type { Clock, Locks, Rng, Store } from '../../core';
import { deviceInfo } from './device-info';
import { signers } from './signers';

// What the first-run screens call (spec 01 §2, §4; plan Task 14): the app layer's first-run functions with the browser's ports filled in.
// Built once by the composition root (shell/root.ts), so no screen reaches for a port by itself.

export type SignInMode = { kind: 'qr' } | { kind: 'bunker'; uri: string };
/** Sign-in's ways in. `nip55` is the Android signer on this phone (spec 01 §2): sign-in only, because a NIP-55 profile has no session key and does not pair again. */
export type FirstSignInMode = SignInMode | { kind: 'nip55' };

export interface SignInHooks {
  /** The `nostrconnect://` URI to show as a QR (QR mode only). */
  onUri(uri: string): void;
  /** Pairing is done (Signet now lists this device under Connections as `disconnect`); Fathom is asking Signet for the "Allow always" check. */
  onChecking(disconnect: Disconnect): void;
  /** The same moment over NIP-55, where no connection is listed by name. */
  onCheckingSilently?(): void;
  /** Over NIP-55 (review R7-02): the key My Signet answered with, to be shown as "Signing in as {npub}. Is this you?". Resolves true only on the person's yes. */
  confirmPerson?(person: string): Promise<boolean>;
  signal?: AbortSignal;
}

/** The person's answers at the style and "just me or a family" steps; the device's own label and platform are filled in here. */
export type PersonAnswers = Pick<SetupAnswers, 'kind' | 'style' | 'name' | 'colour'>;

export interface SetupPorts {
  signIn(mode: FirstSignInMode, hooks: SignInHooks): Promise<SignInResult>;
  /** What this phone has for the Android signer. Never throws; `absent` in every other build, so the person pairs by QR or bunker link. */
  nip55Status(): Promise<Nip55Status>;
  answerUsedBefore(profileId: string, usedBefore: boolean): ReturnType<typeof answerUsedBefore>;
  chooseSetup(profileId: string, answers: PersonAnswers): Promise<ChooseSetupResult>;
  /** Remove an unfinished setup (spec 01 §4). The profile's own session must be closed first. */
  removeSetup(profileId: string): Promise<RemoveSetupResult>;
  /** After sign-in from a guardian invite (spec 01 §6, M4 task 11c): the setup becomes a join (guardian-join.ts `beginJoin`). */
  beginJoin(profileId: string, invite: import('../../app/guardian-invite-link').GuardianInvite): Promise<{ ok: true } | { ok: false; reason: 'wrong-state' | 'keys-locked' }>;
  /** Whether `removeSetup` would go ahead (it cannot see another tab holding the profile). Reads the profile's store only when the answer depends on it. */
  canRemoveSetup(profileId: string): Promise<boolean>;
  /** How an open profile pairs again (spec 01 §2, runtime `pairAgain`): the same ways of pairing as sign-in, with the session key it is given. */
  pairAgainPorts(mode: SignInMode, hooks: SignInHooks): Promise<PairAgainPorts>;
}

export interface SetupPortsDeps {
  db: DeviceDb;
  locks: Locks;
  rng: Rng;
  clock: Clock;
  keyStoreFor(profileId: string): SessionKeyStore;
  openStore(devicePubkey: string): Promise<Store>;
  deleteStore(devicePubkey: string): Promise<void>;
  /** `location.origin`, sent to Signet as the app's address. */
  origin: string;
  userAgent: string;
  /** Closed ordinary root decoration; private setup uses its separate fixed ports. */
  loadSigners?: typeof signers;
}

export function setupPorts(d: SetupPortsDeps): SetupPorts {
  const base = { db: d.db, rng: d.rng, clock: d.clock, keyStoreFor: d.keyStoreFor, deleteStore: d.deleteStore };
  return {
    async signIn(mode, hooks) {
      const cancelled = (): boolean => hooks.signal?.aborted ?? false;
      if (cancelled()) return { ok: false, reason: 'pairing-failed', error: 'AbortError' };
      let s: Awaited<ReturnType<typeof signers>>;
      try { s = await (d.loadSigners ?? signers)(); }
      catch { return { ok: false, reason: 'pairing-failed', error: cancelled() ? 'AbortError' : 'SignerUnavailable' }; }
      // No profile ID, key namespace or device secret is created after a cancelled
      // factory load. The ordinary first-run kernel allocates them on entry.
      if (cancelled()) return { ok: false, reason: 'pairing-failed', error: 'AbortError' };
      let clientPubkey = '';
      const nip55 = s.nip55;
      return signIn(
        {
          ...base,
          pairSigner: async ({ client, onUri, signal }) => {
            if (mode.kind === 'nip55') throw new Error('a NIP-55 sign-in pairs nothing over NIP-46');
            clientPubkey = client.pubkey;
            return mode.kind === 'qr'
              ? s.pair({ client, relays: SIGNER_RELAYS, origin: d.origin, onUri, ...(signal ? { signal } : {}) })
              : s.pairBunker({ client, bunkerUri: mode.uri, ...(signal ? { signal } : {}) });
          },
          ...(nip55 ? { pairNip55: (args: { signal?: AbortSignal }) => nip55.pair(args) } : {}),
          ...(hooks.confirmPerson ? { confirmPerson: ({ person }: { person: string }) => hooks.confirmPerson!(person) } : {}),
          checkAllowAlways: (signer) => {
            if (mode.kind === 'nip55') hooks.onCheckingSilently?.();
            else hooks.onChecking({ clientPubkey, shortNpub: shortNpub(clientPubkey) });
            return s.checkAllowAlways(signer);
          },
        },
        { onUri: hooks.onUri, ...(hooks.signal ? { signal: hooks.signal } : {}), ...(mode.kind === 'nip55' ? { via: 'nip55' as const } : {}) },
      );
    },
    async nip55Status() {
      try {
        const s = await (d.loadSigners ?? signers)();
        return s.nip55 ? await s.nip55.status() : 'absent';
      } catch {
        return 'absent';
      }
    },
    async pairAgainPorts(mode, hooks) {
      const s = await (d.loadSigners ?? signers)();
      let clientPubkey = '';
      return {
        pair: (client, signal) => {
          clientPubkey = client.pubkey;
          return mode.kind === 'qr'
            ? s.pair({ client, relays: SIGNER_RELAYS, origin: d.origin, onUri: hooks.onUri, ...(signal ? { signal } : {}) })
            : s.pairBunker({ client, bunkerUri: mode.uri, ...(signal ? { signal } : {}) });
        },
        checkAllowAlways: (signer) => {
          hooks.onChecking({ clientPubkey, shortNpub: shortNpub(clientPubkey) });
          return s.checkAllowAlways(signer);
        },
      };
    },
    answerUsedBefore: (profileId, usedBefore) => answerUsedBefore(d.db, profileId, usedBefore),
    chooseSetup: (profileId, a) => {
      const device = deviceInfo(d.userAgent);
      return chooseSetup(base, profileId, { ...a, deviceLabel: device.label, platform: device.platform });
    },
    beginJoin: async (profileId, invite) => (await import('../../app/guardian-join')).beginJoin(base, profileId, invite),
    removeSetup: (profileId) => removeSetup({ db: d.db, keyStoreFor: d.keyStoreFor, deleteStore: d.deleteStore, locks: d.locks, openStore: d.openStore, reconnectSigner: async (args) => (await (d.loadSigners ?? signers)()).reconnect(args) }, profileId),
    async canRemoveSetup(profileId) {
      const row = await d.db.profile(profileId);
      if (row === null) return false;
      return canRemoveSetup(row, removalNeedsStore(row) ? await holdsFamilyData({ openStore: d.openStore }, row) : false);
    },
  };
}
