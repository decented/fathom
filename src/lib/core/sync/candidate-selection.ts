import { HEX64 } from '../bytes';
import type { FactCandidateSelectionResult, FiniteFactIngressResult, FiniteFactQuery, FiniteFactReceiveProgress, FiniteFactReceiveRefusal } from './finite-receive-types';

export class InvalidCandidateIds extends Error {}
/** Bound before deduplication. Never invoke an untrusted iterator or inspect a
 * later field after the private captured generation has retired. */
export function captureCandidateIds(input: unknown, current: () => void): readonly string[] {
  current();
  const array = Array.isArray(input); current();
  if (!array) throw new InvalidCandidateIds();
  const length = input.length; current();
  if (!Number.isSafeInteger(length) || length < 1 || length > 256) throw new InvalidCandidateIds();
  const ids = new Set<string>();
  for (let index = 0; index < length; index++) {
    current(); const own = Object.hasOwn(input, index); current();
    if (!own) throw new InvalidCandidateIds();
    const value: unknown = input[index]; current();
    if (typeof value !== 'string' || value.length !== 64 || !HEX64.test(value)) throw new InvalidCandidateIds();
    ids.add(value);
  }
  current(); return Object.freeze([...ids].sort());
}
export interface CandidateSelectionPorts {
  current(): void;
  capture(): FiniteFactQuery;
  ingest(wire: string, signal: AbortSignal): Promise<FiniteFactIngressResult>;
  progress(): FiniteFactReceiveProgress;
  reason(cause: unknown): FiniteFactReceiveRefusal;
  retiring(reason: FiniteFactReceiveRefusal): void;
  release(): void;
}
export interface OwnedCandidateSelection {
  result: Promise<FactCandidateSelectionResult>;
  retire(reason: FiniteFactReceiveRefusal): void;
}
const NativeController = AbortController, abortNative = AbortController.prototype.abort;
/** Local narrowing only. The issuer reserves its physical holder before this
 * inert startup; no transport or disclosure permission is created. */
export function createOwnedCandidateSelection(ports: CandidateSelectionPorts): OwnedCandidateSelection {
  const controller = new NativeController(), work = new NativeController();
  let starting = true, invoking = 0, finished = false, stopped: FiniteFactReceiveRefusal | null = null;
  let resolveSettled!: () => void;
  const settled = new Promise<void>(yes => { resolveSettled = yes; });
  function finish(): void {
    if (finished || stopped === null || starting || invoking) return;
    finished = true; ports.release(); resolveSettled();
  }
  function retire(reason: FiniteFactReceiveRefusal): void {
    if (stopped !== null || finished) return;
    invoking++;
    try { stopped = reason; ports.retiring(reason); abortNative.call(work, reason); abortNative.call(controller, reason); }
    finally { invoking--; finish(); }
  }
  function check(): void {
    if (stopped !== null) throw stopped;
    ports.current();
    if (stopped !== null) throw stopped;
  }
  const refusal = (reason: FiniteFactReceiveRefusal): FiniteFactIngressResult => ({ kind: 'refused', reason, progress: ports.progress() });
  function ingest(wire: string): Promise<FiniteFactIngressResult> {
    if (stopped !== null || finished) return Promise.resolve(refusal(stopped ?? 'stale-scope'));
    if (invoking) return Promise.resolve(refusal('busy'));
    invoking++; // Reserve before policy callbacks or any input inspection.
    let raw: Promise<FiniteFactIngressResult>;
    try { check(); raw = Promise.resolve(ports.ingest(wire, work.signal)); }
    catch (cause) { raw = Promise.reject(cause); }
    // Own the actual Core ingress, including its queued lock and native work.
    return raw.catch(cause => {
      const reason = stopped ?? ports.reason(cause); retire(reason); return refusal(reason);
    }).finally(() => { invoking--; finish(); });
  }
  const result = Promise.resolve().then((): FactCandidateSelectionResult => {
    try {
      check(); const query = ports.capture(); check();
      const operation = Object.freeze({ query, signal: controller.signal, settled, ingest, cancel: () => retire('cancelled') });
      check(); return { kind: 'ready', operation };
    } catch (cause) {
      const reason = stopped ?? ports.reason(cause); retire(reason); return { kind: 'refused', reason };
    } finally { starting = false; finish(); }
  });
  return { result, retire };
}
