# QR generation and scanning

Fathom uses the exact published `@forgesworn/qr` version **0.3.14** for both QR
encoding and camera-frame decoding. The lockfile fixes its tarball and integrity.
Building from source requires Node.js 22.13 or later. The package is MIT licensed
and has no runtime dependencies. About lists the direct dependency, and each
build’s third-party notices cover its actual shipped JavaScript.

## Drawing and interoperability

`ui/setup/qr.ts` calls `encode(text, { ecc: 'M' })` and converts its row-major
module matrix to the existing numeric SVG path. The four-module quiet zone,
source-screen sizing and lack of markup injection remain unchanged. Sign-in
URIs retain their exact text. Adult and child device-setup codes retain the same
compact Base45 transport: no protocol, authority or check-word change. A payload
that cannot fit a QR is refused; the existing source controller retires that
unconfirmed setup rather than displaying an unusable code.

`qrcode` and `jsqr` remain development dependencies as independent interoperability
oracles. They are no longer called by Fathom’s production QR adapters. They may
also remain transitive dependencies of signet-login; actual bundled-code notices
must determine what a recipient receives.

## Scanning and ownership

`platform/browser/device-setup-camera.ts` cold-imports
`device-setup-qr-decoder.ts`, which re-exports only the new decoder. This separate
boundary keeps scanning code lazy while a displayed QR uses the encoder. The
scanner passes actual canvas RGBA pixels, their dimensions, `channels: 4` and
`inversion: 'both'`; the returned `text` is expanded and checked by the unchanged
strict adult/child setup parser. No decoder result confers family authority.

Camera acquisition, single-owner reservation, cancellation, hidden-page handling,
track cleanup, pixel clearing and single-use scan tokens keep their existing
contracts. Frames and decoding remain local: no endpoint, telemetry, platform
permission or image upload is added. Wrong-kind and unusable codes leave the
camera scanning and report only the existing generic unusable-code signal.

## Verification boundary

This migration is in the separate native dogfooding candidate, based on
`48df2bd`; frozen and installed APK9 remain unchanged. The prior 72 synthetic
interoperability checks established format compatibility. The migration’s own
checks use the published installed package: independent decoding of actual SVG
paths, independent generation of adult/child camera frames, normal/inverted/
rotated/mirrored images, cancellation during cold import and the existing source,
child and root installation tests. Browser camera witnesses use simulated
streams and loopback peers; they do not establish physical optical reliability.

Re-run the focused tests with:

```sh
npm run sync
npm test -- --maxWorkers=2 src/lib/ui/setup/qr.test.ts \
  src/lib/platform/browser/device-setup-camera.test.ts \
  src/lib/core/sync/device-setup-qr-compact.test.ts \
  src/lib/ui/settings/licences.test.ts \
  src/lib/ui/setup/device-setup-source.test.ts \
  src/lib/ui/setup/child-device-setup-source.test.ts \
  src/lib/ui/shell/root-child-android-install.test.ts
npm run typecheck
npm run test:camera
npm run test:camera-product
npm run test:camera-root
```

For the initial 0.2.0 migration on 17 November, all 163 focused tests across seven files passed, as did the
three TypeScript configurations. Eight Chromium camera scenarios passed across
the adapter, setup controller and mounted-root witnesses. Normal web, Android
and desktop static builds passed their existing size,
policy, signer-relay, notices and sync-worker gates. Physical phone scans, real
webcam/shell checks and owner acceptance remain separate. The owner currently
has both phones; do not access them until explicitly returned.

A local normal signed **APK10** was prepared with the existing trial certificate.
All 482 packaged app assets matched the candidate build, and all 1,722 recorded
runtime source inputs stayed unchanged during packaging. It also includes the
[photo-picker mitigation](m5-android-photo-import.md). It has not been installed
on either phone. Frozen APK9 remains available unchanged.

## Version 0.3.14 update — 17 November 2026

The active candidate now pins the published 0.3.14 release. Only the direct QR
dependency and its locked package entry change; other dependencies stay pinned.
The existing `encode` and synchronous TypeScript `decode` APIs remain in use,
with the same SVG rendering, lazy import, RGBA options, strict compact payload
parser, camera ownership and cancellation behavior. The release adds recovery
for difficult and curved symbols. Its optional WASM and tracked-scanner APIs
are not activated by this version update. No policy or camera permission changes
are required.

APK11 retains version 0.2.0 as the previous signed checkpoint; its artifact and
old package/lock files are preserved. Fresh checks for 0.3.14 passed all 163 focused tests across seven files and the
static, type and Svelte gates. Normal Android build gates and signed APK12
verification passed: 482 packaged app assets match, and all 1,725 runtime inputs
stayed unchanged during packaging. Its actual notices identify QR 0.3.14 (MIT),
without legacy QR components or optional WASM assets. The decoder implementation
stays lazy; initial JavaScript is 241,989 bytes gzipped, within the unchanged
250,000-byte budget. The first attempt at additional browser camera and normal web/desktop checks
was held below memory admission. A fresh host-only continuation later passed
all eight simulated-camera Chromium scenarios and both normal web/desktop
static build gates, with wrapper and command exits zero. All 1,725 recorded
APK12 runtime inputs remained unchanged. These desktop checks build the web
assets for the shell, not a native desktop binary. APK12 has not been installed;
physical phone and owner acceptance remain pending.

The separate shipped-package control was also reconciled during the subsequent
small-screen continuation. An obsolete assertion still expected `dijkstrajs`
from the earlier QR library, despite its absence from the actual closure. One
honest failure with five passing controls preceded the test-only correction.
The control now explicitly includes `@forgesworn/qr` and excludes the unused
`qrcode`, `jsqr` and `dijkstrajs` development graph. All six notices cases, six
final-source signer-relay build cases and all three type projects passed. No
production or unit-test input changed for this fixture correction.
