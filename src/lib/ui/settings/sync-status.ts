import type { KeysWaiting } from '../../app/keys-waiting';
import type { LiveRelayState, SyncStatusState, SyncTransportStatus } from '../../app/sync-status';
import type { LocalQueueBlocker } from '../../views/sync-queue';
import type { MessageId } from '../t';

const BLOCKER: Readonly<Record<LocalQueueBlocker, MessageId>> = {
  configuration: 'sync.panel.configurationWait',
  'invalid-configuration': 'sync.panel.invalidConfigurationWait',
  'public-media-consent': 'sync.panel.mediaConsentWait',
  'media-delivery': 'sync.panel.mediaDeliveryWait',
  'missing-media': 'sync.panel.missingMediaWait',
  'local-only-media': 'sync.panel.localMediaOnly',
  'not-authorized': 'sync.panel.notAuthorized',
  'device-only-mode': 'sync.panel.deviceOnlyQueue',
  'unsupported-mode': 'sync.panel.unsupportedQueue',
  'root-delivery': 'sync.panel.rootDeliveryWait',
  other: 'sync.panel.otherWait',
};
export function queueBlockerMessage(reason: LocalQueueBlocker): MessageId { return BLOCKER[reason]; }

/** Make controls/directional overrides visible without interpreting server text as markup. */
export function serverText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** The host of a configured relay address, as the person configured it (a default port is dropped): never the scheme, credentials, path, query or fragment. Null when it cannot be read. */
export function relayHost(endpoint: string): string | null {
  try { return new URL(endpoint).host || null; } catch { return null; }
}

/** A Map, never a plain object: a relay's prefix is its own text and must not reach an inherited property such as `constructor`. */
const KEY_REFUSAL_PHRASE: ReadonlyMap<string, MessageId> = new Map<string, MessageId>(Object.entries({
  blocked: 'sync.panel.keyRefusalBlocked', 'rate-limited': 'sync.panel.keyRefusalRateLimited', invalid: 'sync.panel.keyRefusalInvalid', pow: 'sync.panel.keyRefusalPow',
  restricted: 'sync.panel.keyRefusalRestricted', 'auth-required': 'sync.panel.keyRefusalAuthRequired', duplicate: 'sync.panel.keyRefusalDuplicate', error: 'sync.panel.keyRefusalError', mute: 'sync.panel.keyRefusalMute',
} satisfies Record<string, MessageId>));
const KEY_REFUSAL_LIMIT = 120;
/** A relay's stated reason for refusing (its NIP-01 `OK false` message, as the receipt kept it), made safe to show as plain text and cut to 120 characters including any
 * ellipsis. A NIP-01 prefix we know becomes `phrase` (a message to show in its place) and `text` is the rest as received; any other reason is `text` whole, with no phrase. */
export function keyRefusalReason(note: string | null): { phrase: MessageId | null; text: string } {
  const units = Array.from((note ?? '').trim(), serverText);
  if (units.length === 0) return { phrase: null, text: '' };
  let shown = units.join('');
  if (shown.length > KEY_REFUSAL_LIMIT) {
    let used = 0, count = 0;
    while (count < units.length && used + units[count]!.length <= KEY_REFUSAL_LIMIT - 1) used += units[count++]!.length;
    shown = units.slice(0, count).join('').trimEnd() + '…';
  }
  const match = /^([A-Za-z][A-Za-z-]*):\s*([\s\S]*)$/.exec(shown);
  const phrase = match ? KEY_REFUSAL_PHRASE.get(match[1]!.toLowerCase()) : undefined;
  return phrase ? { phrase, text: match![2]! } : { phrase: null, text: shown };
}

/** A shared family record ID alone cannot identify a profile's private local queue. */
export function statusForProfile(status: SyncStatusState, owner: object | null, current: object | null, recordId: string | null): SyncStatusState {
  if (!current) return { kind: 'closed' };
  if (owner !== current || (status.kind === 'ready' && status.recordId !== recordId)) return { kind: 'loading' };
  return status;
}

/** Spec 05 §6 network lease status for the sync panel. Says what this tab holds or waits for, never that a server has the data. */
export function networkMessage(transport: SyncTransportStatus, readOnly: boolean): MessageId {
  switch (transport.network) {
    case 'held': return transport.poolKeepsFailing ? 'sync.panel.poolKeepsFailing' : transport.poolFailed ? 'sync.panel.poolFailed' : 'sync.panel.cleanupHeld';
    case 'busy': return 'sync.panel.deviceBusy';
    case 'running': return 'sync.panel.running';
    case 'waiting': return 'sync.panel.waitingRetirement';
    case 'stopping': return 'sync.panel.retiring';
    case 'off': return readOnly ? 'sync.panel.readOnlyTab' : transport.publish === 'stopped' ? 'sync.panel.stopped' : 'sync.panel.notRunning';
  }
}
const RELAY_STATE: Readonly<Record<LiveRelayState, MessageId>> = {
  connected: 'sync.panel.relayConnected', waiting: 'sync.panel.relayWaiting', refused: 'sync.panel.relayRefused', unreachable: 'sync.panel.relayUnreachable',
};
/** Spec 05 §6 per-relay live state; connected never means the server holds everything. */
export function relayStateMessage(state: LiveRelayState): MessageId { return RELAY_STATE[state]; }
/** Spec 04 §6: what the Sync panel and the removal screen say while a rotation's keys wait. */
export function keysWaitingMessage(why: KeysWaiting): MessageId {
  return why === 'too-large' ? 'sync.panel.keysTooLargeToSend' : why === 'cannot-send' ? 'sync.panel.keysWaitingCannotSend' : 'sync.panel.keysWaiting';
}
/** Per-lane lines where a lane does something the person may notice. */
export function laneMessages(transport: SyncTransportStatus): MessageId[] {
  const lines: MessageId[] = [];
  if (transport.publish === 'stopped' && transport.network !== 'off') lines.push('sync.panel.stopped');
  if (transport.wrapBlocker === 'record-too-large') lines.push('sync.panel.recordTooLarge');
  if (transport.keysWaiting) lines.push(keysWaitingMessage(transport.keysWaiting));
  if (transport.keysRefused) lines.push('sync.panel.keysTooLargeToTake');
  if (transport.keysRefused === 'too-large-removed') lines.push('sync.panel.keysTooLargeRemoved');
  if (transport.ownKeysWait && transport.network === 'running') lines.push('sync.panel.ownKeysWait');
  if (transport.keysLeftOut) lines.push('sync.panel.keysLeftOut');
  if (transport.identityRefused) lines.push('sync.panel.identityAuthRequired');
  if (transport.ingress === 'running') lines.push('sync.panel.receiving');
  else if (transport.ingress === 'queued') lines.push('sync.panel.receiveQueued');
  if (transport.media === 'running') lines.push('sync.panel.repairingMedia');
  else if (transport.media === 'queued') lines.push('sync.panel.mediaQueued');
  return lines;
}
