package org.fathom.trial;

import android.content.res.AssetManager;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

/** Capacitor's local server answers every request as before. The one exception is the sync Worker entry (spec 14 §2): its response also carries the
 * headers the web build's `_headers` file names for that path, so the page's exact policy check passes and the Worker runs under that policy. */
public final class FathomWebViewClient extends BridgeWebViewClient {
    private final Bridge bridge;
    private final SyncWorkerHeaders worker;

    public FathomWebViewClient(Bridge bridge, AssetManager assets) {
        super(bridge);
        this.bridge = bridge;
        this.worker = load(assets);
    }

    private static SyncWorkerHeaders load(AssetManager assets) {
        try (InputStream in = assets.open("public/_headers")) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            for (int n; (n = in.read(buffer)) != -1; ) out.write(buffer, 0, n);
            return SyncWorkerHeaders.parse(out.toString(StandardCharsets.UTF_8.name()));
        } catch (IOException missing) {
            return null;
        }
    }

    /** A page that starts loading holds no screen: a reload or a crash may have left the window marked secure without the page there to clear it (FathomScreenPlugin). */
    @Override
    public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
        super.onPageStarted(view, url, favicon);
        android.app.Activity activity = bridge.getActivity();
        if (activity != null) SecureWindow.set(activity.getWindow(), false);
        // Nor does it have a save in flight (FathomFilesPlugin).
        com.getcapacitor.PluginHandle files = bridge.getPlugin("FathomFiles");
        if (files != null && files.getInstance() instanceof FathomFilesPlugin) ((FathomFilesPlugin) files.getInstance()).pageStarted();
        // Nor a photo: one still being taken is for a page that has gone, and the originals already read or left behind are deleted (FathomCameraPlugin).
        com.getcapacitor.PluginHandle camera = bridge.getPlugin("FathomCamera");
        if (camera != null && camera.getInstance() instanceof FathomCameraPlugin) ((FathomCameraPlugin) camera.getInstance()).pageStarted();
        // Nor does it hold Back: until the new page says a screen with a parent is showing, Back is Android's (FathomBackPlugin).
        com.getcapacitor.PluginHandle back = bridge.getPlugin("FathomBack");
        if (back != null && back.getInstance() instanceof FathomBackPlugin) ((FathomBackPlugin) back.getInstance()).reset();
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        WebResourceResponse response = super.shouldInterceptRequest(view, request);
        if (worker == null || response == null) return response;
        Uri url = request.getUrl();
        if (!SyncWorkerHeaders.applies(worker.path, bridge.getHost(), url.getScheme(), url.getHost(), url.getPort(), url.getEncodedPath(),
            response.getStatusCode())) return response;
        Map<String, String> headers = new LinkedHashMap<>();
        if (response.getResponseHeaders() != null) headers.putAll(response.getResponseHeaders());
        headers.putAll(worker.headers);
        response.setResponseHeaders(headers);
        return response;
    }
}
