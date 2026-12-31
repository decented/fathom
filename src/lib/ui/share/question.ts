import { type FactType, itemKey, type SaveRequest, type Snapshot } from '../../core';
import { factsOf, shownFacts } from '../../core/model/dropped';
import type { LedgerFact } from '../../core/model/ledger';
import { markOf, WRITTEN_ON } from '../../core/model/present';
import { wordsIn } from '../../core/model/words';
import { dateIn } from '../../views';
import { entryForm, entryTitle } from '../../views/entries';
import { longDate } from '../log/format';
import { personNames } from '../person-names';
import { t } from '../t';
import { type Reader, type Row, rowsOf } from '../wording/wording';
import type { Look } from './asking.svelte';
import { audienceChildren, audienceReaders } from './audience';
import { keyOf, type Shown, tierReaders } from './widening';

// What the question says (spec 08 §4 "The question"). Loaded with its dialog.

export interface Added {
  key: string;
  /** What it was added to, where more than one thing goes. */
  title: string | null;
  heading: string;
  rows: readonly Row[];
}

export interface Asked {
  /** What a press of "Share" stands for. */
  key: string;
  heading: string;
  /** Everybody new, by name. A question with nobody to name isn't shown. */
  names: string;
  /** Everybody named can read these things now, and what they don't have is only what this save brings: "Save" and not "Share". */
  already: boolean;
  /** The other answer is "Go back" and not "Keep it private": they can read it already, or it is an event or a calendar, which the guardians read in any case. */
  back: boolean;
  /** Changes made on another of the person's devices that they may not have seen here, in full. */
  added: readonly Added[];
  /** What other people wrote that the person's form doesn't show, in full, by its writer's name. */
  written: readonly { by: string; name: string; pieces: readonly Added[] }[];
  /** The titles of everything else that goes. */
  others: readonly { key: string; title: string }[];
}

export interface Asker extends Omit<Reader, 'owner'> {
  /** This device. */
  device: string;
  shown?: Shown | undefined;
}

/** What an item will say: as it is now, with what the save sets in it. */
const fieldsOf = (snap: Snapshot, requests: readonly SaveRequest[], owner: string, item: string, type: FactType): Readonly<Record<string, unknown>> =>
  Object.assign({}, snap.model.items.get(itemKey(owner, item, type))?.result.state?.fields, ...requests.filter((r) => r.content.item === item && r.content.type === type && r.tierName !== 'private').map((r) => r.content.set));

function titleOf(fields: Readonly<Record<string, unknown>>, type: FactType): string {
  const title = type === 'entry' ? entryTitle(entryForm((k) => fields[k])) : String(fields.title ?? fields.summary ?? '');
  const only = type === 'cal.override' ? t('wording.onlyDate', { date: longDate(String(fields.recurrence_id)) }) : '';
  return [title, only].filter(Boolean).join(' · ') || t('entry.untitled');
}

/** An item that a move has given a fresh `create`: an older one is still here, or a purge says so once that is erased. */
const moved = (snap: Snapshot, owner: string, item: string, type: FactType): boolean =>
  factsOf(snap, itemKey(owner, item, type)).filter((f) => f.content.op === 'create').length > 1 || [...snap.ledger.facts.values()].some((f) => f.content.type === 'purge' && f.vaultOwner === owner && f.content.set?.item === item);

/**
 * What a private item would take with it that was written on another device and that the person may not have seen: a change without the mark (06 §3), so from an older Fathom that may not have known of the item's last
 * move, and whatever came after the form was opened. Only what still stands and would go: a field that was changed again since, or that the form replaces, is left out.
 */
function addedTo(ask: Asker, look: Look, owner: string, item: string, type: FactType): { f: LedgerFact; fields: Record<string, unknown>; done?: boolean }[] {
  const { snap, shown } = ask, move = look.requests.find((r) => r.content.item === item && r.content.type === type && r.content.op === 'create')?.content.set;
  const facts = shownFacts(snap, owner, item, type);
  if (!move || facts[0]?.tierName !== 'private') return [];
  const seen = shown?.item === item ? shown.facts : undefined, before = moved(snap, owner, item, type), last = new Map<string, LedgerFact>();
  for (const f of facts.slice(1)) for (const field of f.content.op === 'edit' ? Object.keys(f.content.set ?? {}) : ['done']) last.set(field, f);
  return facts.slice(1).flatMap((f) => {
    if (f.author === ask.device || !((before && markOf(f) === null) || (seen !== undefined && !seen.includes(f.id)))) return [];
    if (f.content.op !== 'edit') return last.get('done') === f ? [{ f, fields: {}, done: f.content.op === 'tick' }] : [];
    const fields = Object.fromEntries(Object.entries(f.content.set ?? {}).filter(([k, v]) => k !== WRITTEN_ON && last.get(k) === f && JSON.stringify(move[k] ?? null) === JSON.stringify(v)));
    return Object.keys(fields).length > 0 ? [{ f, fields }] : [];
  });
}

