// A real Bitcoin block header, used only as a test vector for src/lib/core/proof/block-check.ts (M7 online check). Nothing here runs in the app.
//
// Block 358391, fetched once on 7 December 2026 from https://mempool.space/api/block/<hash>/header and, to cross-check, from
// https://blockstream.info/api/block/<hash>/header (both returned the same 160 hex characters). Block headers are public data. The hash, the merkle root in the byte order
// explorers print, and the time were also worked out independently with Python's hashlib and struct (double SHA-256 reversed; bytes 36 to 68 reversed; bytes 68 to 72 little-endian).
// The merkle root is the one the OpenTimestamps client's `examples/hello-world.txt.ots` attests (test/fixtures/ots-vectors.ts `helloWorld`).

export const BLOCK_358391 = {
  height: 358391,
  hash: '000000000000000003e892881a8cdcdc117c06d444057c98b6f04a9ee75a2319',
  header: '02000000b96394585a281b7e5f438fd1c9ed492645a1fd61cb3802040000000000000000007ee445d23ad061af4a36b809501fab1ac4f2d7e7a739817dd0cbb7ec661b8a1e376755f58616186272def6',
  /** The merkle root as explorers print it (the reverse of header bytes 36 to 68). */
  rootExplorerOrder: '8a1b66ecb7cbd07d8139a7e7d7f2c41aab1f5009b8364aaf61d03ad245e47e00',
  /** The merkle root as stored in the header, which is what a Bitcoin attestation's message is. */
  root: '007ee445d23ad061af4a36b809501fab1ac4f2d7e7a739817dd0cbb7ec661b8a',
  /** 2015-05-28 15:41:18 UTC. */
  time: 1432827678,
} as const;
