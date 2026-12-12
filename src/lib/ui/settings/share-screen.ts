import { itemKey, type Snapshot } from '../../core';
import type { NameHit } from '../../app/calendar-name-check';
import { hasSuccessor, heldShares } from '../../app/calendar-publisher';
import type { ShareRefusal, ShareStatus } from '../../app/calendar-shares';
import type { MessageId } from '../t';

// The Share screen's decisions (spec 09 B.2, B.4, B.5, B.6), kept out of the component so they can be tested: which relays are ticked, which hosts get the warning, which view to
// show, the lines of the status and the words for a refusal. `app/calendar-shares.ts` does the writing; the component only calls it.

export const SHARE_RELAYS_MAX = 3;

/** B.2: the family's relays with the first three ticked. */
export const defaultRelays = (family: readonly string[]): string[] => family.slice(0, SHARE_RELAYS_MAX);

/**
 * Ticking or unticking a relay: the result keeps the family's order, never has fewer than one relay (the last tick cannot be removed) or more than three (a fourth is not added).
 * A relay the family does not use is ignored.
 */
export function toggleRelay(family: readonly string[], chosen: readonly string[], relay: string): string[] {
  if (!family.includes(relay)) return family.filter((r) => chosen.includes(r));
  const next = chosen.includes(relay) ? chosen.filter((r) => r !== relay) : [...chosen, relay];
  if (next.length < 1 || next.length > SHARE_RELAYS_MAX) return family.filter((r) => chosen.includes(r));
  return family.filter((r) => next.includes(r));
}

/** The host a relay's address names ("relay.example" for "wss://relay.example/path"), or the address itself when it is not one. */
export function relayHost(relay: string): string {
  try { return new URL(relay).host; } catch { return relay; }
}

/** B.2: whether a relay is on the suggested public list (the warning "People with the link will connect to <host>" is for every one that is not). */
export const isSuggestedRelay = (relay: string, suggested: readonly string[]): boolean => suggested.some((s) => relayHost(s) === relayHost(relay));

export type ShareScreenKind =
  /** Mode 1: Share is off ("Sharing needs sync with relays..."). */
  | 'sync-off'
  /** Never shared: choose relays, then share. */
  | 'pick'
  /** Shared before and stopped: its stopped words, and the choice to share again. */
  | 'stopped'
  | 'on'
  /** B.2: sync settings changed. A new code carries on. */
  | 'paused'
  /** M-11: a device that could read it was removed. New codes are needed. */
  | 'compromised';

/** Which view the screen shows. In mode 1 an existing share is paused; with none, Share is off. */
export function screenKind(syncOn: boolean, status: ShareStatus | null): ShareScreenKind {
  if (!status || status.state === 'stopped') return !syncOn ? 'sync-off' : status ? 'stopped' : 'pick';
  return status.state;
}

export interface ShareLine { id: MessageId; values?: Record<string, string | number> }
export interface ShareLabels {
  /** The label of the device that publishes (or a fallback). */
  device(pubkey: string): string;
  /** A time in seconds as words. */
  time(seconds: number): string;
  count(n: number): string;
}

const ERROR: Record<NonNullable<ShareStatus['lastError']>, MessageId> = {
  refused: 'calendar.share.errorRefused', unreachable: 'calendar.share.errorUnreachable', 'auth-required': 'calendar.share.errorAuth',
};

/**
 * The status lines of a share that is on or paused (B.2, B.4): last sent or the last failure in words, every relay refusing, this device behind, what waits, each share relay
 * that has not answered the read-back, the events left out over the caps, who publishes, and the co-guardian known limit. A device that is not the publisher has no record of its own, so shows only who sends.
 */
