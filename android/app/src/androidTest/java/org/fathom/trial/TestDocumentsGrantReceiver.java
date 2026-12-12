package org.fathom.trial;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.provider.DocumentsContract;

/** Test APK only. Runs as the provider's owner, like a picker granting a tree.
 * The recipient and URI are fixed; callers cannot grant access to real files. */
public class TestDocumentsGrantReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        Uri tree = DocumentsContract.buildTreeDocumentUri("org.fathom.trial.test.documents", "root");
        int modes = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
        if ("org.fathom.trial.test.GRANT".equals(intent.getAction())) {
            String testPackage = context.getPackageName();
            if (!testPackage.endsWith(".test")) throw new IllegalStateException("Not a test package");
            context.grantUriPermission(testPackage.substring(0, testPackage.length() - 5), tree,
                modes | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
        } else if ("org.fathom.trial.test.REVOKE".equals(intent.getAction())) {
            context.revokeUriPermission(tree, modes);
        } else { return; }
        setResultCode(Activity.RESULT_OK);
    }
}