/**
 * A changed date of a series that goes along: the event's form shows the series alone. When another person wrote it last, or another of the person's devices, all that it says is shown, with who that was; null
 * when this device did, because then the person has it from here.
 */
function dateFrom(ask: Asker, owner: string, item: string): { f: LedgerFact; by: string | null; fields: Record<string, unknown> } | null {
  const { snap } = ask, f = shownFacts(snap, owner, item, 'cal.override').at(-1);
  if (!f || f.author === ask.device) return null;
  return { f, by: snap.ledger.devices.get(f.author)?.person ?? null, fields: Object.fromEntries(wordsIn(fieldsOf(snap, [], owner, item, 'cal.override'))) };
}

/** Everybody who can read an item as it is now. */
function readersNow(snap: Snapshot, owner: string, item: string, type: FactType): readonly string[] {
  const now = shownFacts(snap, owner, item, type)[0];
  if (!now) return [];
  return now.tierName === 'audience' ? audienceReaders(snap, audienceChildren(snap, owner, now.tierId) ?? []) : tierReaders(snap, owner, now.tierName);
}

/** Everybody new by name, in the family's own order, children last. */
export function namesOf(snap: Snapshot, readers: readonly string[]): string {
  const { guardians, children } = snap.ledger.record;
  return personNames([...guardians, ...children].filter((p) => readers.includes(p.pubkey)));
}

export function questionOf(ask: Asker, look: Look): Asked {
  const { snap, tz } = ask, { items, readers } = look.widening, names = namesOf(snap, readers);
  const about = (type: FactType, item: string, owner: string): string => titleOf(fieldsOf(snap, look.requests, owner, item, type), type);
  // What the person is looking at is "this"; anything else is called by its title. An event or a calendar is only ever asked about from its own form.
  const looking = items.find((i) => i.item === ask.shown?.item || i.type === 'cal.event' || i.type === 'cal.calendar'), project = items.find((i) => i.type === 'project'), main = project ?? looking ?? items[0]!;
  const added: Added[] = [], written = new Map<string, Added[]>(), others: { key: string; title: string }[] = [];
  for (const { type, item, vaultOwner } of items) {
    const title = about(type, item, vaultOwner), key = `${type}|${item}`, date = type === 'cal.override' ? dateFrom(ask, vaultOwner, item) : null;
    if (date) {
      const piece = { key: date.f.id, title, heading: longDate(dateIn(date.f.createdAt, tz)), rows: rowsOf(date.fields, { ...ask, owner: vaultOwner }, true) }, by = date.by ?? '';
      if (by === ask.viewer) added.push(piece); else written.set(by, [...written.get(by) ?? [], piece]);
      continue;
    }
    const pieces = addedTo(ask, look, vaultOwner, item, type);
    for (const { f, fields, done } of pieces) {
      const date = longDate(dateIn(f.content.at ?? f.createdAt, tz));
      added.push({ key: f.id, title: item === main.item ? null : title, heading: done === undefined ? date : t(done ? 'wording.markedDone' : 'wording.markedNotDone', { date }), rows: rowsOf(fields, { ...ask, owner: vaultOwner }, false) });
    }
    if (pieces.length === 0 && item !== main.item) others.push({ key, title });
  }
  const already = items.every((i) => { const now = readersNow(snap, i.vaultOwner, i.item, i.type); return readers.every((p) => now.includes(p)); }), back = already || main.type.startsWith('cal.');
  return { key: keyOf(look.widening), names, already, back, heading: already ? t('share.already', { names }) : main === looking && !project ? t('share.heading', { names }) : t('share.projectHeading', { title: about(main.type, main.item, main.vaultOwner), names }), added, written: [...written].map(([by, pieces]) => ({ by, name: ask.nameOf(by) ?? t('calendar.unknownPerson'), pieces })), others };
}
