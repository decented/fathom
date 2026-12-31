import type { Device } from '../../../../test/fixtures/two-adults';

// The open profile in the tests of the question: the device in front of the person (`at.device`). It imports nothing that a test mocks, so that a mock can be made of it.

/** `undrawn`: a component is being drawn for the first time. The live snapshot is null then: it comes with an effect, once the component is on the page. */
export const at: { device: Device; readOnly: boolean; undrawn: boolean } = { device: null as unknown as Device, readOnly: false, undrawn: false };
const drafts = { open: async () => undefined, remove: async () => true, track: () => () => undefined, touch: () => undefined, flush: async () => undefined };
/** The shell as the screens see it, for the device in front of the person. */
export const shellAt = {
  get snap() {
    const { person, key, name, f } = at.device, record = f.snapshot()?.ledger.record;
    const people = [...(record?.guardians ?? []).map((p) => ({ ...p, role: 'guardian' })), ...(record?.children ?? []).map((p) => ({ ...p, role: 'child' }))];
    return { profile: { person, device: key.pubkey, role: name === 'child' ? 'child' : 'guardian' }, people, session: sessionOf(at.device), viewing: null, profiles: [] };
  },
  get editsHeld() { return at.readOnly; },
  weekStart: 1,
  after: () => () => undefined,
};
const sessions = new WeakMap<Device, object>();
export function sessionOf(d: Device): { fathom(): Device['f']; drafts: typeof drafts } {
  const have = sessions.get(d) ?? { fathom: () => d.f, drafts, snapshot: () => d.f.snapshot(), closed: false };
  sessions.set(d, have);
  return have as { fathom(): Device['f']; drafts: typeof drafts };
}
