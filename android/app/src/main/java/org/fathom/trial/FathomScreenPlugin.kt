package org.fathom.trial

import android.view.Window
import android.view.WindowManager
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/** What the page may ask of the screen plugin, kept apart from Android so the rules run in plain JVM tests (ScreenRulesTest). */
object ScreenRules {
    /** Exactly one boolean; anything else (a string, a number, nothing) is refused, never read as true or false. */
    fun secureFrom(value: Any?): Boolean? = value as? Boolean
    /** Only the bundled page (Capacitor's `https://localhost`), as the other plugins check it. */
    fun bundledOrigin(url: String?): Boolean = url?.startsWith("https://localhost/") == true
}

/** Marks or clears the app window's `FLAG_SECURE` (docs/android-trial.md, "Recents and the screen"). Android keeps no picture of a secure window for the recents list and the system refuses screenshots of it. The page
 * asks only while a device set-up screen holds a code or its check words; FathomWebViewClient also clears the flag when the page starts loading, in case a page that was reloaded never asked. */
@CapacitorPlugin(name = "FathomScreen")
class FathomScreenPlugin : Plugin() {
    @PluginMethod fun setSecure(call: PluginCall) {
        bridge.executeOnMainThread {
            if (!ScreenRules.bundledOrigin(bridge.webView.url)) { call.reject("Screen unavailable", "NotSupported"); return@executeOnMainThread }
            val secure = ScreenRules.secureFrom(call.data.opt("secure"))
            val window = activity?.window
            if (secure == null) { call.reject("Invalid input", "InvalidInput"); return@executeOnMainThread }
            if (window == null) { call.reject("Screen unavailable", "NotSupported"); return@executeOnMainThread }
            SecureWindow.set(window, secure)
            call.resolve()
        }
    }
}

object SecureWindow {
    /** On the main thread only. */
    @JvmStatic fun set(window: Window, secure: Boolean) {
        if (secure) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE) else window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
    }
}
