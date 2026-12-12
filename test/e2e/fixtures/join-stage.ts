// SOURCE DRAFT ONLY. Existing two-device fixture observer; no new page or business seam.
import type { BrowserContext, Page, TestInfo } from '@playwright/test';

/** Closed-field host copy before any serialization; never stringify the returned unknown value. */
function normalizeJoinTraceProjection(value: unknown): Record<string, unknown> | null {
  const integer = (item: unknown, min: number, max: number): item is number => typeof item === 'number' && Number.isSafeInteger(item) && item >= min && item <= max;
  const fields = (item: unknown, names: readonly string[]): Record<string, unknown> | null => {
    if (typeof item !== 'object' || item === null || Reflect.ownKeys(item).length !== names.length) return null;
    const out: Record<string, unknown> = {};
    for (const name of names) {
      const descriptor = Object.getOwnPropertyDescriptor(item, name);
      if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null;
      out[name] = descriptor.value;
    }
    return out;
  };
  const array = (item: unknown, max: number): unknown[] | null => {
    if (!Array.isArray(item)) return null;
    const descriptor = Object.getOwnPropertyDescriptor(item, 'length');
    const length: unknown = descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value') ? descriptor.value : undefined;
    if (!integer(length, 0, max) || Reflect.ownKeys(item).length !== length + 1) return null;
    const out: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const element = Object.getOwnPropertyDescriptor(item, String(index));
      if (!element || !Object.prototype.hasOwnProperty.call(element, 'value')) return null;
      out.push(element.value);
    }
    return out;
  };
  const strings = (item: unknown, allowed: readonly string[]): string[] | null => {
    const values = array(item, allowed.length); if (!values) return null;
    const out: string[] = [];
    for (const entry of values) {
      if (typeof entry !== 'string' || !allowed.includes(entry) || out.includes(entry)) return null;
      out.push(entry);
    }
    return out;
  };
  const pairs: Record<string, readonly string[]> = {
    HANDLER: ['ENTER', 'ERROR', 'FINALLY'], WITH_HOST: ['ENTER', 'RETURN', 'REFUSED'], MODULE: ['ENTER', 'RETURN'],
    PROFILE_READ: ['ENTER', 'RETURN'], ANSWERS_WRITE: ['ENTER', 'RETURN'], PROGRESS_CAS: ['ENTER', 'RETURN'],
    REFRESH: ['ENTER', 'RETURN'], RETRY: ['RETURN'], OVERFLOW: ['UNKNOWN'],
  };
  const sourceFaults = ['invalid', 'overflow', 'capacity', 'additional-invocation', 'late', 'sink-failed', 'retired-before-finally'];
  const collectorFaults = ['limit', 'document-or-target', 'owner', 'schema', 'missing-admission', 'mixed-owner', 'sequence-or-late', 'source-overflow', 'missing-or-mixed-owner', 'state-inconsistent', 'source-fault', 'retired-before-finally', 'collector-error', 'document-loss', 'missing-terminal', 'artifact-capacity', 'unavailable'];
  try {
    const root = fields(value, ['format', 'status', 'collectorClosed', 'documentCurrent', 'ownerBound', 'diagnosis', 'faults', 'messages']);
    if (!root || root['format'] !== 'FATHOM_JOIN_CAPTURE_V1' || root['diagnosis'] !== 'NONE' || typeof root['status'] !== 'string' || !['UNKNOWN', 'TERMINAL_ERROR', 'TERMINAL_REFUSED', 'COMPLETE_TERMINAL_METADATA'].includes(root['status']) || typeof root['collectorClosed'] !== 'boolean' || typeof root['documentCurrent'] !== 'boolean' || typeof root['ownerBound'] !== 'boolean') return null;
    const faults = strings(root['faults'], collectorFaults), input = array(root['messages'], 40);
    if (!faults || !input) return null;
    const messages: Record<string, unknown>[] = [];
    for (const item of input) {
      if (typeof item !== 'object' || item === null) return null;
      const kind = Object.getOwnPropertyDescriptor(item, 'kind');
      if (!kind || !Object.prototype.hasOwnProperty.call(kind, 'value')) return null;
      if (kind.value === 'row') {
        const row = fields(item, ['prefix', 'kind', 'sequence', 'stage', 'status']); if (!row) return null;
        const stage = row['stage'], status = row['status'];
        if (row['prefix'] !== 'FATHOM_JOIN_STAGE_V1' || !integer(row['sequence'], 1, 40) || typeof stage !== 'string' || typeof status !== 'string' || !Object.prototype.hasOwnProperty.call(pairs, stage) || !pairs[stage]!.includes(status)) return null;
        messages.push({ prefix: 'FATHOM_JOIN_STAGE_V1', kind: 'row', sequence: row['sequence'], stage, status });
      } else if (kind.value === 'state') {
        const state = fields(item, ['prefix', 'kind', 'invocations', 'rows', 'handlerError', 'handlerFinally', 'retired', 'faults']); if (!state) return null;
        if (state['prefix'] !== 'FATHOM_JOIN_STAGE_V1' || !integer(state['invocations'], 0, 2) || !integer(state['rows'], 0, 40) || typeof state['handlerError'] !== 'boolean' || typeof state['handlerFinally'] !== 'boolean' || typeof state['retired'] !== 'boolean') return null;
        const safeFaults = strings(state['faults'], sourceFaults); if (!safeFaults) return null;
        messages.push({ prefix: 'FATHOM_JOIN_STAGE_V1', kind: 'state', invocations: state['invocations'], rows: state['rows'], handlerError: state['handlerError'], handlerFinally: state['handlerFinally'], retired: state['retired'], faults: safeFaults });
      } else return null;
    }
    if (root['status'] !== 'UNKNOWN') {
      const rows = messages.filter((message) => message['kind'] === 'row');
      const state = messages.filter((message) => message['kind'] === 'state').at(-1);
      if (!root['collectorClosed'] || !root['documentCurrent'] || !root['ownerBound'] || faults.length > 0 || rows.length < 2 || !state || state['invocations'] !== 1 || state['rows'] !== rows.length || state['handlerFinally'] !== true || !Array.isArray(state['faults']) || state['faults'].length > 0) return null;
      if (!rows.every((row, index) => row['sequence'] === index + 1) || rows[0]?.['stage'] !== 'HANDLER' || rows[0]?.['status'] !== 'ENTER' || rows.at(-1)?.['stage'] !== 'HANDLER' || rows.at(-1)?.['status'] !== 'FINALLY') return null;
      const error = rows.some((row) => row['stage'] === 'HANDLER' && row['status'] === 'ERROR');
      const refused = rows.some((row) => row['stage'] === 'WITH_HOST' && row['status'] === 'REFUSED');
      if (state['handlerError'] !== error || (root['status'] === 'TERMINAL_ERROR') !== error || (!error && (root['status'] === 'TERMINAL_REFUSED') !== refused)) return null;
    }
    return { format: 'FATHOM_JOIN_CAPTURE_V1', status: root['status'], collectorClosed: root['collectorClosed'], documentCurrent: root['documentCurrent'], ownerBound: root['ownerBound'], diagnosis: 'NONE', faults, messages };
  } catch { return null; }
}

