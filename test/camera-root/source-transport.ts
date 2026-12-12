import type { AppComposition } from '../../src/lib/ui/shell/root';
type Send = NonNullable<AppComposition['deviceSetupSourceTransport']>['send'];
let sequence = 0, terminal = 0;
let pending: { id: number; wires: readonly string[]; signal: AbortSignal; heldNames: (string | null)[]; finish(): void } | null = null;
// Trusted fixture ciphertext callback only. No production destination is added.
const original: Send = async function (this: unknown, input) {
  if (this !== undefined || !Object.isFrozen(input) || !Object.isFrozen(input.wires) || Object.keys(input).sort().join(',') !== 'authenticate,delivered,index,relays,signal,wires' || !(input.delivered instanceof Map)) throw Error('source callback authority leak');
  if (pending) throw Error('overlapping actual source producer');
  const heldNames = ((await navigator.locks.query()).held ?? []).map(lock => lock.name ?? null);
  let finish!: () => void; const actual = new Promise<void>(resolve => { finish = resolve; });
  const owner = { id: ++sequence, wires: input.wires, signal: input.signal, heldNames, finish }; pending = owner;
  try { await actual; } finally { terminal++; if (pending === owner) pending = null; }
};
export const sourceTransport: { send: Send } = { send: original };
export function retargetSourceHost(): void { sourceTransport.send = async () => { throw Error('mutable source host was incorrectly retained'); }; }
export function pendingSourceInput() { return pending && Object.freeze({ id: pending.id, wires: pending.wires, aborted: pending.signal.aborted, heldNames: [...pending.heldNames] }); }
export function retireSourceInput(id?: number): void { if (pending && (id === undefined || id === pending.id)) pending.finish(); }
export function sourceTransportState() { return { dispatched: sequence, terminal, pending: !!pending, aborted: pending?.signal.aborted ?? false }; }
