package org.fathom.trial

import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/** What the page may ask of the Back plugin, kept apart from Android so the rules run in plain JVM tests (BackNavigationTest). */
object BackRules {
    /** Exactly one boolean; anything else (a string, a number, nothing) is refused, never read as true or false. */
    fun enabledFrom(value: Any?): Boolean? = value as? Boolean
}

/** What hardware Back does inside the app (docs/android-trial.md, "Hardware Back"). The page decides, the phone follows: this callback is disabled when the app starts and after every page load, so Android's own Back (leaving the app, with the system's
 * animation) applies until the page says a screen with a parent is showing. While enabled, a press is not Android's: it is handed to the page (`pressed`), which opens the parent of the screen. The web view's own history is never used. */
class BackGate(private val pressed: () -> Unit) : OnBackPressedCallback(false) {
    override fun handleOnBackPressed() = pressed()
}

/** The page's door to [BackGate]: `setBackEnabled` switches it, and a press while it is on arrives as the `back` event. Only the bundled page may switch it. */
@CapacitorPlugin(name = "FathomBack")
class FathomBackPlugin : Plugin() {
    private var gate: BackGate? = null

    override fun load() {
        val host = activity as? ComponentActivity ?: return
        val created = BackGate { notifyListeners("back", JSObject()) }
        host.onBackPressedDispatcher.addCallback(host, created)
        gate = created
    }

    @PluginMethod fun setBackEnabled(call: PluginCall) {
        bridge.executeOnMainThread {
            if (!ScreenRules.bundledOrigin(bridge.webView.url)) { call.reject("Back unavailable", "NotSupported"); return@executeOnMainThread }
            val enabled = BackRules.enabledFrom(call.data.opt("enabled"))
            val gate = gate
            if (enabled == null) { call.reject("Invalid input", "InvalidInput"); return@executeOnMainThread }
            if (gate == null) { call.reject("Back unavailable", "NotSupported"); return@executeOnMainThread }
            gate.isEnabled = enabled
            call.resolve()
        }
    }

    /** A page that starts loading has said nothing yet: Back is Android's until it does (called by FathomWebViewClient, on the main thread). */
    fun reset() { gate?.isEnabled = false }
}
