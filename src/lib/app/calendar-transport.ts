import type { AttemptOutcome } from '../core/sync/outbox';
import type { OutboxSendInput } from './outbox-driver';

/**
 * Private shared calendars, publishing (spec 09 B.4, B-1): the pool's third fixed publication role, "calendar". Its socket is unauthenticated (it never answers AUTH,
 * and an `auth-required:` answer is a refusal), it is separate from the device and identity sockets, and it shares the pool's four-socket budget. The Worker sends on it
 * only what a grant allows: kinds 30871 and 30872 (exactly a `d` and an `n` tag) and kind 5 (exactly `["a","30871:<pub>:<32 hex>"]` and `["k","30871"]`), signed by a
 * granted calendar key, to one of that grant's relays that is also a configured relay. The device socket never carries these kinds.
 */

/** One `cal.share` this profile holds and publishes: its item id (32 hex), the calendar key's public half (never the secret) and the share's relays (1 to 3 canonical
 * `wss://`). A grant names its share: the Worker adds a key to its granted set only from a grant that does. */
export interface CalendarGrant { readonly share: string; readonly pub: string; readonly relays: readonly string[] }

/** The reader's two filters (09 B.8), the only reads the calendar socket makes. */
export type CalendarReadFilter =
  | { readonly kinds: readonly [30872]; readonly authors: readonly [string]; readonly limit: 4 }
  | { readonly kinds: readonly [30871]; readonly authors: readonly [string]; readonly '#d': readonly string[]; readonly limit: 512 };

/** How one read ended: `eose` is a complete answer; anything else is not. `auth-required` is a relay that demands AUTH (never answered); `blocked` and `restricted` a
 * relay that CLOSED the read with that prefix (refusals that will not pass by themselves); `closed` any other CLOSED; `busy` no socket was free. */
export type CalendarReadStop = 'eose' | 'closed' | 'auth-required' | 'blocked' | 'restricted' | 'timeout' | 'failed' | 'busy' | 'cancelled' | 'limit';
/** `events` are the raw event wires the relay sent for the subscription, unverified (the page verifies them against `pub`). */
export interface CalendarReadResult { readonly stop: CalendarReadStop; readonly events: readonly string[] }

/** The publish lane's calendar channel, as the pool view offers it. */
export interface CalendarTransport {
  /** Replaces this view's grants (the Worker holds the union of its views'). Publications and reads for anything not granted are refused in the Worker. An empty
   * list grants nothing. */
  setCalendarGrants(grants: readonly CalendarGrant[]): void;
  /** Tells the Worker this profile's device key and identity key (M6): it never grants, signs for, sends or reads as them on the calendar socket, whatever grants
   * follow. The Worker's list only grows, for the Worker's life. */
  protectCalendarKeys(keys: readonly string[]): void;
  /** One event on the calendar socket. A relay's `auth-required:` refusal is `{ kind: 'unavailable', reason: 'authorization-unavailable' }`, never answered. */
  beginCalendarPublication(input: OutboxSendInput, signal: AbortSignal): { readonly result: Promise<AttemptOutcome>; readonly settled: Promise<void> };
  /** One finite read on the calendar socket (REQ, then CLOSE at EOSE or the end); never authenticated. */
  readCalendar(input: { readonly endpoint: string; readonly filter: CalendarReadFilter }, signal: AbortSignal): Promise<CalendarReadResult>;
}

export const CALENDAR_READ_EVENTS_MAX = 512;
