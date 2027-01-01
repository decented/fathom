import type { StaysRemovedList } from './confirm';

/**
 * What a restore waits for before it cuts the old device (spec 02 §2 "The relays are read before the cut"), carried in the refusal's detail for the banner to word. `relays`: not read through
 * (`inbox`: the messages to the person's identity; `part`: read as far as these relays can give it, but not all of what was written in one second, 05 §6). `missing`: read, and `count` items of the old device are known to be missing; `unsure`: a family record is, or the old device isn't one the
 * relays can be asked for. `device`: read, and there is another device of the person, `device`, which the recovery would remove too: the family lists it, or hasn't confirmed it (`unconfirmed`); `children`: whose devices it set up; `again`: this device had bound itself before, so the restore can't be given up any more. `keys`: read, the messages to the person too, and the newest root of their own vault, `root`, isn't there, nor has a device in use shown that it has it (04 §6). `later`: more kept arriving each time the signer was asked. `stay`: other devices stay removed, `names` those to tell of, or `hidden` items the old device wrote after it was removed stay hidden (02 §4), and `more` unconfirmed devices, beside those asked about by name, are removed too. `others`: the family lists another device, which may still hold them.
 * `unseen`: the old device wrote in these children's vaults, and nothing there can be read here, so it may have set up a device for one of them that nobody can be asked about yet.
 * `apart`: sync is off, and `names` are the family's other adults, who and the person won't see each other's entries until it is on; `managing`: whether the person manages the family.
 * `child`: a device, `label`, that the old one had set up for the child `name`, who may still use it; the wait handed back with `remove` says that it goes, without it that it stays. In `stay`, `kids`: children's devices that go
 * with the old one, told by name (`more`: the rest): the profiles that lived on it (`lived`), or devices the family hasn't confirmed.
 */
export type RestoreWait = ({ kind: 'relays'; relays: string[]; managing: boolean; part?: true } | { kind: 'missing'; count: number; unsure: boolean } | { kind: 'device'; device: string; label: string; children: string[]; unconfirmed?: true; again?: true } | { kind: 'later' } | { kind: 'apart'; names: string[]; managing: boolean } | { kind: 'keys'; root: string } | { kind: 'unseen'; children: string[]; names: string[] } | { kind: 'stay'; names: StaysRemovedList; stay: { device: string; person: string; cut: string }[]; hidden: number; more?: string[]; kids?: KidsNamed }
  | { kind: 'child'; device: string; label: string; name: string; remove?: true }) & { others: boolean };
/** Children's devices that go with the replaced one, as the person is told of them (spec 02 §2). */
export interface KidsNamed { named: StaysRemovedList; more: string[]; lived: boolean }
export const WAIT_PREFIX = 'restore-wait:';

/** The wait a refusal's detail carries, or null for any other detail. Apart from backup.ts, which is not on the first page. */
export function readRestoreWait(detail: string | undefined): RestoreWait | null {
  return detail?.startsWith(WAIT_PREFIX) === true ? JSON.parse(detail.slice(WAIT_PREFIX.length)) as RestoreWait : null;
}
