package org.fathom.trial;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(FathomCapturePlugin.class);
        registerPlugin(FathomVaultPlugin.class);
        registerPlugin(FathomFilesPlugin.class);
        registerPlugin(FathomCameraPlugin.class);
        registerPlugin(FathomRemindersPlugin.class);
        registerPlugin(FathomScreenPlugin.class);
        registerPlugin(FathomBackPlugin.class);
        registerPlugin(FathomSignerPlugin.class);
        super.onCreate(savedInstanceState);
        // Android 13 and later: the recents list never holds a picture of the app, so no screen's family data is in it (screenshots by the person stay allowed). Earlier versions have no such call; there the
        // set-up screens that show a code or its check words mark the window secure while they do (FathomScreenPlugin).
        if (android.os.Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false);
        bridge.getWebView().setWebChromeClient(new FathomWebChromeClient(bridge));
        bridge.setWebViewClient(new FathomWebViewClient(bridge, getAssets()));
        // A debuggable build (never a release) can be inspected over adb, as its data already can with run-as; capacitor.config.json keeps it off.
        if ((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) android.webkit.WebView.setWebContentsDebuggingEnabled(true);
    }
}
