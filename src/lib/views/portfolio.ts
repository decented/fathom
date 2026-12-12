import type { Snapshot } from '../core';
import { type Can, canOf } from './authority';
import { entryDetail, entryForm, type MediaRef, type Turn } from './entries';
import { byLDesc, type Confirmation, confirmationOf, liveItems, liveOf, optStr, projectDeleted, str, strList } from './shared';
import { timeline } from './timeline';

// Portfolios (spec 10 §3): a saved selection from one person's timeline, and the readable document made from it. Pure; the readable document
// carries no proof (spec 10 §3 output 1) and reads only what is on this device. Limits are those of the `portfolio` fact (spec 06 §4).

export const PORTFOLIO_TITLE_MAX = 200;
export const PORTFOLIO_ITEMS_MAX = 500;
export const PORTFOLIO_OVERALL_MAX = 4000;
export const PORTFOLIO_ITEM_NOTE_MAX = 2000;

/** What a portfolio can hold: the things the timeline shows as work (not removed positions). */
export type PortfolioItemKind = 'entry' | 'project' | 'todo';

/** A portfolio's own fields, read defensively (the core already enforced the shape; later edits may leave stray map keys behind, which are dropped here). */
export interface PortfolioFields {
  title: string;
  dateFrom: string;
  dateTo: string;
  /** Item ids in the chosen order, each once. */
  items: string[];
  overall: string;
  /** Per-item notes, only for ids in `items`. */
  itemNotes: ReadonlyMap<string, string>;
  /** The ids whose photos go in the document; the rest are shown without photos. */
  includeMedia: ReadonlySet<string>;
}

export interface PortfolioRow extends PortfolioFields {
  id: string;
  owner: string;
  /** `l` and event id of the creating fact: the stable place it sorts at (spec 03 §6). */
  l: string;
  factId: string;
  confirmation: Confirmation;
  can: Can;
}

function plain(x: unknown): Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
}

export function portfolioFields(fields: Readonly<Record<string, unknown>>): PortfolioFields {
  const items = [...new Set(strList(fields.items))];
  const inList = new Set(items);
  const notes = plain(fields.notes);
  const itemNotes = new Map<string, string>();
  for (const [k, v] of Object.entries(plain(notes.items))) if (inList.has(k) && typeof v === 'string' && v !== '') itemNotes.set(k, v);
  const includeMedia = new Set<string>();
  for (const [k, v] of Object.entries(plain(fields.include_media))) if (inList.has(k) && v === true) includeMedia.add(k);
  return { title: str(fields.title), dateFrom: str(fields.date_from), dateTo: str(fields.date_to), items, overall: str(notes.overall), itemNotes, includeMedia };
}

/** The portfolios of one person, newest first (spec 10 §3). `viewer` decides which buttons each carries. */
export function portfolios(snap: Snapshot, person: string, viewer: string): PortfolioRow[] {
  const out: PortfolioRow[] = [];
  for (const p of liveItems(snap).get('portfolio') ?? []) {
    if (p.owner !== person) continue;
    out.push({ ...portfolioFields(p.fields), id: p.id, owner: person, l: p.first.l, factId: p.first.id, confirmation: confirmationOf(p.last), can: canOf(snap, viewer, { type: 'portfolio', id: p.id, owner: person }) });
  }
  return out.sort((a, b) => byLDesc({ l: a.l, id: a.factId }, { l: b.l, id: b.factId }));
}

/** One portfolio, or null if it is unknown or deleted. */
export function portfolioDetail(snap: Snapshot, owner: string, id: string, viewer: string): PortfolioRow | null {
  return portfolios(snap, owner, viewer).find((p) => p.id === id) ?? null;
}

