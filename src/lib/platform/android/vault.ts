/** The bridge carries wrapping state only; device, family and content keys stay
 * behind the existing ProfileKeyStore API. Every image is sealed by Android. */
export interface AndroidGraceReference { readonly id: string; readonly wrapped: string }
export interface AndroidVaultImage {
  readonly revision: string;
  readonly slots: Readonly<Record<string, string>>;
  readonly grace: AndroidGraceReference | null;
}
export interface AndroidVault {
  load(args: { namespace: string }): Promise<AndroidVaultImage>;
  commit(args: { namespace: string; revision: string; slots: Readonly<Record<string, string>>; grace: AndroidGraceReference | null }): Promise<{ revision: string }>;
  /** `revision` null: the image was found unopenable (`KeyLost` or `Corrupt`) and is destroyed as such; the shell refuses one that opens (`Busy`). */
  destroy(args: { namespace: string; revision: string | null }): Promise<void>;
}

export const ANDROID_GRACE_MARKER = 'fathom-android-handle-v1';
const SUFFIXES = new Set(['method', 'pin.encryptedKey', 'biometric.credentialId', 'biometric.encryptedKey', 'credentialId', 'encryptedKey', 'deviceSetupIncarnation']);
export function androidSlot(namespace: string, name: string): string {
  if (!name.startsWith(`${namespace}.`) || !SUFFIXES.has(name.slice(namespace.length + 1))) throw new TypeError('Invalid native wrapping slot');
  return name;
}
export function androidVaultImage(namespace: string, image: AndroidVaultImage): AndroidVaultImage {
  if (!image || typeof image !== 'object' || !/^(0|[a-f0-9]{32})$/.test(image.revision) || !image.slots || typeof image.slots !== 'object' || Array.isArray(image.slots)) throw new TypeError('Invalid native wrapping image');
  const slots: Record<string, string> = Object.create(null);
  const keys = Object.keys(image.slots);
  if (keys.length > SUFFIXES.size) throw new TypeError('Too many native wrapping slots');
  for (const name of keys) {
    const value = image.slots[name];
    if (typeof value !== 'string' || value.length > 8192) throw new TypeError('Invalid native wrapping value');
    slots[androidSlot(namespace, name)] = value;
  }
  const grace = image.grace;
  if (grace !== null && (!grace || !/^[a-f0-9]{32}$/.test(grace.id) || !/^[A-Za-z0-9+/]{123}=$/.test(grace.wrapped))) throw new TypeError('Invalid native grace reference');
  return { revision: image.revision, slots, grace: grace === null ? null : { id: grace.id, wrapped: grace.wrapped } };
}
