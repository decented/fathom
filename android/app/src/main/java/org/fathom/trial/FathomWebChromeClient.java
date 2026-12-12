package org.fathom.trial;

import android.content.Intent;
import android.net.Uri;
import android.webkit.ValueCallback;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;
import java.util.Arrays;

/** Restore, evidence-file checks and existing photos use Android's Storage Access Framework.
 * Capture and other media retain Capacitor's permission and chooser handling. */
public final class FathomWebChromeClient extends BridgeWebChromeClient {
    public FathomWebChromeClient(Bridge bridge) { super(bridge); }
    @Override
    public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
        return super.onShowFileChooser(view, callback, documentPickerParams(params));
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