/** One thing the person may put in a portfolio: an entry, a project (it may have several dates on the timeline) or a to-do that is done. */
export interface PortfolioChoice {
  id: string;
  kind: PortfolioItemKind;
  /** '' for an entry without a title: the screen words that. */
  title: string;
  /** The first of `dates`: the entry's date, the day a project started, the day a to-do was ticked. */
  date: string;
  /** Every date the timeline shows it on, earliest first. */
  dates: string[];
  /** Photos an entry carries; 0 for the rest. */
  photos: number;
  /** The timeline's own order: the `l` of the row that gave `date`. */
  l: string;
  factId: string;
}

/**
 * What the builder offers (spec 10 §3: "pick and order items from the timeline"): the timeline's entries, projects and done to-dos, one choice per item,
 * newest first. Removed positions are not choices. Dates are the timeline's, in the viewer's zone.
 */
export function portfolioChoices(snap: Snapshot, person: string, tz: string): PortfolioChoice[] {
  const byId = new Map<string, PortfolioChoice>();
  // The timeline lists months newest first and each month newest first, so the last row of an item is its earliest.
  for (const month of timeline(snap, person, { kinds: ['entry', 'project', 'todo'] }, tz)) {
    for (const item of month.items) {
      if (item.kind === 'removed') continue;
      const have = byId.get(item.id);
      if (have) {
        have.dates.unshift(item.date);
        have.date = item.date;
        have.l = item.l;
        have.factId = item.factId;
        continue;
      }
      const photos = item.kind === 'entry' ? entryForm((k) => liveOf(snap, person, item.id, 'entry')?.fields[k]).media.filter((m) => m.type === 'photo').length : 0;
      byId.set(item.id, { id: item.id, kind: item.kind, title: item.title, date: item.date, dates: [item.date], photos, l: item.l, factId: item.factId });
    }
  }
  return [...byId.values()].sort((a, b) => (a.date === b.date ? byLDesc({ l: a.l, id: a.factId }, { l: b.l, id: b.factId }) : a.date < b.date ? 1 : -1));
}

/** The choices with a date inside `from`..`to` (inclusive), oldest first: what "Select everything in these dates" adds (the home-education case). */
export function choicesInDates(choices: readonly PortfolioChoice[], from: string, to: string): PortfolioChoice[] {
  return choices
    .filter((c) => c.dates.some((d) => d >= from && d <= to))
    .sort((a, b) => (a.date === b.date ? -byLDesc({ l: a.l, id: a.factId }, { l: b.l, id: b.factId }) : a.date < b.date ? -1 : 1));
}

/** One item of the readable page. */
export interface DocumentItem {
  id: string;
  kind: PortfolioItemKind;
  date: string;
  /** '' for an entry without a title. */
  title: string;
  /** An entry's text, a project's description or a to-do's notes. */
  text: string;
  /** A guided entry's answers, with the questions, in order. */
  turns: Turn[];
  summary: string;
  /** Photos only, and only when the portfolio includes this item's photos. */
  photos: MediaRef[];
  /** Photos the entry has that the portfolio leaves out (so the page can say so). */
  photosLeftOut: number;
  projectNames: string[];
  /** The person's note for this item, '' if none. */
  note: string;
}

export interface PortfolioDocument {
  id: string;
  owner: string;
  title: string;
  dateFrom: string;
  dateTo: string;
  overall: string;
  /** In the chosen order; items this device can't show (deleted, a to-do not ticked, not synced here, or unreadable) are not in it. */
  items: DocumentItem[];
  /** How many chosen items were left out for that reason. */
  leftOut: number;
}

function projectTitle(snap: Snapshot, owner: string, id: string): string | null {
  if (projectDeleted(snap, owner, id)) return null;
  const p = liveOf(snap, owner, id, 'project');
  return p ? str(p.fields.title) : null;
}

/**
 * The readable document (spec 10 §3 output 1) for one portfolio: each chosen item in the chosen order with its date, title, words or answers, chosen
 * photos, project names and note. An item this device can't show (deleted, a to-do no longer done, not here yet, or one `viewer` can't read) is left out and counted.
 * Pure and local: it makes no claim that anyone has read anything and carries no proof.
 */
