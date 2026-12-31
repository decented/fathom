import { shell } from '../shell/shell.svelte';
import type { MessageId } from '../t';

/** Keep the words for shared-device settings with the section that actually displays them. */
export const personal = <S extends MessageId, P extends MessageId>(shared: S, solo: P): S | P =>
  shell.snap.profile?.role === 'adult' ? solo : shared;

const personalStatus: Partial<Record<MessageId, MessageId>> = {
  'sync.panel.poolFailed': 'solo.sync.panel.poolFailed',
  'sync.panel.poolKeepsFailing': 'solo.sync.panel.poolKeepsFailing',
  'sync.panel.deviceOnlyQueue': 'solo.sync.panel.deviceOnlyQueue',
  'sync.panel.rootDeliveryWait': 'solo.sync.panel.rootDeliveryWait',
  'sync.panel.repairingMedia': 'solo.sync.panel.repairingMedia',
  'sync.panel.keysWaiting': 'solo.sync.panel.keysWaiting',
  'sync.panel.keysWaitingCannotSend': 'solo.sync.panel.keysWaitingCannotSend',
  'sync.panel.keysTooLargeToSend': 'solo.sync.panel.keysTooLargeToSend',
  'sync.panel.keysTooLargeToTake': 'solo.sync.panel.keysTooLargeToTake',
  'sync.panel.ownKeysWait': 'solo.sync.panel.ownKeysWait',
  'sync.panel.keysHeld': 'solo.sync.panel.keysHeld',
  'sync.panel.keysLeftOut': 'solo.sync.panel.keysLeftOut',
  'sync.panel.recordTooLarge': 'solo.sync.panel.recordTooLarge',
  'sync.panel.identityAuthRequired': 'solo.sync.panel.identityAuthRequired',
  'sync.panel.receiving': 'solo.sync.panel.receiving',
  'sync.panel.running': 'solo.sync.panel.running',
  'sync.panel.stopped': 'solo.sync.panel.stopped',
  'sync.panel.receiveQueued': 'solo.sync.panel.receiveQueued',
};

export function statusWords(message: MessageId): MessageId {
  return shell.snap.profile?.role === 'adult' ? personalStatus[message] ?? message : message;
}
