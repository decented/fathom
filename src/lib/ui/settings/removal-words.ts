import type { Confirmation } from '../../app/confirm';
import { t, type MessageId } from '../t';
import { momentLabel } from './format';

type Removal = Extract<Confirmation, { kind: 'remove-child-profile' }>;
type Id = Extract<MessageId, `family.confirm.remove${string}`>;

/** What the question before a child's profile is removed says under its title, in order (spec 15 §3): only what is true of the profile as it stands. The first is what the removal does; the rest is what is lost with it. */
export function removalWords(r: Removal): { id: Id; count?: string }[] {
  const out: { id: Id; count?: string }[] = [{ id: r.unlisted ? 'family.confirm.removeUnlisted' : r.removed ? 'family.confirm.removeAlready' : r.dropsUnconfirmedWork ? 'family.confirm.removeBodyDrop' : 'family.confirm.removeBody' }];
  if (r.lost !== undefined) out.push({ id: 'family.confirm.removeLost', count: String(r.lost) });
  if (r.drafts !== undefined) out.push({ id: r.draftsSealed ? 'family.confirm.removeDraftsSealed' : 'family.confirm.removeDrafts', count: String(r.drafts) });
  if (r.drafts !== undefined && r.keepDrafts) out.push({ id: 'family.confirm.removeDraftsKeep' });
  return out;
}

/** What the question before one of a person's own devices is removed says of what will be hidden, and how to keep it (02 §4): `count` items lie after its last batch, made at `since`, or it has no batch. The words Settings, Sync shows are quoted from that message. */
export function hiddenWords(count: number, since: number | undefined, solo: boolean): string {
  const params = { count: String(count), time: since === undefined ? '' : momentLabel(since) };
  const hidden = since === undefined ? t(solo ? 'solo.devices.confirm.hiddenAll' : 'devices.confirm.hiddenAll', params) : t(solo ? 'solo.devices.confirm.hiddenAfter' : 'devices.confirm.hiddenAfter', params);
  return `${hidden} ${t('devices.confirm.keepFirst', { words: t('today.allConfirmed') })}`;
}