export function portfolioDocument(snap: Snapshot, owner: string, id: string, viewer: string, tz: string): PortfolioDocument | null {
  const p = portfolioDetail(snap, owner, id, viewer);
  if (!p) return null;
  const choices = new Map(portfolioChoices(snap, owner, tz).map((c) => [c.id, c]));
  const items: DocumentItem[] = [];
  for (const itemId of p.items) {
    const choice = choices.get(itemId);
    if (!choice) continue;
    const note = p.itemNotes.get(itemId) ?? '';
    const base = { id: itemId, kind: choice.kind, date: choice.date, title: choice.title, note, summary: '', turns: [] as Turn[], photos: [] as MediaRef[], photosLeftOut: 0, projectNames: [] as string[], text: '' };
    if (choice.kind === 'entry') {
      const d = entryDetail(snap, owner, itemId, viewer);
      if (!d) continue;
      const photos = d.form.media.filter((m) => m.type === 'photo');
      const names = d.form.projectIds.map((pid) => projectTitle(snap, owner, pid)).filter((n): n is string => n !== null && n !== '');
      const withPhotos = p.includeMedia.has(itemId);
      items.push({ ...base, title: d.title, text: d.form.text, turns: d.form.turns, summary: d.form.summary ?? '', photos: withPhotos ? photos : [], photosLeftOut: withPhotos ? 0 : photos.length, projectNames: names });
    } else if (choice.kind === 'project') {
      const live = liveOf(snap, owner, itemId, 'project');
      if (!live) continue;
      items.push({ ...base, text: str(live.fields.description) });
    } else {
      const live = liveOf(snap, owner, itemId, 'todo');
      if (!live) continue;
      const pid = optStr(live.fields.project_id);
      const name = pid === null ? null : projectTitle(snap, owner, pid);
      items.push({ ...base, text: str(live.fields.notes), projectNames: name ? [name] : [] });
    }
  }
  return { id: p.id, owner, title: p.title, dateFrom: p.dateFrom, dateTo: p.dateTo, overall: p.overall, items, leftOut: p.items.length - items.length };
}

/** One item a portfolio hands to the evidence file screen (spec 10 §3 output 2, §4): the proof builder's own item fields, plus what the screen shows for it. */
export interface PortfolioProofItem {
  item: string;
  type: PortfolioItemKind;
  /** '' for an entry without a title: the screen words that. */
  title: string;
  date: string;
  /** Always true: the person can switch it off on the evidence file screen. */
  showText: true;
  /** The portfolio's own `include_media` switch for this item; only an entry has photos and recordings to include. */
  includeMedia: boolean;
}

export interface PortfolioProofSelection {
  title: string;
  /** In the portfolio's order. */
  items: PortfolioProofItem[];
  /** How many of the portfolio's items this device can't offer (deleted, a to-do no longer done, not here yet, or not the person's): not in `items`, and counted. */
  leftOut: number;
}

/**
 * The selection a portfolio hands to the evidence file screen (spec 10 §3 output 2): its items in its order, text shown for each, and photos and recordings
 * wherever its `include_media` says. An item the evidence file screen would not list for this person is left out and counted, as on the readable page.
 * Null if the portfolio is not there. Pure and local.
 */
export function portfolioProofSelection(snap: Snapshot, owner: string, id: string, viewer: string, tz: string): PortfolioProofSelection | null {
  const p = portfolioDetail(snap, owner, id, viewer);
  if (!p) return null;
  const choices = new Map(portfolioChoices(snap, owner, tz).map((c) => [c.id, c]));
  const items: PortfolioProofItem[] = [];
  for (const itemId of p.items) {
    const c = choices.get(itemId);
    if (c) items.push({ item: itemId, type: c.kind, title: c.title, date: c.date, showText: true, includeMedia: c.kind === 'entry' && p.includeMedia.has(itemId) });
  }
  return { title: p.title, items, leftOut: p.items.length - items.length };
}
