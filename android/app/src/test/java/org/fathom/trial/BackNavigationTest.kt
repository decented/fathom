package org.fathom.trial

import androidx.activity.OnBackPressedDispatcher
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

/** Hardware Back (docs/android-trial.md, "Hardware Back"): the page decides; the callback is Android's own until the page switches it on, and then a press is handed to the page and not to the system. These run the real
 * callback in a real OnBackPressedDispatcher, as the activity has it; the plugin's wiring to the activity is not run here. */
class BackNavigationTest {
    private class Phone {
        var handedToPage = 0
        var leftTheApp = 0
        val gate = BackGate { handedToPage++ }
        val dispatcher = OnBackPressedDispatcher(Runnable { leftTheApp++ }).also { it.addCallback(gate) }
        fun press() = dispatcher.onBackPressed()
    }

    @Test fun beforeThePageSaysOtherwiseBackIsAndroidsOwn() {
        val phone = Phone()
        assertFalse(phone.gate.isEnabled)
        phone.press()
        assertEquals(1, phone.leftTheApp)
        assertEquals(0, phone.handedToPage)
    }

    @Test fun whenSwitchedOnAPressGoesToThePageAndTheAppStaysOpen() {
        val phone = Phone()
        phone.gate.isEnabled = true
        phone.press()
        phone.press()
        assertEquals(2, phone.handedToPage)
        assertEquals(0, phone.leftTheApp)
    }

    @Test fun whenSwitchedOffAgainBackIsAndroidsOwnAgain() {
        val phone = Phone()
        phone.gate.isEnabled = true
        phone.press()
        phone.gate.isEnabled = false
        phone.press()
        assertEquals(1, phone.handedToPage)
        assertEquals(1, phone.leftTheApp)
    }

    @Test fun thePageSwitchesItWithExactlyOneBoolean() {
        assertEquals(true, BackRules.enabledFrom(true))
        assertEquals(false, BackRules.enabledFrom(false))
        for (value in listOf<Any?>(null, "true", "false", 1, 0, 1.0, org.json.JSONObject.NULL, listOf(true))) assertNull(value.toString(), BackRules.enabledFrom(value))
    }
}
