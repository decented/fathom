import { equalBytes, HEX32, HEX64, toHex, utf8 } from '../bytes';
import { isPlainObject } from '../facts/content';
import { rootKeyName, rootsIndexName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { OpeningScope } from '../opening';
import type { DeviceSetupProtectedRead } from './device-setup-protected-read';

export class DeviceSetupTargetOverlapError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'scope-too-large' | 'key-conflict' | 'history-not-ready') { super(reason); }
}
function fail(reason: DeviceSetupTargetOverlapError['reason']): never { throw new DeviceSetupTargetOverlapError(reason); }
const byteLength = (value: Uint8Array): number => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;
export interface DeviceSetupTargetRoot { readonly vault: string; readonly fp: string; readonly bytes: Uint8Array }
export interface DeviceSetupTargetRootPresence { readonly vault: string; readonly fp: string; readonly indexed: boolean; readonly present: boolean }

/** Own a bounded full expected frontier before any protected callback. No authority grant. */
export function captureDeviceSetupTargetRoots(input: readonly DeviceSetupTargetRoot[], owner: OpeningScope, current: () => void): readonly DeviceSetupTargetRoot[] {
  const roots: DeviceSetupTargetRoot[] = [];
  owner.defer(() => { for (const root of roots) root.bytes.fill(0); roots.length = 0; });
    current(); if (!Array.isArray(input)) fail('invalid-local-state');
    const count = input.length; if (!count) fail('invalid-local-state'); if (count > 512) fail('scope-too-large');
    const tuples = new Set<string>(), prefixes = new Map<string, string>(), vaults = new Map<string, Set<string>>();
    for (let index = 0; index < count; index++) {
      current(); if (input.length !== count) fail('invalid-local-state');
      const row = Object.getOwnPropertyDescriptor(input, String(index)); if (!row || !Object.hasOwn(row, 'value') || !isPlainObject(row.value)) fail('invalid-local-state');
      const fields = Object.getOwnPropertyDescriptors(row.value); current();
      if (Object.getOwnPropertySymbols(row.value).length || Object.keys(fields).length !== 3 || !['vault', 'fp', 'bytes'].every(name => fields[name] && Object.hasOwn(fields[name], 'value'))) fail('invalid-local-state');
      const vault: unknown = fields.vault!.value, fp: unknown = fields.fp!.value, supplied: unknown = fields.bytes!.value;
      if (typeof vault !== 'string' || !HEX32.test(vault) || typeof fp !== 'string' || !HEX64.test(fp) || !(supplied instanceof Uint8Array) || byteLength(supplied) !== 32) fail('invalid-local-state');
      const bytes = new Uint8Array(32); Uint8Array.prototype.set.call(bytes, supplied); roots.push(Object.freeze({ vault, fp, bytes }));
      if (rootFingerprint(toHex(bytes)) !== fp) fail('key-conflict');
      const tuple = vault + ':' + fp, prefix = vault + ':' + fp.slice(0, 8);
      if (tuples.has(tuple)) fail('invalid-local-state'); tuples.add(tuple);
      if (prefixes.has(prefix) && prefixes.get(prefix) !== fp) fail('key-conflict'); prefixes.set(prefix, fp);
      let known = vaults.get(vault); if (!known) vaults.set(vault, known = new Set()); known.add(fp);
      if (vaults.size > 64 || known.size > 256) fail('scope-too-large');
    }
    current(); if (input.length !== count) fail('invalid-local-state');
    return Object.freeze([...roots]);
}

/** Read-only exact overlap/durability observation, never root/frontier/install authority.
 * A complete independently authenticated target proof must supply this whole expected frontier.
 * Caller owns the actual writer and every reader/consumer through physical retirement. */
export async function inspectDeviceSetupTargetRootOverlap(args: {
  frontier: readonly DeviceSetupTargetRoot[]; reader: DeviceSetupProtectedRead; scope: OpeningScope; check(): void;
}): Promise<readonly DeviceSetupTargetRootPresence[]> {
  const resources = new OpeningScope();
  const current = (): void => { args.scope.check(); args.check(); args.scope.check(); args.reader.check(); };
  try {
    const roots = captureDeviceSetupTargetRoots(args.frontier, resources, current), vaults = new Map<string, Set<string>>();
    for (const root of roots) { let held = vaults.get(root.vault); if (!held) vaults.set(root.vault, held = new Set()); held.add(root.fp); }
    const reader = args.reader, get = reader.get; current(); const indexed = new Map<string, Set<string>>(); let occurrences = 0;
    for (const [vault, expected] of vaults) {
      const raw = await get.call(reader, rootsIndexName(vault)); current(); const held = new Set<string>();
      try {
        if (raw !== null) {
          if (byteLength(raw) > 65536) fail('scope-too-large');
          let list: unknown, encoded: Uint8Array | null = null;
          try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(raw); encoded = utf8(text);
            if (!equalBytes(raw, encoded)) fail('invalid-local-state'); list = JSON.parse(text);
          } catch (error) { if (error instanceof DeviceSetupTargetOverlapError) throw error; fail('invalid-local-state'); }
          finally { encoded?.fill(0); }
          if (!Array.isArray(list)) fail('invalid-local-state');
          for (const fp of list) {
            current(); if (++occurrences > 16384) fail('scope-too-large'); if (typeof fp !== 'string' || !HEX64.test(fp)) fail('invalid-local-state');
            if (!expected.has(fp)) {
              if ([...expected].some(other => other.slice(0, 8) === fp.slice(0, 8))) fail('key-conflict');
              fail('history-not-ready');
            }
            held.add(fp);
          }
        }
      } finally { raw?.fill(0); }
      indexed.set(vault, held);
    }
    const result: DeviceSetupTargetRootPresence[] = [];
    for (const root of roots) {
      const raw = await get.call(reader, rootKeyName(root.vault, root.fp)); current();
      try {
        if (raw !== null && (byteLength(raw) !== 32 || rootFingerprint(toHex(raw)) !== root.fp || !equalBytes(raw, root.bytes))) fail('key-conflict');
        result.push(Object.freeze({ vault: root.vault, fp: root.fp, indexed: indexed.get(root.vault)!.has(root.fp), present: raw !== null }));
      } finally { raw?.fill(0); }
    }
    current(); return Object.freeze(result);
  } finally { resources.cancel(); }
}
