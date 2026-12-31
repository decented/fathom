import type { AddChildState } from '../../app/family';

// What the screens show of an add-a-child under way (spec 01 §5; app/family.ts).

/** The flow whose pairing the code belongs to: adding a child, or adding a guardian to a family with children (01 §6 step 2). Both can be under way. */
export type CodeFor = 'child' | 'guardian';

/**
 * The code that pairs with a child's Signet, when it is to be drawn: the child it is for and the flow that asked, else null. It shows whenever there is a code and its flow is under
 * way, whatever that flow's state: only a pairing that is waiting has a code, and a link can be asked for late (a guardian who came after the child's vault was made needs one too).
 */
export function pairingShown(a: { childUri: string | null; hidden: boolean; codeFor: CodeFor; adding: string | null; linking: string | null }): { child: string; codeFor: CodeFor } | null {
  const child = a.codeFor === 'child' ? a.adding : a.linking;
  return a.childUri === null || a.hidden || child === null ? null : { child, codeFor: a.codeFor };
}

const ACCEPTED: readonly AddChildState[] = ['recorded', 'saved'];
/** Whether giving up is offered: not once a version of the add was accepted, unless the record no longer lists it (`listed`; another version replaced it, 01 §5). `cancelAddChild` decides. */
export const canCancelAdd = (state: AddChildState, listed: boolean): boolean => !listed || !ACCEPTED.includes(state);
