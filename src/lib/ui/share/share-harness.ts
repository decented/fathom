import { render } from 'svelte/server';
import { expect, vi } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { type Device, type Family, snapOf } from '../../../../test/fixtures/two-adults';
import { familyFact, latestRecordEvent, nextRecord } from '../../app/records';
import { liveSnapshot } from '../log/live.svelte';
import { type Answer, question } from './asking.svelte';
import { type Asked, questionOf } from './question';
import { at, shellAt } from './share-shell';

// What the tests of the question stand on: what it says on the device in front of the person (`at.device`, share-shell.ts), and an answer to it.

export const flat = (html: string): string => html.replace(/<!--.*?-->/g, '').replace(/<[^>]*>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

/** Waits for the question to come up. */
export async function asked(): Promise<void> { await vi.waitFor(() => expect(question.now).not.toBeNull(), { timeout: 5_000 }); }
/** What the question says on this device now, as its dialog works it out. */
export function saying(): Asked {
  const now = question.now!, snap = liveSnapshot().value!, look = now.look(snap);
  if (!look) throw new Error('the question gives nobody anything');
  return questionOf({ snap, viewer: at.device.person, device: at.device.key.pubkey, tz: 'UTC', shown: now.shown, nameOf: (p) => shellAt.snap.people.find((m) => m.pubkey === p)?.name }, look);
}
/** The whole dialog, as words. */
export async function dialog(): Promise<string> {
  const { default: ShareQuestion } = await import('./ShareQuestion.svelte');
  return flat(render(ShareQuestion, { props: { asking: question.now! } }).body);
}
/** A press: "Share" stands for what the dialog shows at that moment, or for what it showed before (`key`). */
export function press(kind: Answer['kind'], key?: string): void { question.now!.answer(kind === 'share' ? { kind, key: key ?? saying().key } : { kind }); }

/** The managing guardian's record gets another guardian, as when somebody joins the family. */
export async function joins(f: Family, by: Device, name = 'Gran'): Promise<void> {
  const prev = latestRecordEvent(snapOf(by)) ?? f.sc.fx.recordEvents.at(-1)!, was = JSON.parse(prev.content) as { guardians: unknown[] };
  const content = nextRecord(prev, { guardians: [...was.guardians, { pubkey: 'ab'.repeat(32), name, colour: 'purple' }] } as Parameters<typeof nextRecord>[1]);
  // The made-up family's first records came with its store; the new one follows them as facts.
  const first = latestRecordEvent(snapOf(by)) ? [] : f.sc.fx.recordEvents.map(familyFact);
  const saved = await by.f.saveMany([...first, familyFact(signDeterministic({ kind: 4464, tags: [], created_at: prev.created_at + 1, content }, f.sc.fx.people.mum.key.secretKey))]);
  expect(saved.ok, JSON.stringify(saved.ok ? '' : saved)).toBe(true);
}
