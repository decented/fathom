export type EpochSetPrimitives = Pick<typeof import('../bytes'), 'HEX32' | 'HEX64'>
  & Pick<typeof import('../facts/content'), 'isPlainObject'>
  & Pick<typeof import('./vault'), 'parseEpochId'>;

export const EPOCH_SET_MAX_BYTES = 65_536;
export const EPOCH_SET_MAX_EPOCHS = 256;
/** The most keys one message brings (04 §5). */
export const EPOCH_MESSAGE_MAX_EPOCHS = 64;
export const epochSetName = (tierId: string): string => `epoch-set:${tierId}`;
export type EpochSetClass = 'family' | 'own' | 'audience';
const CLASSES: readonly unknown[] = ['family', 'own', 'audience'];
export interface EpochSetContext {
  familyId: string;
  recipientPerson?: string;
  vaultOwner: string;
  vaultId: string;
  tierId: string;
  tierClass: string;
}
export interface EpochSetReceipt {
  record: string;
  recipientBinding: string;
  senderBinding: string;
  sender: string;
  outer: string;
}
export interface EpochSet extends EpochSetContext {
  v: 1;
  recipientPerson: string;
  /** A guardian's `family` tier, on a child's device its own `own` tier, or a guardian's audience tier on a child's device that it includes or on another
   * guardian's device (04 §5, M4 task 10, Ruling 6). */
  tierClass: EpochSetClass;
  epochs: Readonly<Record<string, string>>;
  receipt: EpochSetReceipt;
}
export class EpochSetError extends Error {
  constructor(readonly reason: 'malformed' | 'newer-format' | 'context' | 'conflict') { super(`accepted epoch set is ${reason}`); }
}
const fields = (value: Record<string, unknown>, names: readonly string[]): boolean => Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

/** Protected historical acceptance state, not a proof of a fresh delivery or a public installation primitive. */
export function parseEpochSet(raw: Uint8Array, context: EpochSetContext, primitives: EpochSetPrimitives): EpochSet {
  const { HEX32, HEX64, isPlainObject, parseEpochId } = primitives;
  const hex = (value: unknown, length: 32 | 64): value is string => typeof value === 'string' && value.length === length && (length === 32 ? HEX32 : HEX64).test(value);
  if (raw.length > EPOCH_SET_MAX_BYTES) throw new EpochSetError('malformed');
  let body: unknown;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
  catch { throw new EpochSetError('malformed'); }
  if (!isPlainObject(body)) throw new EpochSetError('malformed');
  if (typeof body.v === 'number' && Number.isSafeInteger(body.v) && body.v > 1) throw new EpochSetError('newer-format');
  if (body.v !== 1 || !fields(body, ['v', 'familyId', 'recipientPerson', 'vaultOwner', 'vaultId', 'tierId', 'tierClass', 'epochs', 'receipt'])
    || !hex(body.familyId, 32) || !hex(body.recipientPerson, 64) || !hex(body.vaultOwner, 64) || !hex(body.vaultId, 32) || !hex(body.tierId, 32)
    || !CLASSES.includes(body.tierClass) || !isPlainObject(body.epochs) || !isPlainObject(body.receipt)) throw new EpochSetError('malformed');
  const entries = Object.entries(body.epochs);
  if (entries.length === 0 || entries.length > EPOCH_SET_MAX_EPOCHS || !entries.every(([epoch, key]) => parseEpochId(epoch) !== null && hex(key, 64))) throw new EpochSetError('malformed');
  if (!fields(body.receipt, ['record', 'recipientBinding', 'senderBinding', 'sender', 'outer']) || !Object.values(body.receipt).every(value => hex(value, 64))) throw new EpochSetError('malformed');
  if (!hex(context.recipientPerson, 64) || body.familyId !== context.familyId || body.recipientPerson !== context.recipientPerson
    || body.vaultOwner !== context.vaultOwner || body.vaultId !== context.vaultId || body.tierId !== context.tierId || body.tierClass !== context.tierClass) throw new EpochSetError('context');
  return body as unknown as EpochSet;
}
