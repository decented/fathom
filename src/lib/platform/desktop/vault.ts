/** The desktop shell's key-wrapping vault (spec 14 §5; plan M5 task 3; src-tauri/src/vault.rs). Like Android's, it carries wrapping state only: device, family and
 * content keys stay behind the ProfileKeyStore API. Each image is sealed by the shell under a wrap key the OS keychain holds. Only the desktop build loads this
 * module (root.ts compares the build target inline), so no other target's bundle contains it. */
export interface DesktopGraceReference { readonly id: string; readonly wrapped: string }
export interface DesktopVaultImage {
  readonly revision: string;
  readonly slots: Readonly<Record<string, string>>;
  readonly grace: DesktopGraceReference | null;
}
export interface DesktopVaultStatus {
  /** Whether a keychain answered when the app started. */
  readonly keychain: boolean;
  /** Profiles whose wrapping lives in the vault (sealed or destroyed), whatever the keychain says. */
  readonly profiles: readonly string[];
}
export interface DesktopVault {
  status(): Promise<DesktopVaultStatus>;
  load(args: { profile: string }): Promise<DesktopVaultImage>;
  commit(args: { profile: string; revision: string; slots: Readonly<Record<string, string>>; grace: DesktopGraceReference | null }): Promise<{ revision: string }>;
  /** `revision` null: the image was found unopenable (`KeyLost` or `Corrupt`) and is destroyed as such; the shell refuses one that opens (`Busy`). */
  destroy(args: { profile: string; revision: string | null }): Promise<void>;
}

export const DESKTOP_GRACE_MARKER = 'fathom-desktop-handle-v1';
const SUFFIXES = new Set(['method', 'pin.encryptedKey', 'biometric.credentialId', 'biometric.encryptedKey', 'credentialId', 'encryptedKey', 'deviceSetupIncarnation']);
/** keystore-kit's wrapping slot names of a profile, `fathom-<id>.<suffix>`. */
export const WRAPPING_SUFFIXES: ReadonlySet<string> = SUFFIXES;
export function desktopSlot(namespace: string, name: string): string {
  if (!name.startsWith(`${namespace}.`) || !SUFFIXES.has(name.slice(namespace.length + 1))) throw new TypeError('Invalid native wrapping slot');
  return name;
}
export function desktopVaultImage(namespace: string, image: DesktopVaultImage): DesktopVaultImage {
  if (!image || typeof image !== 'object' || !/^(0|[a-f0-9]{32})$/.test(image.revision) || !image.slots || typeof image.slots !== 'object' || Array.isArray(image.slots)) throw new TypeError('Invalid native wrapping image');
  const slots: Record<string, string> = Object.create(null);
  const keys = Object.keys(image.slots);
  if (keys.length > SUFFIXES.size) throw new TypeError('Too many native wrapping slots');
  for (const name of keys) {
    const value = image.slots[name];
    if (typeof value !== 'string' || value.length > 8192) throw new TypeError('Invalid native wrapping value');
    slots[desktopSlot(namespace, name)] = value;
  }
  const grace = image.grace;
  if (grace !== null && (!grace || !/^[a-f0-9]{32}$/.test(grace.id) || !/^[A-Za-z0-9+/]{123}=$/.test(grace.wrapped))) throw new TypeError('Invalid native grace reference');
  return { revision: image.revision, slots, grace: grace === null ? null : { id: grace.id, wrapped: grace.wrapped } };
}

/** The shell's error names (src-tauri/src/vault.rs `VaultError`) as the KeyStore's. `KeychainUnavailable` is the desktop's own: no keychain answered. */
const NAMES: Readonly<Record<string, string>> = {
  unavailable: 'KeychainUnavailable', conflict: 'Busy', corrupt: 'Corrupt', io: 'StorageUncertain', destroyed: 'Destroyed', key_lost: 'KeyLost', invalid: 'InvalidInput',
};
function named(reason: unknown): Error {
  const name = typeof reason === 'string' && Object.hasOwn(NAMES, reason) ? NAMES[reason]! : 'NativeFailure';
  return Object.assign(new Error('Native wrapping operation could not complete'), { name });
}

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

/** How long the page waits for the shell's first `vault_status` before it starts without it. */
export const STATUS_WAIT_MS = 5000;

/** The vault's status at start, or null when the shell did not answer within `ms` (a keychain stuck on D-Bus) or answered with an error: null refuses every
 * profile with "Try again" (desktop/keystore.ts `desktopKeyStores`), so a slow keychain never holds the app at a blank page. */
export async function startStatus(vault: Pick<DesktopVault, 'status'>, ms = STATUS_WAIT_MS): Promise<DesktopVaultStatus | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); });
  try { return await Promise.race([vault.status().catch(() => null), late]); }
  finally { clearTimeout(timer); }
}

/** The vault over the shell's commands (`vault_status`, `vault_load`, `vault_commit`, `vault_destroy`). `invoke` is the shell's IPC entry. */
export function desktopVault(invoke: Invoke): DesktopVault {
  const call = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    try { return await invoke(command, args) as T; }
    catch (reason) { throw named(reason); }
  };
  return {
    async status() {
      const status = await call<DesktopVaultStatus>('vault_status');
      if (!status || typeof status.keychain !== 'boolean' || !Array.isArray(status.profiles) || !status.profiles.every(p => typeof p === 'string')) throw named('invalid');
      return { keychain: status.keychain, profiles: [...status.profiles] };
    },
    load: ({ profile }) => call('vault_load', { profile }),
    commit: ({ profile, revision, slots, grace }) => call('vault_commit', { profile, expectedRevision: revision, image: { slots, grace } }),
    destroy: async ({ profile, revision }) => { await call('vault_destroy', { profile, expectedRevision: revision }); },
  };
}

/** The shell's IPC entry in this page, or a `NotSupported` error outside the desktop shell. */
export function tauriInvoke(win: Window): Invoke {
  const internals = (win as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__;
  const invoke = internals?.invoke;
  if (typeof invoke !== 'function') throw Object.assign(new Error('Desktop shell required'), { name: 'NotSupported' });
  return (command, args) => (invoke as Invoke).call(internals, command, args);
}