export async function installJoinTraceCollector(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const ownedDocument = document;
    const eventName = 'fathom-join-stage-v1', property = '__fathomJoinStageCollectorV1';
    const prefix = 'FATHOM_JOIN_STAGE_V1';
    const pairs: Record<string, readonly string[]> = {
      HANDLER: ['ENTER', 'ERROR', 'FINALLY'], WITH_HOST: ['ENTER', 'RETURN', 'REFUSED'], MODULE: ['ENTER', 'RETURN'],
      PROFILE_READ: ['ENTER', 'RETURN'], ANSWERS_WRITE: ['ENTER', 'RETURN'], PROGRESS_CAS: ['ENTER', 'RETURN'],
      REFRESH: ['ENTER', 'RETURN'], RETRY: ['RETURN'], OVERFLOW: ['UNKNOWN'],
    };
    const sourceFaults = ['invalid', 'overflow', 'capacity', 'additional-invocation', 'late', 'sink-failed', 'retired-before-finally'];
    type Message = Readonly<Record<string, string | number | boolean | readonly string[]>>;
    const messages: Message[] = [], faults = new Set<string>();
    let owner: object | null = null, sequence = 1, bytes = 0, closed = false;
    let sawError = false, sawFinally = false, sawRefused = false;
    let lastState: Message | null = null;
    let finalProjection: Readonly<Record<string, unknown>> | null = null;
    const fault = (code: string): void => { faults.add(code); };
    const integer = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
    const fields = (value: unknown, names: readonly string[]): Record<string, unknown> => {
      if (typeof value !== 'object' || value === null || Reflect.ownKeys(value).length !== names.length) throw new Error();
      const out: Record<string, unknown> = {};
      for (const name of names) {
        const descriptor = Object.getOwnPropertyDescriptor(value, name);
        if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) throw new Error();
        out[name] = descriptor.value;
      }
      return out;
    };
    const append = (message: Message): void => {
      const size = JSON.stringify(message).length + 1;
      if (messages.length >= 40 || bytes + size > 8192) { fault('limit'); return; }
      bytes += size; messages.push(Object.freeze(message));
    };
    const receive = (event: Event): void => {
      if (closed) return;
      try {
        if (document !== ownedDocument || event.target !== window || !(event instanceof CustomEvent)) { fault('document-or-target'); return; }
        const detail = fields(event.detail, ['owner', 'message']);
        const candidate = detail['owner'];
        if (typeof candidate !== 'object' || candidate === null || !Object.isFrozen(candidate) || Reflect.ownKeys(candidate).length !== 0) { fault('owner'); return; }
        const kindDescriptor = Object.getOwnPropertyDescriptor(detail['message'] as object, 'kind');
        if (!kindDescriptor || !Object.prototype.hasOwnProperty.call(kindDescriptor, 'value')) { fault('schema'); return; }
        let normalized: Message;
        if (kindDescriptor.value === 'row') {
          const row = fields(detail['message'], ['prefix', 'kind', 'sequence', 'stage', 'status']);
          const stage = row['stage'], status = row['status'];
          if (row['prefix'] !== prefix || row['kind'] !== 'row' || !integer(row['sequence'], 1, 40) || typeof stage !== 'string' || typeof status !== 'string' || !Object.prototype.hasOwnProperty.call(pairs, stage) || !pairs[stage]!.includes(status)) { fault('schema'); return; }
          if (owner === null) {
            if (stage !== 'HANDLER' || status !== 'ENTER' || row['sequence'] !== 1) { fault('missing-admission'); return; }
            owner = candidate;
          }
          if (candidate !== owner) { fault('mixed-owner'); return; }
          if (row['sequence'] !== sequence || sawFinally) { fault('sequence-or-late'); return; }
          sequence++;
          if (stage === 'HANDLER' && status === 'ERROR') sawError = true;
          if (stage === 'HANDLER' && status === 'FINALLY') sawFinally = true;
          if (stage === 'WITH_HOST' && status === 'REFUSED') sawRefused = true;
          if (stage === 'OVERFLOW') fault('source-overflow');
          normalized = { prefix, kind: 'row', sequence: row['sequence'], stage, status };
        } else if (kindDescriptor.value === 'state') {
          const state = fields(detail['message'], ['prefix', 'kind', 'invocations', 'rows', 'handlerError', 'handlerFinally', 'retired', 'faults']);
          const rawFaults = state['faults'];
          if (state['prefix'] !== prefix || state['kind'] !== 'state' || !integer(state['invocations'], 0, 2) || !integer(state['rows'], 0, 40) || typeof state['handlerError'] !== 'boolean' || typeof state['handlerFinally'] !== 'boolean' || typeof state['retired'] !== 'boolean' || !Array.isArray(rawFaults) || rawFaults.length > sourceFaults.length) { fault('schema'); return; }
          const safeFaults: string[] = [];
          for (let index = 0; index < rawFaults.length; index++) {
            const descriptor = Object.getOwnPropertyDescriptor(rawFaults, String(index));
            const value: unknown = descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value') ? descriptor.value : undefined;
            if (typeof value !== 'string' || !sourceFaults.includes(value) || safeFaults.includes(value)) { fault('schema'); return; }
            safeFaults.push(value);
          }
          if (owner === null || candidate !== owner) { fault('missing-or-mixed-owner'); return; }
          if (state['rows'] !== sequence - 1 || state['invocations'] !== 1 || state['handlerError'] !== sawError || state['handlerFinally'] !== sawFinally) fault('state-inconsistent');
          if (safeFaults.length > 0) fault('source-fault');
          if (state['retired'] && !sawFinally) fault('retired-before-finally');
          normalized = { prefix, kind: 'state', invocations: state['invocations'], rows: state['rows'], handlerError: state['handlerError'], handlerFinally: state['handlerFinally'], retired: state['retired'], faults: Object.freeze(safeFaults) };
          lastState = normalized;
        } else { fault('schema'); return; }
        append(normalized);
      } catch { fault('collector-error'); }
    };
    window.addEventListener(eventName, receive);
    const read = (): Readonly<Record<string, unknown>> => {
      if (finalProjection) return finalProjection;
      closed = true; window.removeEventListener(eventName, receive);
      if (document !== ownedDocument) fault('document-loss');
      if (owner === null || !sawFinally || lastState === null || lastState['rows'] !== sequence - 1 || lastState['handlerFinally'] !== sawFinally || lastState['handlerError'] !== sawError) fault('missing-terminal');
      const status = faults.size > 0 ? 'UNKNOWN' : sawError ? 'TERMINAL_ERROR' : sawRefused ? 'TERMINAL_REFUSED' : 'COMPLETE_TERMINAL_METADATA';
      const projection = { format: 'FATHOM_JOIN_CAPTURE_V1', status, collectorClosed: true, documentCurrent: document === ownedDocument, ownerBound: owner !== null, diagnosis: 'NONE', faults: Object.freeze([...faults]), messages: Object.freeze([...messages]) };
      if (JSON.stringify(projection).length + 1 > 8192) {
        finalProjection = Object.freeze({ format: 'FATHOM_JOIN_CAPTURE_V1', status: 'UNKNOWN', collectorClosed: true, documentCurrent: document === ownedDocument, ownerBound: owner !== null, diagnosis: 'NONE', faults: Object.freeze(['artifact-capacity']), messages: Object.freeze([]) });
      } else finalProjection = Object.freeze(projection);
      return finalProjection;
    };
    Object.defineProperty(globalThis, property, { value: Object.freeze({ read }), writable: false, configurable: false, enumerable: false });
  });
}

