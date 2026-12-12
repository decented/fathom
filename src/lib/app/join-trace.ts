/** Optional Join diagnostics. No platform APIs, identifiers, values or asynchronous work. */
export type JoinStage = 'HANDLER' | 'WITH_HOST' | 'MODULE' | 'PROFILE_READ' | 'ANSWERS_WRITE' | 'PROGRESS_CAS' | 'REFRESH' | 'RETRY' | 'OVERFLOW';
export type JoinStageStatus = 'ENTER' | 'RETURN' | 'REFUSED' | 'ERROR' | 'FINALLY' | 'UNKNOWN';
export type JoinStageSink = (stage: JoinStage, status: JoinStageStatus) => void;
type Fault = 'invalid' | 'overflow' | 'capacity' | 'additional-invocation' | 'late' | 'sink-failed' | 'retired-before-finally';
export type JoinTraceMessage =
  | Readonly<{ prefix: 'FATHOM_JOIN_STAGE_V1'; kind: 'row'; sequence: number; stage: JoinStage; status: JoinStageStatus }>
  | Readonly<{ prefix: 'FATHOM_JOIN_STAGE_V1'; kind: 'state'; invocations: number; rows: number; handlerError: boolean; handlerFinally: boolean; retired: boolean; faults: readonly Fault[] }>;
export const JOIN_TRACE_EVENT = 'fathom-join-stage-v1';
const PREFIX = 'FATHOM_JOIN_STAGE_V1' as const;
const MAX_RECORDS = 40, MAX_BYTES = 8192;
const PAIRS: Readonly<Record<JoinStage, readonly JoinStageStatus[]>> = {
  HANDLER: ['ENTER', 'ERROR', 'FINALLY'], WITH_HOST: ['ENTER', 'RETURN', 'REFUSED'], MODULE: ['ENTER', 'RETURN'],
  PROFILE_READ: ['ENTER', 'RETURN'], ANSWERS_WRITE: ['ENTER', 'RETURN'], PROGRESS_CAS: ['ENTER', 'RETURN'],
  REFRESH: ['ENTER', 'RETURN'], RETRY: ['RETURN'], OVERFLOW: ['UNKNOWN'],
};
const noop: JoinStageSink = () => undefined;

/** A diagnostic consumer must never change the business result, including by throwing. */
export function noteJoinStage(sink: JoinStageSink | undefined, stage: JoinStage, status: JoinStageStatus): void {
  try { sink?.(stage, status); } catch { /* Diagnostics cannot throw into Join. */ }
}

/** One component generation, one admitted invocation, no reset or rearm. ASCII-only messages make length the UTF-8 byte count. */
export function createJoinTraceCapture(publish: (message: JoinTraceMessage) => void): Readonly<{ begin(): JoinStageSink; retire(): void }> {
  const faults = new Set<Fault>();
  let invocations = 0, rows = 0, records = 0, bytes = 0, retired = false, handlerError = false, handlerFinally = false, overflow = false;
  const send = (message: JoinTraceMessage): void => {
    const size = JSON.stringify(message).length + 1;
    // Every attempted publish counts, even if the consumer throws. Reserve one bounded retirement state.
    if (records >= MAX_RECORDS - (retired ? 0 : 1) || bytes + size > MAX_BYTES - (retired ? 0 : 512)) { faults.add('capacity'); return; }
    records++;
    bytes += size;
    try { publish(Object.freeze(message)); } catch { faults.add('sink-failed'); }
  };
  const state = (): void => send({ prefix: PREFIX, kind: 'state', invocations, rows, handlerError, handlerFinally, retired, faults: Object.freeze([...faults]) });
  const fault = (reason: Fault): void => { if (!faults.has(reason)) { faults.add(reason); state(); } };
  const emit: JoinStageSink = (stage, status) => {
    try {
      if (retired || handlerFinally) { fault('late'); return; }
      if (typeof stage !== 'string' || typeof status !== 'string' || !Object.prototype.hasOwnProperty.call(PAIRS, stage) || !PAIRS[stage].includes(status)) { fault('invalid'); return; }
      if (overflow) return;
      const row = { prefix: PREFIX, kind: 'row' as const, sequence: rows + 1, stage, status };
      // Reserve OVERFLOW, its fault state and retirement within the TOTAL record/byte caps.
      if (records >= MAX_RECORDS - 3 || bytes + JSON.stringify(row).length + 1 > MAX_BYTES - 1024) {
        overflow = true;
        faults.add(records >= MAX_RECORDS - 3 ? 'overflow' : 'capacity');
        send({ prefix: PREFIX, kind: 'row', sequence: ++rows, stage: 'OVERFLOW', status: 'UNKNOWN' });
        state();
        return;
      }
      rows++;
      if (stage === 'HANDLER' && status === 'ERROR') handlerError = true;
      if (stage === 'HANDLER' && status === 'FINALLY') handlerFinally = true;
      send(row);
      if (handlerFinally) state();
    } catch { fault('sink-failed'); }
  };
  return Object.freeze({
    begin(): JoinStageSink {
      try {
        invocations = Math.min(2, invocations + 1);
        if (retired || invocations !== 1) { fault(retired ? 'late' : 'additional-invocation'); return noop; }
        emit('HANDLER', 'ENTER');
        return emit;
      } catch { fault('sink-failed'); return noop; }
    },
    retire(): void {
      try {
        if (retired) return;
        retired = true;
        if (invocations === 0) return;
        if (!handlerFinally) faults.add('retired-before-finally');
        state();
      } catch { faults.add('sink-failed'); }
    },
  });
}
