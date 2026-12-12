import type { AppComposition } from '../../src/lib/ui/shell/root';
type Send = NonNullable<AppComposition['deviceSetupHelloTransport']>['send'];
let sequence = 0, terminal = 0;
let pending: { id: number; wire: string; signal: AbortSignal; heldNames: (string | null)[]; finish(): void } | null = null;
// Trusted HOST fixture only, default production Layout supplies no service.
// This actual producer promise includes its entire controlled I/O and cleanup.
const original: Send = async function(this: unknown,input) {
  if (this !== undefined || !Object.isFrozen(input) || Object.keys(input).sort().join(',') !== 'authenticate,relays,signal,wire' || !Object.isFrozen(input.relays)) throw Error('hello callback authority leak');
  if (pending) throw Error('overlapping hello fixture producer');
  const heldNames = ((await navigator.locks.query()).held ?? []).map(lock => lock.name ?? null);
  let finish!: () => void; const actual = new Promise<void>(resolve => { finish = resolve; });
  const owner = { id: ++sequence,wire: input.wire,signal: input.signal,heldNames,finish }; pending = owner;
  try { await actual; }
  finally { terminal++; if (pending === owner) pending = null; }
};
export const helloTransport: { send: Send } = { send: original };
export function retargetHelloHost(): void { helloTransport.send = async () => { throw Error('mutable host backend was incorrectly retained'); }; }
export function pendingHelloInput() { return pending && Object.freeze({ id: pending.id,wire: pending.wire,aborted: pending.signal.aborted,heldNames: [...pending.heldNames] }); }
export function retireHelloInput(id?: number): void { if (pending && (id === undefined || id === pending.id)) pending.finish(); }
export function helloTransportState() { return { dispatched: sequence,terminal,pending: !!pending,aborted: pending?.signal.aborted ?? false }; }
