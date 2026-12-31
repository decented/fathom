import type { ProfileSession } from '../../app/runtime';
import type { Snapshot } from '../../core/pipeline/rebuild';
import { itemKey } from '../../core/model/context';
import { isPlainObject } from '../../core/facts/content';
import { childPolicy } from '../../ai/child-policy';
import { settingsItem } from './requests';
import { todayLocal } from '../log/browser';

function usage(snap: Snapshot, owner: string, day: string) {
  const id = settingsItem(snap, owner) ?? snap.ledger.record.vaults.find((v) => v.pubkey === owner)?.vaultId;
  if (!id) return null;
  const state = snap.model.items.get(itemKey(owner, id, 'settings'))?.result.state;
  if (state?.tombstoned) return null;
  let total = 0;
  for (const [k, v] of Object.entries(state?.fields ?? {})) {
    if (
      /^ai_usage_[0-9a-f]{64}$/.test(k) &&
      isPlainObject(v) &&
      v.day === day &&
      Number.isSafeInteger(v.tokens) &&
      typeof v.tokens === 'number' &&
      v.tokens > 0
    )
      total += v.tokens;
  }
  return { id, state, total };
}

/**
 * Spec 12 §2: a child's soft daily budget, summed over every device for the local day. A child whose vault has no usage yet has used nothing (the record falls back to
 * the vault's id), so a child who has never used AI can start. Adults, and anyone who is not a listed child, are unlimited. A child whose AI is off, or whose policy is ambiguous, is not.
 */
export function budgetAvailable(snap: Snapshot, person: string, day = todayLocal()) {
  const child = childPolicy(snap, person);
  if (!child) return !snap.ledger.record.children.some((c) => c.pubkey === person);
  const record = usage(snap, person, day);
  return !!record && child.enabled && record.total < child.budget;
}

/** Spec 12 §2: the tokens the provider reported, else the characters sent and received divided by four (at least 1). */
export function estimateTokens(reported: number | undefined, characters: number): number {
  return reported ?? Math.max(1, Math.ceil(characters / 4));
}

/** Each device writes its own field. Reconciled totals include other devices without replacing their updates. */
export async function accountUsage(session: ProfileSession, tokens: number, day: string) {
  const { person, device } = session.profile;
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error('Invalid usage');
  for (let attempt = 0; attempt < 3; attempt++) {
    const snap = session.snapshot();
    if (session.closed || !snap) throw new Error('Closed');
    if (!childPolicy(snap, person)) return;
    const record = usage(snap, person, day);
    if (!record) throw new Error('Settings unavailable');
    const field = 'ai_usage_' + device,
      previous = record.state?.fields[field];
    const prior =
      isPlainObject(previous) &&
      previous.day === day &&
      typeof previous.tokens === 'number' &&
      Number.isSafeInteger(previous.tokens)
        ? Math.max(0, previous.tokens)
        : 0;
    const r = await session.fathom().saveMany(
      [
        {
          vaultOwner: person,
          tierName: 'own',
          content: {
            type: 'settings',
            op: record.state ? 'edit' : 'create',
            item: record.id,
            set: {
              ...(!record.state ? { style: 'captain' } : {}),
              [field]: { day, tokens: Math.min(Number.MAX_SAFE_INTEGER, prior + tokens) },
            },
          },
        },
      ],
      {
        expectedRecord: snap.ledger.record.eventId,
        expectedItems: [
          { vaultOwner: person, type: 'settings', item: record.id, factIds: record.state?.factIds ?? null },
        ],
      },
    );
    if (r.ok) return;
    if (r.reason !== 'refused' || r.detail !== 'stale-item') break;
  }
  throw new Error('Usage unavailable');
}

/**
 * Spec 12 §2: counts one request against the budget, once, from the moment it leaves the device. A reply counts what the provider reports, else the characters both
 * ways; a request whose reply was dropped, failed or timed out counts the characters sent. One that never left counts nothing. `request` calls `sent` as it goes.
 */
export async function countedRequest<T extends object>(
  session: ProfileSession,
  day: string,
  characters: number,
  request: (sent: () => void) => Promise<T>,
): Promise<T> {
  let left = false;
  let reply: T;
  try {
    reply = await request(() => {
      left = true;
    });
  } catch (error) {
    // The failure that matters is the request's own; a session closed meanwhile can write nothing.
    if (left) await accountUsage(session, estimateTokens(undefined, characters), day).catch(() => {});
    throw error;
  }
  const { text, tokens } = reply as { text?: string; tokens?: number };
  await accountUsage(session, estimateTokens(tokens, characters + (text?.length ?? 0)), day);
  return reply;
}
