# M4 prepared-blob upload authorization

This slice follows [record-envelope staging](m4-record-fanout.md). It adds an explicit core capability for one current prepared blob attempt. It performs no HTTP request and does not activate transport, public-media consent or any settings/startup flow. All gift-wrap publication remains blocked.

`Fathom.authenticateBlobUpload(actualToken, signal?)` returns a signed event ID, canonical event wire and fixed expiry, or a bounded unavailable reason. The caller cannot select a hash, endpoint, template, timestamp, person or signing key. Token identity belongs to the core's actual preparation, rather than a caller-supplied token ID. Auth does not consume the token; normal guarded completion remains usable.

The existing writer lock protects fresh positive eligibility checks. The exact token, generation, accepted configuration/policy, immutable snapshot, queue base/source, held nonbarred referenced ciphertext and explicit upload policy must remain current after every inventory/barrier/metadata read. The actual member's device must be live and correctly bound, with matching held secret/public key. Being managing or directory-listed is not an additional requirement, and a configured server or receipt does not supply consent. The same checks precede every cached credential return.

Each call owns a cancellation scope around read-only waits and queued-lock waiting. Caller abort, session close and token retirement stop future signing promptly; late port results remain observed. All affected token-map entries are removed before their scopes are cancelled, preventing reentrant reuse. Existing preparation and ACK transactions keep their settlement behavior. Four auth calls may be active per token; further calls refuse before queuing or reading. Cleanup removes only its own call and preserves the completion token after success. Scope admission precedes caller-signal callbacks; later proof and return guards use only the owned signal, closing a reentrant getter path.

The fixed device event uses kind 24242, content `Upload encrypted blob`, and upload/hash/server/expiration tags. For whole-second host issue time, creation is one second earlier and expiry is 900 seconds later. One exact in-memory credential is cached per attempt, with no extension or re-signing after expiry/terminal signing failure. Observed whole-second clock rollback refuses reuse. Every cache hit still proves current authority and policy.

The optional browser hostname helper accepts an exact canonical HTTPS origin and returns its lowercase ASCII DNS hostname, with IDNA handling. IP literals and trailing-dot hosts are unsupported for authorization; existing endpoint normalization is unchanged. Ports are excluded from the [BUD-11 server scope](https://github.com/hzrd149/blossom/blob/master/buds/11.md), so later HTTP transport must pin the exact origin and port itself. Core trusts the injected semantic codec contract and validates its bounded hostname shape.

Authorization reads no blob ciphertext, makes no identity-signer request and writes no Store, KeyStore, fact, counter, metadata, export, receipt or backoff state. It emits no notification. Signed wire is a short-lived bearer credential kept only in the authorized job; it is not logged, persisted or displayed. Already issued credentials cannot be remotely revoked by local cancellation; fixed expiry and exact hash/server scope bound their use.

## Remaining integration

The 900-second lifetime is local policy supporting existing clips up to 200 MiB. The following [bounded worker upload slice](m4-worker-upload.md) supplies request-bound host authorization, exact ciphertext ownership/transfer, body hashing before auth, X-SHA-256 and unpadded base64url headers, bounded descriptor validation and a network deadline of at most 840 seconds with a 60-second expiry margin. Runtime consent, receive/repair/deletion, transitions, device-wide pooling and gift-wrap connection roles remain separate gates.

## Validation

Independent review approved the crypto, authority, exact cache/time, cancellation and reentrant signal handling. All 75 genuine authorization tests pass; independent authorization/endpoint-codec checks passed 130 cases plus test typechecking. Another 123 existing owner/history/relay-auth/driver/worker cases passed before full integration.

Final checks passed 172 unit files / 3,321 tests, zero Svelte errors or warnings, all 58 browser flows and the separate 5,000-fact performance case. Restore took 21,215 ms; opens were 4,944, 4,844 and 5,371 ms (median 4,944 ms against the 10,000 ms ceiling). These are this run's measurements, not a device performance guarantee.

Production initial JavaScript is 243.5 KB gzip (35 files), within the 250 KB budget. Signer exclusion, lazy feature separation, unchanged page CSP, exact worker hosting policy and emitted worker offline precache all passed. The production build was restored after browser fixtures. No runtime upload or public networking is enabled.
