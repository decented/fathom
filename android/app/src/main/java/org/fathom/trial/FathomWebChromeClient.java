package org.fathom.trial;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.provider.MediaStore;
import android.webkit.ValueCallback;
import android.webkit.WebView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.FileProvider;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.util.PermissionHelper;
import java.io.File;
import java.util.Arrays;
import java.util.List;
import kotlin.Unit;

/** Restore, evidence-file checks and existing photos use Android's Storage Access Framework. A photo taken with the camera is written to the app's private cache
 * (PhotoCapture) and deleted once read. Video capture and other media retain Capacitor's permission and chooser handling. */
public final class FathomWebChromeClient extends BridgeWebChromeClient {
    private final PhotoCapture capture;

    public FathomWebChromeClient(Bridge bridge) {
        super(bridge);
        FathomCameraPlugin camera = (FathomCameraPlugin) bridge.getPlugin("FathomCamera").getInstance();
        String[] permission = { Manifest.permission.CAMERA };
        // Registered on every start, in the same order, so Android can hand back an answer that outlived the activity.
        ActivityResultLauncher<String[]> asking = bridge.registerForActivityResult(
            new ActivityResultContracts.RequestMultiplePermissions(), (granted) -> permissionAnswered());
        ActivityResultLauncher<Intent> taking = bridge.registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(), (result) -> cameraReturned(result.getResultCode() == Activity.RESULT_OK));
        capture = new PhotoCapture(camera.getPhotos(), new PhotoCapture.Host() {
            // As Capacitor asks: the permission is in the manifest, so without it the camera app would refuse.
            public boolean mayUseCamera() {
                return PermissionHelper.hasPermissions(bridge.getContext(), permission) || !PermissionHelper.hasDefinedPermission(bridge.getContext(), Manifest.permission.CAMERA);
            }
            public void askForCamera() { asking.launch(permission); }
            public Uri openCamera(File file) {
                try {
                    Uri uri = FileProvider.getUriForFile(bridge.getContext(), bridge.getContext().getPackageName() + ".fileprovider", file);
                    taking.launch(cameraIntent(uri));
                    return uri;
                } catch (RuntimeException unavailable) { // no camera app, or one that may not be started
                    return null;
                }
            }
        });
        camera.setCapture(capture);
    }

    private void permissionAnswered() { capture.permissionAnswered(); }
    private void cameraReturned(boolean ok) { capture.cameraReturned(ok); }

    @Override
    public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
        if (!takesPhoto(params)) return super.onShowFileChooser(view, callback, documentPickerParams(params));
        capture.start((uri) -> {
            callback.onReceiveValue(uri == null ? null : new Uri[] { uri });
            return Unit.INSTANCE;
        }, () -> {
            super.onShowFileChooser(view, callback, documentPickerParams(withoutCapture(params)));
            return Unit.INSTANCE;
        });
        return true;
    }

    /** A still photo from the camera. A request that also accepts video is Capacitor's, which films. */
    static boolean takesPhoto(FileChooserParams params) {
        List<String> accept = Arrays.asList(params.getAcceptTypes());
        return params.isCaptureEnabled() && accept.contains("image/*") && !accept.contains("video/*");
    }

    static Intent cameraIntent(Uri uri) {
        return new Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
    }

    /** The same request for a file that exists: Capacitor takes a photo itself for one that still asks for the camera. */
    static FileChooserParams withoutCapture(FileChooserParams params) {
        return new FileChooserParams() {
            public int getMode() { return params.getMode(); }
            public String[] getAcceptTypes() { return params.getAcceptTypes(); }
            public boolean isCaptureEnabled() { return false; }
            public CharSequence getTitle() { return params.getTitle(); }
            public String getFilenameHint() { return params.getFilenameHint(); }
            public Intent createIntent() { return params.createIntent(); }
        };
    }

    static FileChooserParams documentPickerParams(FileChooserParams params) {
        String[] accept = params.getAcceptTypes();
        boolean restore = Arrays.asList(accept).contains(".fathom") || Arrays.asList(accept).contains(".fathom-proof");
        // Photo Picker import failed on the physical TEST profile, while the
        // same image selected through DocumentsUI attached successfully.
        boolean photo = !params.isCaptureEnabled() && accept.length == 1 && "image/*".equals(accept[0]);
        if (!restore && !photo) return params;
        String mime = restore ? "*/*" : "image/*";
        return new FileChooserParams() {
            public int getMode() { return params.getMode(); }
            public String[] getAcceptTypes() { return new String[] { mime }; }
            public boolean isCaptureEnabled() { return false; }
            public CharSequence getTitle() { return params.getTitle(); }
            public String getFilenameHint() { return params.getFilenameHint(); }
            public Intent createIntent() { return new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(mime); }
        };
    }
}