export function statusLines(status: ShareStatus, labels: ShareLabels): ShareLine[] {
  const lines: ShareLine[] = [];
  const device = labels.device(status.publisher);
  if (status.state === 'paused') lines.push({ id: 'calendar.share.paused' });
  if (status.state === 'on' && status.isPublisher) {
    lines.push(status.lastSent === null ? { id: 'calendar.share.neverSent' } : { id: 'calendar.share.lastSent', values: { time: labels.time(status.lastSent) } });
    if (status.lastError) lines.push({ id: ERROR[status.lastError] });
    // Minor 7: the read-back could not reach any relay (B.2 asks for the last failure in words); it is tried again on its own.
    if (status.readBack === 'failed') lines.push({ id: 'calendar.share.readBackFailed' });
    if (status.allRefuse) lines.push({ id: 'calendar.share.allRefuse' });
    if (status.behind) lines.push({ id: 'calendar.share.behind' });
    if (status.queued > 0) lines.push({ id: 'calendar.share.queued', values: { count: labels.count(status.queued) } });
    // M5: a share relay that did not answer the last read-back in time is read again at the next open.
    for (const relay of status.lagging) lines.push({ id: 'calendar.share.lagging', values: { host: relayHost(relay) } });
    // m3: events over the caps (B.3) the publisher left out.
    if (status.skipped > 0) lines.push({ id: 'calendar.share.skipped', values: { count: labels.count(status.skipped) } });
  }
  // A relay that refuses an event (invalid, too large) is not offered that version again: the line stays, while the share is on or paused (readers still lack those events), until the
  // events are changed or withdrawn or a new code is made, whatever else is taken. Only the publisher has the record.
  if (status.isPublisher && (status.state === 'on' || status.state === 'paused')) {
    for (const { relay, count } of status.refused) lines.push({ id: 'calendar.share.eventsRefused', values: { host: relayHost(relay), count: labels.count(count) } });
  }
  if (!status.isPublisher && status.state !== 'stopped') lines.push({ id: 'calendar.share.notPublisher', values: { device } });
  if (status.state === 'on') lines.push({ id: 'calendar.share.limit', values: { device } });
  return lines;
}

/** "Send from this device instead" is offered on a device that is not the publisher, for a share that has not stopped. */
export const canTakeOver = (status: ShareStatus): boolean => !status.isPublisher && status.state !== 'stopped';

const REFUSAL: Record<ShareRefusal, MessageId> = {
  'not-writer': 'calendar.share.refused.notWriter', 'sync-off': 'calendar.share.syncOff', 'no-calendar': 'calendars.unavailable', 'already-shared': 'calendar.share.refused.alreadyShared',
  relays: 'calendar.share.refused.relays', 'no-share': 'calendar.share.refused.noShare', 'not-publisher': 'calendar.share.refused.notPublisher', behind: 'calendar.share.behind',
  'not-ready': 'calendar.share.refused.notReady', state: 'calendar.share.refused.state', 'save-failed': 'calendar.share.refused.saveFailed',
  'too-long': 'calendar.share.tooLong', full: 'calendar.share.full',
};
/** The words for a refusal of the Share API. */
export const refusalMessage = (reason: ShareRefusal): MessageId => REFUSAL[reason];

/** A share that needs new codes (M-11): marked compromised, and with no successor yet. */
export interface CompromisedShare { item: string; calendar: string; name: string }

/** The viewer's shares marked compromised that have not been re-shared (B.6 "Your shared calendars need new codes"). Driven by the snapshot, so it survives a reload and another device's removal. */
export function compromisedShares(snap: Snapshot, person: string): CompromisedShare[] {
  const all = heldShares(snap, person);
  return all.filter((h) => h.share.state === 'compromised' && !hasSuccessor(snap, person, h, all)).map((h) => {
    const state = snap.model.items.get(itemKey(person, h.share.calendar, 'cal.calendar'))?.result.state;
    return { item: h.item, calendar: h.share.calendar, name: state && !state.tombstoned && typeof state.fields.name === 'string' ? state.fields.name : '' };
  });
}

/** A calendar this person shares now, for "Where your data goes" (spec 09 B.9, 14 §10): its name (empty when it has none) and the relays its code names. */
export interface SharedNow { item: string; name: string; relays: readonly string[] }

/** The viewer's shares that are `on`, each with its calendar's name and relays. A paused, stopped or compromised share sends nothing, so it is not listed. Driven by the snapshot, as `compromisedShares` is. */
export function sharedNow(snap: Snapshot, person: string): SharedNow[] {
  const all = heldShares(snap, person);
  return all.filter((h) => h.share.state === 'on' && !hasSuccessor(snap, person, h, all)).map((h) => {
    const state = snap.model.items.get(itemKey(person, h.share.calendar, 'cal.calendar'))?.result.state;
    return { item: h.item, name: state && !state.tombstoned && typeof state.fields.name === 'string' ? state.fields.name : '', relays: h.share.relays };
  });
}

/** The lines of the name warning at Share (B.7): the calendar's name, then each event, each with the names it names. */
export function nameHitLines(hits: readonly NameHit[], join: (names: readonly string[]) => string): ShareLine[] {
  return hits.map((hit): ShareLine => hit.kind === 'calendar'
    ? { id: 'calendar.share.namesInCalendar', values: { names: join(hit.names) } }
    : { id: 'calendar.share.namesInEvent', values: { title: hit.text, names: join(hit.names) } });
}
