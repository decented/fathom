# Independent Negentropy conformance

The production engine has no network or storage attachment. These development fixtures use the independent C++ responder at revision `b3687652922785c6f3b6c00684f51c6977965784` of [hoytech/negentropy](https://github.com/hoytech/negentropy). Exact reviewed header hashes are in `provenance.json`; its MIT notice is retained in `REFERENCE-LICENSE.txt`. `reference-peer.cpp` is our small stdio adapter, compiled against those headers and system OpenSSL. No upstream build script runs.

With g++, OpenSSL development headers and a checkout of that exact revision:

```sh
node scripts/negentropy-reference.mjs /path/to/negentropy
```

This verifies the revision/header hashes, compiles an isolated temporary executable under `.git`, runs semantic set-difference checks against the real responder and compares the candidate transcript hash. It cleans up its own executable and candidate. It never rewrites fixtures by default. After reviewing an intentional algorithm/case change, add `--record` to regenerate the compressed transcript and provenance explicitly, then run `npx vitest run test/negentropy/transcripts.test.ts`. Routine tests replay the exact recorded requests/responses without a compiler or native executable. Development peer tests skip unless the script supplies the reference executable.

The compressed JSON contains only synthetic timestamp/ID inventories and exact wire frames. Its uncompressed and packed hashes are pinned separately. Inputs are readable in `reference-cases.ts`; query bytes and response bytes remain exact in the decompressed corpus. Expected differences are computed independently with ordinary sets, and hash-distributed IDs use Node SHA256. `src/lib/core/sync/negentropy/fixtures/primitives.json` instead uses Python arbitrary-precision integer arithmetic and standard-library SHA256, independent of the production bytewise addition and hash package. It includes literal varints and little-endian carry/wrap cases.

Run `python3 scripts/negentropy-primitives.py` to reproduce those primitive vectors exactly. It compares without writing; an intentional regeneration requires `--record` and review. It imports no production implementation or third-party Python package.

Negentropy's sum-based fingerprints can collide for chosen different sets before SHA256: 1,024 sequential even and odd big-endian IDs are an explicit regression. Larger full-difference cases use hash-distributed IDs; smaller cases retain long shared prefixes. Agreement remains peer-reported. A fragmented 16,384-ID response with 4 KiB frames must hit the 64-turn bound and remain incomplete; it must never silently finish with a partial difference set. No fixture establishes relay completeness, availability, signature validity, readability or publication authority.
