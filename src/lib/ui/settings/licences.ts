// The licences About lists (spec 15 §5; plan Task 19): Fathom's own, and each package the app is built with. `DEPENDENCY_LICENCES` is the pool of Fathom's direct dependencies, kept honest by licences.test.ts, which
// reads package.json and every package's own licence field and fails when they differ. About shows only those of them that the build in hand ships, with the licence that build's own notices record
// (notices.ts `shippedLicences`): the Capacitor packages are in the Android build and in no other.

import type { BuildTarget } from '../../platform/target';
import type { MessageId } from '../t';

export const FATHOM_LICENCE = 'MIT';

/**
 * The message About shows after the list, for the packages beyond it. The web and Android closures are permissive; the desktop one also has MPL-2.0 crates, so it is worded on its own. This is an engineering reading of the
 * licences the closure declares (scripts/notices.mjs checks them), not legal advice.
 */
export function moreLicencesKey(target: BuildTarget): MessageId {
  return target === 'desktop' ? 'about.licences.more.desktop' : 'about.licences.more';
}

export interface DependencyLicence {
  /** The package name: a proper noun, read the same in every language. */
  name: string;
  /** An SPDX licence identifier. */
  licence: string;
}

export const DEPENDENCY_LICENCES: readonly DependencyLicence[] = [
  { name: '@capacitor/android', licence: 'MIT' },
  { name: '@capacitor/core', licence: 'MIT' },
  { name: '@forgesworn/qr', licence: 'MIT' },
  { name: '@noble/ciphers', licence: 'MIT' },
  { name: '@noble/hashes', licence: 'MIT' },
  { name: '@scure/bip39', licence: 'MIT' },
  { name: 'dominion-protocol', licence: 'MIT' },
  { name: 'keystore-kit', licence: 'MIT' },
  { name: 'nostr-tools', licence: 'Unlicense' },
  { name: 'signet-login', licence: 'MIT' },
];
