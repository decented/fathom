// The real 80-byte header of Bitcoin block 940000, the floor pinned in src/lib/app/stamp.ts (M3 b). Used only by the stamp tests; nothing here runs in the app.
//
// Source: https://mempool.space/api/block-height/940000 (the block hash), then https://mempool.space/api/block/<hash>/header (the header), fetched once on 7 December 2026.
// Block headers are public data. The tests check that the header's double SHA-256, byte-reversed, equals the pinned hash and that its time field (bytes 68 to 72, little-endian)
// equals the pinned time.

export const BLOCK_940000 = {
  height: 940_000,
  hash: '000000000000000000002afe1e2f7e176047529419532b2a6773c45623a02c12',
  header: '00e00320ca04303287b46b3778d627703b7ad6b29e5d88c9957e00000000000000000000160fdbdf1cea9ffc382d24f8ec027f3f1d6420356ecc3a228226059dc81323c2c4cdae69ccf00117bcc4ecb7',
  /** 2026-03-09 13:40:20 UTC. */
  time: 1_773_063_620,
} as const;
