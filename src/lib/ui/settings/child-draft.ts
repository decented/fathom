import type { AddChildInput } from '../../app/family';

// The "Add a child" form goes away while the flow runs. What the person typed is kept here, in memory only, so cancelling the flow's question gives the form back as it was. It is held
// against the open profile's session: another profile's form never sees it, and it goes with the session.
const drafts = new WeakMap<object, AddChildInput>();

export function keepChildDraft(session: object, input: AddChildInput): void {
  drafts.set(session, input);
}

/** What the form starts with: the kept input, once, unless that child has since been added to the family (`children`, from the accepted record). */
export function takeChildDraft(session: object, children: readonly { name: string; birth: string | null }[]): AddChildInput | null {
  const kept = drafts.get(session) ?? null;
  drafts.delete(session);
  return kept !== null && children.some((c) => c.name === kept.name && c.birth === kept.birth) ? null : kept;
}
