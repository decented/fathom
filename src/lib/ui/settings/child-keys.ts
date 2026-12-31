import type { Waiting } from '../../app/scheduler';

// Which children's profiles this guardian cannot open (spec 15 §3 "A child profile whose key the guardian doesn't hold"), and what Settings shows for each. Settings opens no child's
// keys to find out: the child pass already looks, and says so on its row (`child-batch`, `key-lost`).

/** The refusals of a removal that setting the profile up again is the way on from: it will not open with what this guardian holds, or the child's link went after the person was told nothing is dropped (asked again, they are told what is). */
const SET_UP_AGAIN: readonly (string | undefined)[] = ['child-key-lost', 'child-no-device-key', 'child-link-gone', 'no-escrow'];

export interface ChildKeysSeen {
  /** Children with no key kept in this guardian's profile. */
  unkept: readonly string[];
  /** Children whose lock could not be reset because the key held does not open them, in this session. */
  unopened: readonly string[];
  /** Children whose removal is under way. */
  removing: readonly string[];
  /** The profile an add-a-child under way is making. */
  adding?: string | null;
  waiting: readonly Pick<Waiting, 'what' | 'reason' | 'profile' | 'detail'>[];
}

/** `status`: a removal is under way, so its progress is shown. `options`: "Keep the key" and "Set up again" are offered; while a removal runs, only once it was refused for one of the reasons above. */
export function childKeyView(id: string, seen: ChildKeysSeen): { status: boolean; options: boolean } {
  if (seen.removing.includes(id)) return { status: true, options: seen.waiting.some((w) => w.what === `remove-child:${id}` && SET_UP_AGAIN.includes(w.detail)) };
  // What was making the profile can't finish: setting it up again takes over from it.
  const stuck = seen.waiting.some((w) => (w.what === `child-profile:${id}` || (w.what === 'add-child' && seen.adding === id)) && SET_UP_AGAIN.includes(w.detail));
  return { status: false, options: stuck || seen.unkept.includes(id) || seen.unopened.includes(id) || seen.waiting.some((w) => w.what === 'child-batch' && w.reason === 'key-lost' && w.profile === id) };
}
