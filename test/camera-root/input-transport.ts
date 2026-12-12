import type { AppComposition } from '../../src/lib/ui/shell/root';
type Collect = NonNullable<AppComposition['deviceSetupInputTransport']>['collect'];
let sequence = 0, terminal = 0;
let pending: { id: number; signal: AbortSignal; heldNames: (string | null)[]; accept(wire: string): void; finish(): void } | null = null;
// The host supplies ciphertext only; actual mounted controllers own native admission.
const original: Collect = async function (this: unknown, input) {
  if (this !== undefined || !Object.isFrozen(input) || Object.keys(input).sort().join(',') !== 'accept,authenticate,device,open,relays,signal') throw Error('target input callback authority leak');
  if (pending) throw Error('overlapping actual target input producer');
  const heldNames = ((await navigator.locks.query()).held ?? []).map(lock => lock.name ?? null);
  let finish!: () => void; const actual = new Promise<void>(resolve => { finish = resolve; });
  const owner = { id: ++sequence, signal: input.signal, heldNames, accept: input.accept, finish }; pending = owner;
  try { await actual; } finally { terminal++; if (pending === owner) pending = null; }
};
export const inputTransport: { collect: Collect } = { collect: original };
export function retargetInputHost(): void { inputTransport.collect = async () => { throw Error('mutable target input host was incorrectly retained'); }; }
export function pendingTargetInput() { return pending && Object.freeze({ id: pending.id, aborted: pending.signal.aborted, heldNames: [...pending.heldNames] }); }
export function feedTargetInput(wires: readonly string[]): void { if (!pending) throw Error('no actual target input producer'); for (const wire of wires) pending.accept(wire); }
export function retireTargetInput(id?: number): void { if (pending && (id === undefined || id === pending.id)) pending.finish(); }
export function targetInputTransportState() { return { dispatched: sequence, terminal, pending: !!pending, aborted: pending?.signal.aborted ?? false }; }
