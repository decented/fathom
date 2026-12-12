import type { VaultEntry } from '../family/record';

type CreateArgs = Parameters<typeof import('./keyring')['createVault']>[0];
type CreatePrimitives = Pick<typeof import('../bytes'), 'HEX32' | 'HEX64'>
  & Pick<typeof import('./vault'), 'newId'> & Pick<typeof import('./keyring'), 'ensureRoot'>;

/** Explicit new-vault initialization; actual internal helpers preserve one naming/derivation implementation. */
export async function createVaultOwned(args: CreateArgs, primitives: CreatePrimitives): Promise<{ entry: VaultEntry; root: string }> {
  const { HEX32, HEX64, newId, ensureRoot } = primitives;
  if (!HEX64.test(args.owner)) throw new Error('createVault: owner must be 64 lowercase hex');
  if (args.tierNames.length === 0 || new Set(args.tierNames).size !== args.tierNames.length) throw new Error('createVault: tier names must be non-empty and distinct');
  // spec 04 §3, 01 §4 (resumable first run): the ids are saved together, so a retry gets the same entry; one without the other would give random tiers (or a random vault) on the retry.
  if ((args.vaultId === undefined) !== (args.tierIds === undefined)) throw new Error('createVault: give both vaultId and tierIds, or neither');
  if (args.vaultId !== undefined && !HEX32.test(args.vaultId)) throw new Error('createVault: vault id must be 32 lowercase hex');
  if (args.tierIds !== undefined) {
    const given = Object.keys(args.tierIds);
    if (given.length !== args.tierNames.length || !args.tierNames.every((n) => Object.hasOwn(args.tierIds!, n))) throw new Error('createVault: tier ids must be given for exactly the tier names');
    const ids = [...Object.values(args.tierIds), args.vaultId!];
    if (!ids.every((id) => HEX32.test(id)) || new Set(ids).size !== ids.length) throw new Error('createVault: tier ids must be distinct 32 lowercase hex, and none the vault id');
  }
  const vaultId = args.vaultId ?? newId(args.rng);
  const { root, rootFp } = await ensureRoot(args.keyStore, vaultId, args.rng);
  const tiers: Record<string, string> = {};
  for (const name of args.tierNames) tiers[name] = args.tierIds ? args.tierIds[name]! : newId(args.rng);
  return { entry: { pubkey: args.owner, vaultId, rootFp, rootN: 1, tiers }, root };
}
