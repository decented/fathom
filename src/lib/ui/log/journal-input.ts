import type { Snapshot } from '../../core';
import type { EpochAccess } from '../../core/family/readership';
import type { ProfileSession } from '../../app/runtime';
import type { JournalInput } from '../../ai/journal';
import { childPolicy, ageYears } from '../../ai/child-policy';
import type { Style } from '../style';
import { guidanceContext } from '../../views/guidance';
import { calendarAccess } from '../../app/audience-access';
import { deviceClock } from '../plan/browser';
import { todayLocal } from './browser';
import type { EntryEditor } from './editor.svelte';

/** Spec 12 §5: the minor safety layer applies to every child profile under 18, and to one whose age cannot be worked out. A 16 or 17-year-old is a minor. */
export function minorAt(birth: string | undefined, date: string): boolean {
  if (birth === undefined) return false;
  const age = ageYears(birth, date);
  return age === null || age < 18;
}

/** Only the author can share this open session. Project explicit fields even from an authorised snapshot. */
export function journalInput(session: ProfileSession, editor: EntryEditor, style: Style): JournalInput {
  const snap = session.snapshot(),
    owner = session.profile.person;
  if (!snap || session.closed || editor.kind !== 'new' || owner !== editor.owner) throw new Error('Entry unavailable');
  return projectedInput(snap, owner, session.fathom(), session.profile.id, style, editor.text, [
    ...editor.turns,
    ...(editor.step === 'write' ? editor.pendingJournalTurns() : []),
  ]);
}

export function projectedInput(
  snap: Snapshot,
  owner: string,
  access: EpochAccess,
  /** The open profile, whose copy links say which follow a copy in the day's context came from. */
  profile: string,
  style: Style,
  text: string,
  turns: JournalInput['turns'],
): JournalInput {
  const context = guidanceContext(snap, owner, deviceClock(), undefined, calendarAccess(snap, access, profile));
  const child = childPolicy(snap, owner);
  const member = snap.ledger.record.children.find((c) => c.pubkey === owner);
  const age = member ? ageYears(member.birth, todayLocal()) : null;
  const input: JournalInput = {
    minor: minorAt(member?.birth, todayLocal()),
    band: context.band,
    style,
    turns: turns.map(({ from, text }) => ({ from, text })),
    text,
    projects: context.projects.map(({ id, title }) => ({ id, title })),
    todos: context.todos.map(({ id, title }) => ({ id, title })),
    events: context.events.map(({ title }) => ({ title })),
  };
  if (child?.fields.share_name === true) input.firstName = child.member.name.trim().split(/\s+/)[0];
  if (child?.fields.share_age === 'years' && typeof age === 'number') input.age = age;
  return input;
}
