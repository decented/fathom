export const JSON_CAPTURE_MAX_BYTES = 65536;
export const JSON_CAPTURE_MAX_NODES = 4096;
export const JSON_CAPTURE_MAX_DEPTH = 32;

/** Bounded owned JSON capture; never executes a source getter, iterator or toJSON. */
export function captureBoundedJson(raw: unknown, check: () => void, fail: (reason: 'invalid-local-state' | 'scope-too-large') => never): unknown {
  let bytes = 0, nodes = 0;
  const active = new Set<object>();
  const tick = (): void => { check(); if (++nodes > JSON_CAPTURE_MAX_NODES) fail('scope-too-large'); };
  const add = (count: number): void => { bytes += count; if (bytes > JSON_CAPTURE_MAX_BYTES) fail('scope-too-large'); };
  const string = (value: string): void => {
    // Bound temporary stringify/encoding storage before allocating it, then count actual escaped UTF8.
    if (value.length > JSON_CAPTURE_MAX_BYTES) fail('scope-too-large');
    add(new TextEncoder().encode(JSON.stringify(value)).length);
  };
  const field = (value: object, name: string): unknown => {
    check(); const descriptor = Object.getOwnPropertyDescriptor(value, name); check();
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail('invalid-local-state');
    return descriptor.value;
  };
  const visit = (value: unknown, depth: number): unknown => {
    tick();
    if (value === null) { add(4); return null; }
    if (typeof value === 'string') { string(value); return value; }
    if (typeof value === 'boolean') { add(value ? 4 : 5); return value; }
    if (typeof value === 'number' && Number.isFinite(value)) { add(JSON.stringify(value).length); return value; }
    if (typeof value !== 'object') fail('invalid-local-state');
    if (depth > JSON_CAPTURE_MAX_DEPTH) fail('scope-too-large');
    if (active.has(value)) fail('invalid-local-state');
    active.add(value);
    try {
      add(2);
      if (Array.isArray(value)) {
        const prototype: unknown = Object.getPrototypeOf(value); check();
        if (prototype !== Array.prototype) fail('invalid-local-state');
        const count: unknown = field(value, 'length');
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) fail('invalid-local-state');
        if (count > JSON_CAPTURE_MAX_NODES - nodes) fail('scope-too-large');
        const out: unknown[] = [];
        for (let index = 0; index < count; index++) {
          tick(); if (index) add(1);
          out.push(visit(field(value, String(index)), depth + 1));
        }
        if (field(value, 'length') !== count) fail('invalid-local-state');
        // Extra enumerable properties are not part of a JSON array; never run their accessors.
        for (const name in value) if (Object.hasOwn(value, name) && (!/^(0|[1-9]\d*)$/.test(name) || Number(name) >= count)) fail('invalid-local-state');
        return out;
      }
      const prototype: unknown = Object.getPrototypeOf(value); check();
      if (prototype !== Object.prototype && prototype !== null) fail('invalid-local-state');
      const out: Record<string, unknown> = Object.create(null); let count = 0;
      for (const name in value) {
        if (!Object.hasOwn(value, name)) continue;
        tick(); if (count++) add(1); string(name); add(1);
        out[name] = visit(field(value, name), depth + 1);
      }
      return out;
    } finally { active.delete(value); }
  };
  const owned = visit(raw, 1); check(); return owned;
}

