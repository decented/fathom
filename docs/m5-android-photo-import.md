# Android existing-photo import

The proposed native candidate uses Android’s Storage Access Framework for
noncapture `image/*` selections. `FathomWebChromeClient` supplies
`ACTION_OPEN_DOCUMENT`, `CATEGORY_OPENABLE` and `image/*`, with the original
selection mode, title and filename hint. Capacitor still launches the request,
sets multiple-selection support from that mode, parses result URIs, and completes
the original WebView callback. Fathom adds no media permission, broad gallery
access, URI rewriting, byte-copy bridge or persisted URI grant. Video capture
and audio/video selection retain Capacitor handling; a photo taken with the
camera does not (next section). Backup restoration
continues using the same document route with `*/*`, because providers may report
an encrypted `.fathom` file as an octet stream.

## Photos taken with the camera

The camera app writes the original in the clear, so it must not outlive its use.
`FathomWebChromeClient` therefore handles a still-photo request itself
(`PhotoCapture.kt`): the same camera permission, then `ACTION_IMAGE_CAPTURE`
into a new file in `cache/camera`, the only folder `file_paths.xml` lets another
app be handed. With no camera app the person chooses an image instead.

The original is deleted when the capture is cancelled or fails, and when the page
says it has read the photo or could not (`FathomCamera.clear`, which takes no
path; `platform/camera-photos.ts`). WebView reads the file only when the page
asks for its bytes: the log editor has read it once the photo is prepared, and
calendar capture, which may keep the photo until the event is saved, copies it
into memory first. Whatever is left is deleted when the app starts and when a
page starts, along with any originals earlier versions left behind. A file the camera is still writing is left alone. `PhotoCaptureTest`
(JVM) covers these rules; no phone has run them yet.

## Evidence and limits

On 17 November, installed normal APK9 on the retained Pixel TEST11 profile failed
to import a public 20,677-byte, 512×512 PNG chosen through the Photo Picker. It showed
its generic error and kept the draft text. The same image selected through
Browse → DocumentsUI attached without the error. The own unsaved draft was
canceled normally when the owner reclaimed the phones; no entry was saved,
shared or verified on another guardian device. The exact original exception
and failure stage remain unknown. This route change is a mitigation based on
that comparison, not a demonstrated fix of an identified framework defect.

The new route is prepared on a separate work branch. Frozen/installed APK9 is unchanged. `FileChooserTest` uses Robolectric
Android framework models to check Intent action/category/type, retained selection
mode/metadata, unmodified original parameters and camera/clip delegation. The
first behavioral run failed only the two photo route assertions on API 28 and 35,
with backup and capture/other selection cases passing. The corrected route
then passed all nine cases across API 26, 28 and 35. The full native debug
unit suite subsequently passed 190 tests across 13 report files, with no
failures, errors or skips. These are local JVM/framework-model results; the native
unit result is separate from package and phone evidence. Initial offline dependency
resolution and a noexec `/tmp` native-support error are infrastructure failures,
kept separately. The Gradle test task now gives each JVM its own task temporary
directory; Robolectric is a test dependency only.

Normal signed APK10 now packages this mitigation together with the QR-library
migration, using the existing trial certificate. Its 482 app assets match the
candidate build. It has not been installed. Physical acceptance is pending
until the owner explicitly returns the phones.
Then select the known public PNG normally through the new picker; check one and
multiple selection, cancellation retaining draft text, decoded attached/fullscreen
image after save/restart, and intended shared-audience delivery on the second
guardian. Also recheck camera capture and encrypted backup selection. Do not
substitute host framework tests for those interactions or owner acceptance.

APK11 also adds [attachment read-error recovery](media-attachment-recovery.md):
an unreadable selected file gets a specific retry message, and tests preserve
the draft and earlier media through another selection and save/reopen. That
classification does not establish the original Photo Picker exception’s cause.
