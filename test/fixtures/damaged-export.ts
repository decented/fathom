import { fromHex } from '../../src/lib/core/bytes';
import { buildContainer, decryptBody, encryptBody, parseContainer } from '../../src/lib/core/export/format';
import { readPack, writePack } from '../../src/lib/core/export/pack';
import type { IdentitySigner } from '../../src/lib/core/ports';

/**
 * The same export with one blob's bytes changed under its name and everything sealed again, as a file from before the writer checked its blobs would be if a blob had already rotted on the
 * device: every tag holds, the shape holds, and only the hash shows it (spec 05 §9). `signer` is a recipient of the file.
 */
export async function withDamagedBlob(file: Uint8Array, signer: IdentitySigner, index = 0): Promise<Uint8Array> {
  const c = parseContainer(file);
  if (!c) throw new Error('not an export');
  const entry = c.header.keys.find((k) => k.p === signer.pubkey);
  if (!entry) throw new Error('not a recipient');
  const key = fromHex(await signer.nip44.decrypt(c.header.from, entry.k), 32);
  const nonce = fromHex(c.header.nonce, 8);
  const plain = decryptBody(file.subarray(c.bodyStart), key, nonce, c.headerHash);
  const pack = plain && readPack(plain);
  if (!pack) throw new Error('did not open');
  const blobs = [...pack.blobs].map(([sha256, bytes]) => ({ sha256, bytes: bytes.slice() }));
  const target = blobs[index];
  if (!target) throw new Error('no such blob');
  if (target.bytes.length === 0) target.bytes = Uint8Array.of(1);
  else target.bytes[0] = target.bytes[0]! ^ 1;
  return buildContainer(c.header, encryptBody(writePack(pack.manifest, pack.events, blobs), key, nonce, c.headerHash));
}

/** The same export saying it is of another format number, sealed again: every tag holds. `signer` is a recipient of the file. */
export async function withManifestFormat(file: Uint8Array, signer: IdentitySigner, format: unknown): Promise<Uint8Array> {
  const c = parseContainer(file)!;
  const key = fromHex(await signer.nip44.decrypt(c.header.from, c.header.keys.find((k) => k.p === signer.pubkey)!.k), 32);
  const nonce = fromHex(c.header.nonce, 8);
  const pack = readPack(decryptBody(file.subarray(c.bodyStart), key, nonce, c.headerHash)!)!;
  const manifest = { ...(JSON.parse(new TextDecoder().decode(pack.manifest)) as Record<string, unknown>), format };
  const blobs = [...pack.blobs].map(([sha256, bytes]) => ({ sha256, bytes }));
  return buildContainer(c.header, encryptBody(writePack(new TextEncoder().encode(JSON.stringify(manifest)), pack.events, blobs), key, nonce, c.headerHash));
}

/** The same file with the format number in its header changed to a single other digit; the body is left as it was. */
export function withHeaderFormat(file: Uint8Array, format: number): Uint8Array {
  const out = file.slice();
  const at = new TextDecoder().decode(out.subarray(0, 64)).indexOf('"v":1');
  if (at < 0) throw new Error('no format in the header');
  out[at + 4] = 48 + format;
  return out;
}
