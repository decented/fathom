# Recovering from an unreadable attachment

When a selected photo, audio or video file cannot be read from its provider,
Fathom reports: “That file could not be opened. Choose it again or choose another
file.” It keeps the title, text, already attached media and existing stored draft.
The processing state clears, and another selection can be processed normally.

The shared browser media pipeline catches only a failure of `FileSource.read()`
and maps an untyped failure to `MediaError('ReadFailed')`. It does not expose the
provider’s exception text, filename or URI. Existing typed cancellation and size
refusals remain unchanged. The original size check still happens before any read;
decoding, inspection, encryption and their existing errors remain separate.

This change is prepared after APK10 on an independent work branch. It does not modify that prepared APK
or its source checkpoint. Six focused regression cases cover photo/audio/video
read refusals, preservation of typed refusals, the size-before-read gate and the
actual editor/draft/retry path. The initial regression produced the expected four
failures and two control passes before the change. After the fix, all 85 tests
across five media/editor files passed, including those six cases.

The earlier Pixel Photo Picker failure showed a generic error, while selecting
the same public PNG through DocumentsUI attached successfully. Its exact exception
is still unknown: this classification fix does not establish that a read failure
caused that physical episode. The native document-picker mitigation in APK10 and
this error recovery improvement require their own physical acceptance after the
owner returns the phones. No phone access is authorized meanwhile.

A normal signed **APK11** now packages the follow-up with the existing trial
certificate. All 482 app assets match its build and 1,725 recorded runtime source
inputs stayed unchanged during packaging. The new recovery message is present
in the packaged app. Type, Svelte, scrub, globals, purity and literals checks
passed. All 34 selected browser cases across nine files now pass, including the new
recovery case, backup/restore, scans, interrupted setup and shared-device/media
controls. Local fake-signer/relay/camera/file-provider evidence remains separate
from physical and owner acceptance. APK10 and
its source checkpoint remain unchanged.
