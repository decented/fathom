import { isWeb } from '../../platform/target';
import type { MessageId } from '../t';

// What the app lock says is stored: a browser's data on the web, this app's own in the Android and desktop apps (owner's ruling, 2026-11-10). The web build keeps the browser wording.
const APP_WORDS = {
  'lock.pinProtects': 'lock.pinProtects.app',
  'about.privacy.lock': 'about.privacy.lock.app',
  'lock.noneNote': 'lock.noneNote.app',
  'lock.biometric.unavailable': 'lock.biometric.unavailable.app',
} as const satisfies Record<string, MessageId>;

export const lockWords = <K extends keyof typeof APP_WORDS>(what: K): K | (typeof APP_WORDS)[K] => isWeb ? what : APP_WORDS[what];
