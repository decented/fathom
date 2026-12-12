import { Capacitor, registerPlugin } from '@capacitor/core';
import { createNip55Signers, type Nip55Bridge, type Nip55Signers } from './nip55';

/** The NIP-55 signers of the Android app: the FathomSigner plugin behind the adapter. Reached only behind a build-time target check (ui/setup/signers.ts), so this and the plugin name are in no web or desktop build. */
export function androidNip55Signers(): Nip55Signers {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') throw Object.assign(new Error('Android runtime required'), { name: 'NotSupported' });
  return createNip55Signers(registerPlugin<Nip55Bridge>('FathomSigner'));
}
