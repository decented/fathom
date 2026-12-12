# NIP-46 reconnect without the pairing secret (M5, trial 24)

A NIP-46 reconnect never resends the one-time pairing secret. Spec 01 §2 is the primary spec for this and is updated in the specification (`spec/`); this note records what the code does.

## Why

A Heartwood hand-off ("Straight to my Heartwood") binds Fathom's session key to a slot but stores a new slot secret of its own, not the secret from Fathom's `nostrconnect://` link. signet-login builds the stored `bunker://` link from the pairing link, so it keeps the pairing secret. A reconnect that replays it is answered `unauthorised` from the very key the Heartwood bound, so every Try again and every Continue stalled at "can't reach".

## The rule

- `withoutPairingSecret` (`src/lib/platform/browser/signer.ts`) removes every `secret` parameter from a `bunker://` link, wherever it sits, and keeps every other byte. `reconnectSigner` and `reconnectDeviceSetupSigner` pass the result to `createBunkerSigner`. signet-login then sends `connect [signer, ""]`; the signer knows the client by its key.
- The stored link on disk is never changed. Links stored before this change recover with Continue, with no migration.
- `pairBunker` (a pasted link's first `connect`) and the `nostrconnect` pairings (`pairSigner`, `pairDeviceSetupSigner`) keep their secret.
- Every reconnect reaches one of the two stripped functions: the runtime, re-key, restore and logout paths through `ports.reconnectSigner`, and device set-up through `reconnectDeviceSetupSigner`.
- My Signet answers a secretless reconnect on an owner route, and a bound client key is recognised before any secret is read. A Heartwood takes the empty-secret `connect` as success, and authorises later requests by the bound client key.

## What the person sees (NIP-46)

- `signerTrouble` over NIP-46 is `refused` only: the reconnect failed with `SignerRejected` whose cause is a real answer from the signer. A timeout, a closed socket, and faults inside the library (`empty-` or `invalid-` messages, a `TypeError`, a closed handle) leave it `null`. A failed attempt that throws for another reason clears it.
- `cantReachWords` (`src/lib/ui/setup/work-view.ts`): NIP-55 first as before; then a NIP-46 `refused` gives `setup.wait.refusedReconnect`; otherwise `setup.wait.cantReach`.
- The R2 line is "If your Signet uses a Heartwood, check it is switched on and connected, and press its button if it asks." It ends `setup.wait.cantReach` and `setup.wait.refusedReconnect`, and is `setup.heartwood.line`, shown under the refused-request screen (`setup.refused.signer`) and the NIP-46 "Allow always" fix. Over NIP-55 none of these show it. It names no relay or host.
- The set-up waiting screen offers Remove for `setup.wait.cantReach` and `setup.wait.refusedReconnect`, as well as `setup.wait.needsSigner` and a NIP-55 link out of reach.

## Known limit

Fathom cannot show a prompt when the Heartwood itself is waiting for its button. Only the Heartwood or My Signet can. A reconnect from a key the board no longer binds now succeeds at `connect`; the refusal shows at the first gated request (the "Allow always" check or a signature), which is why the refused-request and "Allow always" screens carry the line.

## Tests

`signer.test.ts`, `device-setup-signer.test.ts` (the strip and the pins), `first-run.test.ts` ("a set-up stored by a Heartwood hand-off resumes with Continue"), `ui/setup/heartwood-words.test.ts`, `ui/setup/working-fix.test.ts`.