/** Retain fixed capture before the original test's failure navigation and teardown. Never changes the original test's assertions/result. */
export async function retainJoinTraceCapture(page: Page | undefined, info: TestInfo): Promise<void> {
  if (process.env['FATHOM_JOIN_TRACE_COLLECT'] !== '1') return;
  const unknown = () => ({ format: 'FATHOM_JOIN_CAPTURE_V1', status: 'UNKNOWN', collectorClosed: false, documentCurrent: false, ownerBound: false, diagnosis: 'NONE', faults: ['unavailable'], messages: [] });
  let projection: unknown = unknown();
  try {
    if (page) projection = await page.evaluate(() => {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, '__fathomJoinStageCollectorV1');
      const collector: unknown = descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value') ? descriptor.value : undefined;
      if (typeof collector !== 'object' || collector === null || !Object.isFrozen(collector)) return null;
      const read = Object.getOwnPropertyDescriptor(collector, 'read');
      if (!read || typeof read.value !== 'function') return null;
      return read.value();
    });
  } catch { projection = unknown(); }
  try {
    let body = JSON.stringify(normalizeJoinTraceProjection(projection) ?? unknown());
    if (projection === null || typeof body !== 'string' || Buffer.byteLength(body, 'utf8') + 1 > 8192) body = JSON.stringify(unknown());
    await info.attach('fathom-join-stage-v1', { body: Buffer.from(body + '\n', 'utf8'), contentType: 'application/json' });
  } catch { /* Missing attachment is DATAFAIL in the owned runner; preserve the original test outcome. */ }
}
